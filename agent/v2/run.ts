#!/usr/bin/env npx tsx
/**
 * 9to5 AI agent v2 — runs on GitHub Actions every few hours.
 *   discover → verify → match (per user) → auto-apply (per user, capped) → log
 * Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY
 * Optional: DISCOVER=false, APPLY=false, APPLY_DRY_RUN=true, BOARD_BATCH=40, ONLY_USER=<uuid>
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  boardsFrom,
  fetchAshby,
  fetchGreenhouse,
  fetchLever,
  fetchRemoteFeeds,
  fetchSimplify,
  fetchSmartRecruiters,
  type Posting,
} from "../../src/lib/v2/discovery/sources";
import { saveTargetCompanies, targetFor, targetsOf, TIER_BONUS, type TargetCompany } from "../../src/lib/v2/target-companies";
import { detectCompany } from "../../src/lib/v2/discovery/company-detect";
import { verifyPosting, canAutoSubmit, AUTO_SUBMIT_OR } from "../../src/lib/v2/verify";
import { isFocusTitle, matchPosting, type MatchProfile } from "../../src/lib/v2/match";
import { bumpUsage, freeTierSnapshot, readUsage, repoIsPublic, SAFETY_RATIO, today } from "../../src/lib/v2/freeTier";
import { aiAvailable } from "../../src/lib/v2/gemini";
import { fallbackConfigured } from "../../src/lib/v2/fallback-ai";
import { renderClassicResume } from "../../src/lib/v2/resume-render";
import { aiTailorResume, boldJobKeywords, jobSkillCoverage, loadLibrary, rankResumes, resumeMatchScore, TAILOR_BELOW, type ResumeEntry } from "../../src/lib/v2/resume-library";
import { tailorResume, resumeToText, type ParsedResume } from "../../src/lib/v2/resume";
import { applyToJob, cleanMemory, type Applicant } from "./apply";
import { needsAccountSite, resolveApplyTarget } from "./resolve-apply";
import { scanInbox } from "./inbox";
import { waitForVerification } from "./mailcode";
import { openMailbox } from "./mailbox";
import { answerWaitingQuestions } from "./backfill";
import { resumeFocus } from "../../src/lib/v2/tracking";
import { decryptSecret, encryptSecret, generatePortalPassword } from "../../src/lib/v2/vault";
import { freshWeight, readTuning, TUNING_LIMITS, type Tuning } from "../../src/lib/v2/tuning";
import { ageDays, companyKey, DEFAULT_DAILY_CAP, DEFAULT_MIN_FIT, MAX_DAILY_APPLY_CAP, planQueue, tooOld } from "../../src/lib/v2/priority";
import { familyOf, judgeRoute, learnRoutes, titleKey } from "../../src/lib/v2/learning";
import { isAggregator, resolveDirectLink } from "../../src/lib/v2/discovery/resolve";
import { domainAgeYears, employerDomain } from "../../src/lib/v2/company-age";
import { EXTRA_BOARDS } from "../../src/lib/v2/discovery/extra-boards";
import { fetchWorkdayBoard, WORKDAY_BOARDS, type WorkdayBoard } from "../../src/lib/v2/discovery/workday";
import { setWantedRoles } from "../../src/lib/v2/discovery/filters";
import { coverLetterPdf, writeCoverLetter } from "../../src/lib/v2/cover-letter";
import { minutesPlan } from "../../src/lib/v2/minutes";
import { sendRunDigest } from "./digest";
import { customStore, memoryKey, rememberAnswers, type AppAnswers, type CustomAnswers } from "../../src/lib/v2/app-questions";

const startedAt = Date.now();
const env = (k: string, d = "") => process.env[k] ?? d;
const log = (...a: unknown[]) => console.log("[9to5]", ...a);

/**
 * Public repo: anyone can read the Actions logs, so only counts are printed — no company names, job
 * titles, questions or error text (those stay in the app: Applications, System status, run summaries).
 * Set PUBLIC_LOGS=full to see everything anyway (e.g. while debugging on a fork).
 */
// On GitHub Actions logs are hidden unless the repo is confirmed private (scheduled runs may not know).
if (env("GITHUB_ACTIONS") === "true" && env("GITHUB_REPO_PUBLIC") !== "false" && env("PUBLIC_LOGS") !== "full") {
  const SAFE = /^\[9to5\] (scheduled|manual) run|^\[9to5\] your own run|^\[9to5\] (simplify|company boards|workday boards|job-board links|company age|saved \d+|done in|Skipping|work left|run time budget|AI is out|stop applying)|^\[9to5\] user [0-9a-f]{8}(:| skipped)/;
  const raw = console.log.bind(console);
  console.log = (...a: unknown[]) => {
    const line = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
    if (SAFE.test(line)) raw(line.replace(/(company age: .*?checked).*/, "$1"));
  };
  const rawErr = console.error.bind(console);
  console.error = (...a: unknown[]) => rawErr("[9to5] error (details hidden on a public repo — see System status in the app)", a[0] instanceof Error ? a[0].name : "");
  console.warn = () => {};
}

function db(): SupabaseClient {
  const url = env("NEXT_PUBLIC_SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  return createClient(url, key, { auth: { persistSession: false } });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return "";
  }
};
/** "job-boards.greenhouse.io/acme" — one company's board, so a CAPTCHA at one company doesn't pause the rest. */
const siteKey = (u: string) => {
  try {
    const x = new URL(u);
    return `${x.hostname.toLowerCase()}/${x.pathname.split("/").filter(Boolean)[0] ?? ""}`;
  } catch {
    return "";
  }
};
// Career sites that make you create an account before applying.
const ACCOUNT_SITES = /(myworkdayjobs\.com|myworkdaysite\.com|icims\.com|taleo\.net|successfactors\.(com|eu)|oraclecloud\.com|brassring\.com|ultipro\.com|ukg\.net|avature\.net|phenompeople\.com)/i; // Jobvite and Eightfold let you apply as a guest — no account needed

// ── Anti-ban pacing (all tunable by env) ──────────────────────────────────
// 2–6 s between submissions per worker (was 6–15 s: ~7 minutes of a 25-minute run spent sleeping).
const PACE_MIN_S = Number(env("PACE_MIN_S", "2"));
const PACE_MAX_S = Number(env("PACE_MAX_S", "6"));
const ATS_DAILY_CAP = Number(env("ATS_DAILY_CAP", "500")); // per ATS host, all users combined (Greenhouse alone did 131 on good days)
const MAX_DAILY_CAP = MAX_DAILY_APPLY_CAP;
/** Workday portals: sign in / create the account with the saved login, then apply (set WORKDAY=false to turn off). */
const WORKDAY_ON = env("WORKDAY", "true") !== "false";
// Stop starting new applications after this many minutes, so the run ends before the workflow timeout.
let RUN_BUDGET_MS = Number(env("RUN_BUDGET_MIN", "40")) * 60_000;
/** Started with "Run now" / Run workflow (not the schedule). */
const MANUAL = env("GITHUB_EVENT_NAME") === "workflow_dispatch";
/**
 * "user" = started for one person (Run now, chat): it runs in its own lane next to the scheduled runs
 * (separate GitHub concurrency group) and works that person's own requests first. "auto" = the schedule.
 */
const RUN_MODE: "user" | "auto" = env("ONLY_USER") ? "user" : "auto";
/** applications.applying_until exists (migration 010): runs claim a job before applying, so two runs never send the same one. */
let CLAIMS = false;
/** Set when a run stopped with work left (time budget), so it can hand over to a follow-up run. */
let moreWorkLeft = false;
const timeLeft = () => RUN_BUDGET_MS - (Date.now() - startedAt);

async function activeCooldowns(sb: SupabaseClient): Promise<Map<string, string>> {
  const { data } = await sb.from("site_cooldowns").select("host,reason").gt("until", new Date().toISOString());
  return new Map((data ?? []).map((r) => [r.host as string, (r.reason as string) ?? ""]));
}
async function coolDown(sb: SupabaseClient, key: string, hours: number, reason: string) {
  if (!key) return;
  await sb.from("site_cooldowns").upsert({ host: key, until: new Date(Date.now() + hours * 3600_000).toISOString(), reason, updated_at: new Date().toISOString() });
  log(`cooldown ${key} for ${hours}h: ${reason}`);
}

/**
 * The portal a login belongs to. Every company has its own Workday account even though it's all "Workday":
 * acme.wd5.myworkdayjobs.com is Acme's own address, but on the shared myworkdaysite.com address the company is
 * in the path (wd1.myworkdaysite.com/recruiting/acme/...), so the key includes it — two companies never share a login.
 */
export function portalKey(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const tenant = /myworkdaysite\.com$/.test(host) ? u.pathname.match(/\/recruiting\/([^/]+)/i)?.[1]?.toLowerCase() : null;
    return tenant ? `${host}/${tenant}` : host;
  } catch {
    return "";
  }
}

/** Makes sure there's one saved login per company portal, so every job there reuses it. */
async function ensurePortalLogin(sb: SupabaseClient, userId: string, email: string, company: string, url: string) {
  const host = portalKey(url);
  if (!host) return;
  const { data } = await sb.from("application_accounts").select("id").eq("user_id", userId).eq("portal_host", host).maybeSingle();
  if (data) return;
  await sb.from("application_accounts").upsert(
    {
      user_id: userId,
      company_name: company,
      portal_host: host,
      portal_name: host,
      login_url: `https://${host}`,
      email_used: email,
      password_enc: encryptSecret(generatePortalPassword()),
      created_by: "agent",
      account_created: false,
    },
    { onConflict: "user_id,portal_host", ignoreDuplicates: true }
  );
}

/** The saved login for this portal, decrypted, if there is one. */
async function portalLogin(sb: SupabaseClient, userId: string, url: string): Promise<{ email: string; password: string } | null> {
  const host = portalKey(url);
  if (!host) return null;
  const { data } = await sb.from("application_accounts").select("email_used,password_enc").eq("user_id", userId).eq("portal_host", host).maybeSingle();
  if (!data?.password_enc) return null;
  try {
    return { email: data.email_used, password: decryptSecret(data.password_enc) };
  } catch {
    return null;
  }
}

const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/** Every row of a query, 1,000 at a time (the database never returns more than 1,000 rows per request, whatever .limit() says). */
async function allRows<T>(page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null }>, max: number): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < max; from += 1000) {
    const { data } = await page(from, from + 999);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/**
 * Claims one job for this run for 20 minutes (applications.applying_until), so the scheduled run and a
 * "Run now" run never fill the same form twice. Already-sent applications can't be claimed.
 */
async function claimJob(sb: SupabaseClient, base: { user_id: string; job_id: string } & Record<string, unknown>): Promise<boolean> {
  await sb.from("applications").upsert({ ...base, status: "queued" }, { onConflict: "user_id,job_id", ignoreDuplicates: true });
  const now = new Date().toISOString();
  const { data, error } = await sb
    .from("applications")
    .update({ applying_until: new Date(Date.now() + 20 * 60_000).toISOString() })
    .eq("user_id", base.user_id)
    .eq("job_id", base.job_id)
    .in("status", ["queued", "failed", "needs_user"])
    .or(`applying_until.is.null,applying_until.lt.${now}`)
    .select("id");
  if (error) {
    log(`  claim failed (${error.message.slice(0, 80)}) — applying anyway`);
    return true;
  }
  return (data?.length ?? 0) > 0;
}

// ── 1+2. Discover and verify ──────────────────────────────────────────────
/**
 * Employers' Workday sites searched for the roles users asked for (focus first), plus each board's
 * newest postings. Postings already saved aren't fetched again — they're only marked as still listed.
 */
/** Every Workday career site the database has seen in a posting link (hundreds more than the curated list). */
async function knownWorkdayBoards(sb: SupabaseClient): Promise<WorkdayBoard[]> {
  const rows = await allRows<{ company_name: string; apply_url: string | null; url: string }>((from, to) =>
    sb.from("job_postings").select("company_name,apply_url,url").or("apply_url.ilike.%myworkdayjobs.com%,url.ilike.%myworkdayjobs.com%").order("id").range(from, to), 30000);
  const curated = new Set(WORKDAY_BOARDS.map((b) => b.host));
  const found = new Map<string, WorkdayBoard>();
  for (const r of rows) {
    const u = r.apply_url && /myworkdayjobs/.test(r.apply_url) ? r.apply_url : r.url;
    const m = u?.match(/https:\/\/([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)/);
    if (!m || /confidential|executive|internal|employee/i.test(m[3])) continue;
    const host = `${m[1]}.${m[2]}`;
    if (curated.has(host) || found.has(host)) continue;
    found.set(host, { company: r.company_name, host, tenant: m[1], site: m[3], sector: sectorOf(r.company_name) });
  }
  return [...found.values()];
}

const SECTOR_HINTS: [WorkdayBoard["sector"], RegExp][] = [
  ["energy", /oil|gas|petro|energy|drill|offshore|pipeline|midstream|refin|lng|exploration|resources/i],
  ["mining", /mining|mine|minerals?|metals?|aggregates|materials|steel|copper|gold|coal|quarr|marietta|mosaic|freeport|newmont|alcoa|nucor/i],
  ["utilities", /electric|power|utilit|water|edison|duke|eversource|grid|nuclear|solar|wind/i],
];
const sectorOf = (company: string): WorkdayBoard["sector"] => SECTOR_HINTS.find(([, re]) => re.test(company))?.[0] ?? "services";

/** Sectors the users' roles point at (oil & gas, mining, utilities): those employers are searched first. */
function wantedSectors(roles: string[]): Set<WorkdayBoard["sector"]> {
  const t = roles.join(" ").toLowerCase();
  const out = new Set<WorkdayBoard["sector"]>();
  if (/oil|gas|offshore|rig\b|roustabout|floorhand|derrick|pipeline|lease operator|process operator|field operator|refin|petro|drill|wellsite|frac/.test(t)) out.add("energy");
  if (/mining|miner|mineral|quarry|metallurg|geolog/.test(t)) out.add("mining");
  if (/utilit|lineman|line worker|substation|power plant|electric(al)? (technician|operator)|nuclear/.test(t)) out.add("utilities");
  if (out.size) out.add("utilities").add("energy"); // the same field crafts are hired across all three
  return out;
}

/**
 * Employers' Workday sites searched for the roles users asked for (focus first), plus each board's
 * newest postings. Postings already saved aren't fetched again — they're only marked as still listed.
 * Boards: the curated list + every Workday site seen in a saved posting; employers in the sectors the user's
 * roles point at (oil & gas, mining, utilities) go first, the rest rotate.
 */
async function discoverWorkday(sb: SupabaseClient, roles: string[]): Promise<Posting[]> {
  // Newest postings + up to 10 of the roles users asked for (focus first). Titles are checked before details are fetched.
  const queries = ["", ...roles.slice(0, 10)];
  const seen = await allRows<{ source_key: string }>((from, to) =>
    sb.from("job_postings").select("source_key").eq("source", "workday").gte("last_seen_at", new Date(Date.now() - 3 * 86400_000).toISOString()).order("id").range(from, to), 20000);
  const known = new Set((seen ?? []).map((r) => r.source_key as string));
  const stillListed: string[] = [];
  const out: Posting[] = [];
  // Public repo (unlimited minutes): 20 minutes of searching; private: 8 (env WORKDAY_DISCOVER_MIN).
  const minutes = Number(env("WORKDAY_DISCOVER_MIN", "")) || ((await repoIsPublic()) ? 20 : 8);
  const deadline = Date.now() + minutes * 60_000;
  let scanned = 0;
  const all = [...WORKDAY_BOARDS, ...(await knownWorkdayBoards(sb).catch(() => [] as WorkdayBoard[]))];
  const wanted = wantedSectors(roles);
  const first = all.filter((b) => wanted.has(b.sector));
  const rest = all.filter((b) => !wanted.has(b.sector));
  // Start at a different employer each hour, so a run cut short by the deadline doesn't always miss the same ones.
  const rot = (list: WorkdayBoard[]) => {
    const i = list.length ? Math.floor(Date.now() / 3600_000) % list.length : 0;
    return [...list.slice(i), ...list.slice(0, i)];
  };
  const boards = [...rot(first), ...rot(rest)];
  for (const group of chunk(boards, 10)) {
    if (Date.now() > deadline) break;
    scanned += group.length;
    const res = await Promise.all(
      group.map((b) =>
        fetchWorkdayBoard(b, wanted.has(b.sector) ? queries : queries.slice(0, 6), { maxAgeDays: TUNING_LIMITS.max_age_days[1], perQuery: wanted.has(b.sector) ? 50 : 20, skip: (k) => (known.has(k) ? (stillListed.push(k), true) : false) }).catch(
          () => [] as Posting[]
        )
      )
    );
    for (const list of res) out.push(...list);
  }
  for (const part of chunk(stillListed, 300)) await sb.from("job_postings").update({ last_seen_at: new Date().toISOString(), active: true }).in("source_key", part);
  log(`workday boards: ${scanned}/${boards.length} employers (${first.length} in your fields first) × ${queries.length} searches → ${out.length} new US postings (${stillListed.length} already saved)`);
  return out;
}

/**
 * Everyone's target companies, read straight from their own careers sites before any other source: the whole
 * Greenhouse / Lever / Ashby / SmartRecruiters board (one request each), and on Workday the newest postings plus
 * a search for each wanted role. Postings carry the name the user gave the company, so they match it.
 */
async function discoverTargets(sb: SupabaseClient, targets: TargetCompany[], roles: string[]): Promise<Posting[]> {
  const boards = new Map<string, TargetCompany>();
  for (const c of targets) if (c.kind && c.kind !== "site" && c.kind !== "workable" && c.board) boards.set(`${c.kind}:${c.board.toLowerCase()}`, c);
  if (!boards.size) return [];
  const deadline = Date.now() + Number(env("TARGET_DISCOVER_MIN", "6")) * 60_000;
  const seen = await allRows<{ source_key: string }>((from, to) =>
    sb.from("job_postings").select("source_key").eq("source", "workday").gte("last_seen_at", new Date(Date.now() - 3 * 86400_000).toISOString()).order("id").range(from, to), 20000).catch(() => [] as { source_key: string }[]);
  const known = new Set(seen.map((r) => r.source_key));
  const stillListed: string[] = [];
  const out: Posting[] = [];
  let ok = 0;
  for (const group of chunk([...boards.values()], 6)) {
    if (Date.now() > deadline) break;
    const lists = await Promise.all(
      group.map(async (c): Promise<Posting[]> => {
        const board = c.board!;
        if (c.kind === "greenhouse") return fetchGreenhouse(board);
        if (c.kind === "lever") return fetchLever(board);
        if (c.kind === "ashby") return fetchAshby(board);
        if (c.kind === "smartrecruiters") return fetchSmartRecruiters(board);
        const [host, site] = board.split("/");
        if (!host || !site) return [];
        const wd: WorkdayBoard = { company: c.name, host, tenant: host.split(".")[0], site, sector: "services" };
        const queries = ["", ...new Set([...c.roles, ...roles])].slice(0, 9);
        return fetchWorkdayBoard(wd, queries, { maxAgeDays: TUNING_LIMITS.max_age_days[1], perQuery: 50, skip: (k) => (known.has(k) ? (stillListed.push(k), true) : false) });
      })
    );
    lists.forEach((list, i) => {
      if (list.length) ok++;
      for (const p of list) out.push({ ...p, company_name: group[i].name });
    });
  }
  for (const part of chunk(stillListed, 300)) await sb.from("job_postings").update({ last_seen_at: new Date().toISOString(), active: true }).in("source_key", part);
  log(`target companies: ${boards.size} careers sites checked first (${ok} with US openings) -> ${out.length} postings (${stillListed.length} already saved)`);
  return out;
}

/**
 * Target companies whose careers site isn't known yet (or was last looked for over 3 days ago and not found):
 * look again, and save what's found. A few per user per run.
 */
async function refreshTargets(sb: SupabaseClient, u: UserRow, s: Settings | undefined): Promise<TargetCompany[]> {
  const list = targetsOf(u, s);
  const stale = (c: TargetCompany) => !c.kind || (c.kind === "site" && (!c.checked_at || Date.now() - Date.parse(c.checked_at) > 3 * 86400_000));
  const todo = list.filter(stale).slice(0, Number(env("TARGET_DETECT_PER_RUN", "8")));
  if (!todo.length) return list;
  let found = 0;
  for (const c of todo) {
    const d = await detectCompany(c.careers_url || c.link || c.name, { name: c.name, timeoutMs: 8000 }).catch(() => null);
    c.checked_at = new Date().toISOString();
    if (!d) continue;
    if (d.kind !== "site" || !c.kind) {
      Object.assign(c, { careers_url: d.careers_url ?? c.careers_url, kind: d.kind, board: d.board, detected: d.note });
      if (d.kind !== "site") found++;
    }
  }
  const err = await saveTargetCompanies(sb, u.id, list);
  log(`  target companies: looked for ${todo.length} careers site(s), found ${found}${err ? " (not saved)" : ""}`);
  return list;
}

async function discover(sb: SupabaseClient, roles: string[], targets: TargetCompany[] = []): Promise<(Posting & { id: string; verification_status: string; verification_score: number })[]> {
  // Target companies first, on their own (so the other sources can't crowd them out of the time).
  const targeted = await discoverTargets(sb, targets, roles).catch((e) => {
    log(`target companies failed: ${(e as Error).message.slice(0, 120)}`);
    return [] as Posting[];
  });
  const [interns, newGrad, remote, workday] = await Promise.all([fetchSimplify("internships"), fetchSimplify("new_grad"), fetchRemoteFeeds(), discoverWorkday(sb, roles)]);
  log(`simplify internships=${interns.length} new_grad=${newGrad.length} remote_feeds=${remote.length} workday=${workday.length}`);

  // Companies discovered automatically from the curated lists; scan a rotating slice of their boards each run.
  const simplifyAll = [...interns, ...newGrad];
  const names = new Map<string, string>();
  for (const p of simplifyAll) if (p.ats_board) names.set(`${p.ats}:${p.ats_board.toLowerCase()}`, p.company_name);
  // Boards: companies on the curated lists + every Greenhouse/Lever/Ashby company already seen in the
  // database (from any source) + a starter list of well-known employers. Wider net, same verification.
  const known = new Map(boardsFrom(simplifyAll).map((b) => [`${b.ats}:${b.board.toLowerCase()}`, b]));
  const dbBoards = await allRows<{ ats: "greenhouse" | "lever" | "ashby"; ats_board: string; company_name: string }>((from, to) =>
    sb.from("job_postings").select("ats,ats_board,company_name").in("ats", ["greenhouse", "lever", "ashby"]).not("ats_board", "is", null).order("id").range(from, to), 20000);
  for (const r of dbBoards ?? []) {
    const k = `${r.ats}:${String(r.ats_board).toLowerCase()}`;
    if (!known.has(k)) known.set(k, { ats: r.ats, board: r.ats_board });
    if (!names.has(k) && r.company_name) names.set(k, r.company_name);
  }
  for (const b of EXTRA_BOARDS) if (!known.has(`${b.ats}:${b.board}`)) known.set(`${b.ats}:${b.board}`, b);
  const boards = [...known.values()].sort((a, b) => `${a.ats}${a.board}`.localeCompare(`${b.ats}${b.board}`));
  // ~4 s per 40 boards: scan 160 a run so every board is seen about every couple of runs.
  const batch = Number(env("BOARD_BATCH", "300"));
  const slot = Math.floor(Date.now() / (3 * 3600_000)) % Math.max(1, Math.ceil(boards.length / batch));
  const slice = boards.slice(slot * batch, slot * batch + batch);
  const boardPostings: Posting[] = [];
  for (const group of chunk(slice, 8)) {
    const res = await Promise.all(
      group.map((b) => (b.ats === "greenhouse" ? fetchGreenhouse(b.board) : b.ats === "lever" ? fetchLever(b.board) : fetchAshby(b.board)))
    );
    for (const list of res)
      for (const p of list) boardPostings.push({ ...p, company_name: names.get(`${p.ats}:${(p.ats_board ?? "").toLowerCase()}`) ?? p.company_name });
  }
  log(`company boards: ${slice.length}/${boards.length} scanned this run → ${boardPostings.length} STEM US postings`);

  const all = new Map<string, Posting>();
  for (const p of [...targeted, ...workday, ...simplifyAll, ...boardPostings, ...remote]) if (!all.has(p.source_key)) all.set(p.source_key, p);
  const postings = [...all.values()];

  // Job-board links → the employer's real application page when the board shows it (The Muse etc.),
  // so the agent can apply there itself. Only postings not saved before, a few at a time.
  const boardLinks = postings.filter((p) => isAggregator(p.apply_url || p.url));
  if (boardLinks.length) {
    const { data: known } = await sb.from("job_postings").select("source_key").in("source_key", boardLinks.map((p) => p.source_key).slice(0, 500));
    const seenKeys = new Set((known ?? []).map((k) => k.source_key));
    let resolved = 0;
    for (const part of chunk(boardLinks.filter((p) => !seenKeys.has(p.source_key)).slice(0, 120), 6)) {
      await Promise.all(
        part.map(async (p) => {
          const direct = await resolveDirectLink(p.apply_url || p.url);
          if (!direct) return;
          p.apply_url = direct.url;
          p.ats = direct.ats as Posting["ats"];
          resolved++;
        })
      );
    }
    log(`job-board links: ${resolved}/${boardLinks.length - seenKeys.size} resolved to the employer's application page`);
  }

  const limits = await freeTierSnapshot(sb);
  if (!limits.database.allowed) {
    log(`SKIP saving postings: ${limits.database.reason}`);
    return [];
  }

  // Company history for postings outside vetted sources: how old is the employer's own website domain?
  const unvetted = postings.filter((p) => !["simplify_internships", "simplify_new_grad", "greenhouse", "lever", "ashby"].includes(p.source));
  const domains = [...new Set(unvetted.map((p) => employerDomain(p.apply_url || p.url)).filter((d): d is string => Boolean(d)))].slice(0, 150);
  const ages = new Map<string, number | null>();
  for (const part of chunk(domains, 8)) await Promise.all(part.map(async (d) => ages.set(d, await domainAgeYears(d))));
  const young = [...ages].filter(([, y]) => y != null && y < 1).map(([d]) => d);
  if (domains.length) log(`company age: ${domains.length} employer sites checked${young.length ? `, under a year old: ${young.slice(0, 5).join(", ")}` : ""}`);
  const ageOf = (p: Posting) => {
    const d = employerDomain(p.apply_url || p.url);
    return d ? (ages.get(d) ?? null) : null;
  };

  const now = new Date().toISOString();
  const saved: (Posting & { id: string; verification_status: string; verification_score: number })[] = [];
  for (const part of chunk(postings, 400)) {
    const rows = part.map((p) => {
      const v = verifyPosting(p, undefined, ageOf(p));
      return {
        ...p,
        salary_min: p.salary_min ?? null,
        salary_max: p.salary_max ?? null,
        last_seen_at: now,
        active: true,
        verification_status: v.status,
        verification_score: v.score,
        verification_signals: v.signals,
        verified_at: now,
      };
    });
    const { data, error } = await sb.from("job_postings").upsert(rows, { onConflict: "source_key" }).select("id,source_key");
    if (error) {
      log("posting upsert error:", error.message);
      continue;
    }
    const ids = new Map((data ?? []).map((r) => [r.source_key as string, r.id as string]));
    for (const r of rows) {
      const id = ids.get(r.source_key);
      if (id) saved.push({ ...r, salary_min: r.salary_min ?? undefined, salary_max: r.salary_max ?? undefined, id });
    }
  }
  await bumpUsage(sb, "jobs_discovered", saved.length);

  // Postings no longer listed go inactive; old inactive ones are removed to keep the database small.
  await sb.from("job_postings").update({ active: false }).lt("last_seen_at", new Date(Date.now() - 4 * 86400_000).toISOString()).eq("active", true);
  await sb.from("job_postings").delete().eq("active", false).lt("last_seen_at", new Date(Date.now() - 30 * 86400_000).toISOString());
  const counts = saved.reduce<Record<string, number>>((m, p) => ((m[p.verification_status] = (m[p.verification_status] ?? 0) + 1), m), {});
  log(`saved ${saved.length} postings`, counts);
  return saved;
}

// ── 3. Match per user ─────────────────────────────────────────────────────
interface UserRow {
  id: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  job_email: string | null;
  phone: string | null;
  city: string | null;
  state: string | null;
  linkedin_url: string | null;
  github_url: string | null;
  website_url: string | null;
  school: string | null;
  graduation_date: string | null;
  work_authorized_us: boolean | null;
  sponsorship_needed: boolean | null;
  relocation: boolean | null;
  skills: string[] | null;
  target_roles: string[] | null;
  /** Roles asked for most recently in chat (migration 008; missing on older databases). */
  focus_roles?: string[] | null;
  job_levels: string[] | null;
  min_salary: number | null;
  locations: string[] | null;
  keywords_include: string[] | null;
  keywords_exclude: string[] | null;
  excluded_companies: string[] | null;
  resume_path: string | null;
  resume_parsed: ParsedResume | null;
  resume_updated_at: string | null;
  updated_at: string | null;
  application_answers?: AppAnswers | null;
  answer_memory?: AppAnswers | null;
  custom_answers?: CustomAnswers | null;
  inbox_email?: string | null;
  inbox_host?: string | null;
  inbox_password_enc?: string | null;
  inbox_error?: string | null;
  /** Target companies (migration 012; before it, autopilot_settings.tuning.target_companies). */
  target_companies?: unknown;
}
interface Settings {
  user_id: string;
  paused: boolean | null;
  emergency_stop: boolean | null;
  auto_submit_enabled: boolean | null;
  daily_apply_cap: number | null;
  min_fit_score: number | null;
  /** Settings → How the agent picks jobs (migration 010). */
  tuning?: unknown;
}

function toMatchProfile(u: UserRow): MatchProfile {
  return {
    skills: [...new Set([...(u.skills ?? []), ...(u.resume_parsed?.skills ?? [])])],
    target_roles: u.target_roles?.length ? u.target_roles : (u.resume_parsed?.target_roles ?? []),
    job_levels: u.job_levels ?? ["internship", "new_grad", "entry"],
    min_salary: u.min_salary ?? 40000,
    locations: u.locations ?? ["remote_us", "my_state"],
    relocation: u.relocation,
    keywords_include: u.keywords_include ?? [],
    keywords_exclude: u.keywords_exclude ?? [],
    excluded_companies: u.excluded_companies ?? [],
    focus_roles: u.focus_roles ?? [],
    home_state: u.state,
    target_companies: TARGETS.get(u.id) ?? [],
  };
}
/** Each user's target companies for this run (set in main, after their careers sites were looked up). */
const TARGETS = new Map<string, TargetCompany[]>();

async function matchUser(
  sb: SupabaseClient,
  u: UserRow,
  fresh: (Posting & { id: string; verification_status: string; verification_score: number })[],
  lastRunAt: string | null
): Promise<number> {
  // This run's postings are ALWAYS matched. When the profile changed, the stored pool is matched too.
  // (It used to REPLACE this run's postings with the stored pool, and the database returns at most 1,000 rows
  // per request — so with the profile "changed" on most runs (the agent saves its answer memory to the profile
  // every run), thousands of new postings a day were never matched: ~1,000 matches/day fell to ~20.)
  const byKey = new Map(fresh.map((p) => [p.source_key, p]));
  const changed = !lastRunAt || [u.updated_at, u.resume_updated_at].some((t) => t && t > lastRunAt);
  if (changed) {
    const cutoff = new Date(Date.now() - TUNING_LIMITS.max_age_days[1] * 86400_000).toISOString();
    for (let from = 0; from < Number(env("REMATCH_POOL", "8000")); from += 1000) {
      const { data } = await sb
        .from("job_postings")
        .select("id,source,source_key,company_name,title,level,locations,is_remote,url,apply_url,ats,salary_min,salary_max,description,verification_status,verification_score,posted_at")
        .eq("active", true)
        .neq("verification_status", "rejected")
        .or(`posted_at.is.null,posted_at.gte.${cutoff}`)
        .order("last_seen_at", { ascending: false })
        .range(from, from + 999);
      for (const p of (data ?? []) as typeof fresh) if (!byKey.has(p.source_key)) byKey.set(p.source_key, p);
      if (!data || data.length < 1000) break;
    }
  }
  const pool = [...byKey.values()];
  const profile = toMatchProfile(u);
  const matches = pool
    .filter((p) => p.verification_status !== "rejected")
    .map((p) => ({ p, m: matchPosting(profile, { ...p, salary_min: p.salary_min ?? null, salary_max: p.salary_max ?? null, description: p.description ?? null, level: p.level }) }))
    .filter((x) => x.m.eligible && x.m.score >= 40)
    .sort((a, b) => b.m.score - a.m.score)
    // Every good match is kept (was 300), so "apply to all" really means all.
    .slice(0, Number(env("MATCH_LIMIT", "3000")));
  if (!matches.length) return 0;
  const rows = matches.map(({ p, m }) => ({
    user_id: u.id,
    idempotency_key: p.source_key,
    posting_id: p.id,
    title: p.title,
    company_name: p.company_name,
    url: p.url,
    source: p.source,
    fit_score: m.score,
    fit_reasons: m.reasons,
    trust_score: p.verification_score,
  }));
  for (const part of chunk(rows, 300)) {
    const { error } = await sb.from("jobs").upsert(part, { onConflict: "user_id,idempotency_key" });
    if (error) log(`jobs upsert error for ${u.id}:`, error.message);
  }
  return rows.length;
}

// ── 4. Auto-apply per user ────────────────────────────────────────────────
type JobRow = {
  id: string;
  title: string;
  company_name: string;
  url: string;
  fit_score: number | null;
  posting_id: string;
  job_postings: { ats: string; apply_url: string; url: string; verification_status: string; description: string; posted_at: string | null };
};
const JOB_COLS = "id,title,company_name,url,fit_score,posting_id, job_postings!inner(ats,apply_url,url,verification_status,description,posted_at)";

async function applyForUser(sb: SupabaseClient, u: UserRow, s: Settings, browser: import("playwright").Browser): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  const bump = (k: string) => (result[k] = (result[k] ?? 0) + 1);
  const dryRun = env("APPLY_DRY_RUN") === "true";
  const cap = Math.max(0, Math.min(MAX_DAILY_CAP, s.daily_apply_cap ?? DEFAULT_DAILY_CAP));
  const tune: Tuning = readTuning(s.tuning);
  const COMPANY_CAP = Number(env("COMPANY_DAILY_CAP", "")) || tune.company_cap;
  const old = (postedAt: string | null) => tooOld(postedAt, tune.max_age_days);
  const startOfDay = `${today()}T00:00:00Z`;

  // Today's submissions for this user, overall and per company (max COMPANY_CAP per company per day).
  const { data: todayApps } = await sb.from("applications").select("status, jobs(company_name)").eq("user_id", u.id).gte("submitted_at", startOfDay);
  const perCompanyToday: Record<string, number> = {};
  for (const a of (todayApps ?? []) as unknown as { jobs: { company_name: string } | null }[]) {
    const k = companyKey(a.jobs?.company_name);
    if (k) perCompanyToday[k] = (perCompanyToday[k] ?? 0) + 1;
  }
  let remaining = cap - (todayApps ?? []).length;
  if (remaining <= 0) return { cap_reached: 1 };
  if (!u.resume_parsed?.experience && !u.resume_path) return { no_resume: 1 };
  const email = u.job_email;
  const [first, ...rest] = (u.full_name ?? "").trim().split(/\s+/);
  const firstName = u.first_name || first;
  const lastName = u.last_name || rest.join(" ");
  if (!email || !firstName || !lastName) return { missing_contact: 1 };

  // Answer everything the "Needs you" pile is waiting on (one AI call per ~30 distinct questions) and requeue it.
  if (env("ANSWER_WAITING", "true") !== "false") {
    const filled = await answerWaitingQuestions(
      sb,
      u.id,
      {
        name: `${firstName} ${lastName}`,
        facts: {
          location: [u.city, u.state].filter(Boolean).join(", "),
          school: u.school,
          graduation: u.graduation_date,
          authorized_to_work_in_us: u.work_authorized_us,
          needs_visa_sponsorship: u.sponsorship_needed,
          willing_to_relocate: u.relocation ?? true,
          jobs: (u.resume_parsed?.experience ?? []).map((e) => `${e.title} @ ${e.company} (${e.start ?? "?"} – ${e.end ?? "?"})`),
          resume: u.resume_parsed ? resumeToText(u.resume_parsed).slice(0, 5000) : "",
        },
        memory: cleanMemory((u.answer_memory ?? {}) as Record<string, string>),
        custom: customStore(u.custom_answers),
        answers: u.application_answers ?? {},
      },
      (m) => log(m),
      dryRun
    );
    u.answer_memory = filled.memory;
    if (filled.aiCalls) result.ai_calls = (result.ai_calls ?? 0) + filled.aiCalls;
    if (filled.requeued) result.requeued_from_needs_you = filled.requeued;
  }

  // Candidates: everything queued + the agent's best fresh verified matches.
  // Queued jobs, plus earlier attempts that crashed (up to 3 tries) — otherwise a bad run loses them for good.
  const { data: queued } = await sb
    .from("applications")
    .select("id,job_id,requested_by,created_at")
    .eq("user_id", u.id)
    .or(env("APPLY_ONLY_COMPANY") ? "status.in.(queued,failed,needs_user)" : "status.eq.queued,and(status.eq.failed,or(attempts.is.null,attempts.lt.3))")
    .order("created_at")
    .limit(1000);
  // Every earlier application: what's taken, and what the agent has learned about which sites go through.
  const existing: { job_id: string; apply_url: string | null; status: string; submitted_at: string | null; status_updated_at: string | null }[] = [];
  for (let from = 0; from < 10000; from += 1000) {
    const { data } = await sb.from("applications").select("job_id,apply_url,status,submitted_at,status_updated_at").eq("user_id", u.id).range(from, from + 999);
    existing.push(...((data ?? []) as typeof existing));
    if (!data || data.length < 1000) break;
  }
  const taken = new Set(existing.map((a) => a.job_id));
  const learned = learnRoutes(existing);
  const famLine = [...learned.byFamily].map(([f, v]) => `${f} ${v.sent}/${v.tries}`).join(", ");
  if (famLine) log(`  what works (sent/tried): ${famLine}`);
  const minFit = s.min_fit_score ?? DEFAULT_MIN_FIT;
  // Wide pool (not just the 200 best fits, which crowded out new postings); freshness decides below.
  const { data: best } = await sb
    .from("jobs")
    .select(JOB_COLS)
    .eq("user_id", u.id)
    .eq("dismissed", false)
    .gte("fit_score", minFit)
    .eq("job_postings.verification_status", "verified")
    .or(WORKDAY_ON ? AUTO_SUBMIT_OR : AUTO_SUBMIT_OR.replace(",workday", ""), { referencedTable: "job_postings" })
    .order("created_at", { ascending: false })
    .limit(1000);

  type Item = { appId?: string; job: JobRow; company: string; fit: number; postedAt: string | null; userRequested: boolean; routeBonus: number; focus: boolean; targetBonus?: number };
  const isFocus = (j: JobRow) => isFocusTitle(j.title, u.focus_roles, j.job_postings.description ?? "");
  const targets = TARGETS.get(u.id) ?? [];
  const targetBonus = (j: JobRow) => {
    const t = targetFor(targets, { company_name: j.company_name });
    return t ? TIER_BONUS[t.tier] : 0;
  };
  const items: Item[] = [];
  const queuedInfo = new Map((queued ?? []).map((q) => [q.job_id as string, { id: q.id as string, byUser: q.requested_by === "user" || q.requested_by === "chat", at: q.created_at as string }]));
  const queuedJobs: JobRow[] = [];
  for (const part of chunk([...queuedInfo.keys()], 100)) {
    const { data: qJobs } = await sb.from("jobs").select(JOB_COLS).in("id", part);
    queuedJobs.push(...((qJobs ?? []) as unknown as JobRow[]));
  }

  // Another route to the same job: when a posting's site can't be automated or keeps failing, the same
  // company + title is often also on Greenhouse / Lever / Ashby / Workable (company boards are scanned too).
  const needsAlt = (j: JobRow) => {
    const url = j.job_postings.apply_url || j.job_postings.url;
    const auto = canAutoSubmit({ ats: j.job_postings.ats, verification_status: j.job_postings.verification_status, apply_url: j.job_postings.apply_url, url: j.job_postings.url }) || (WORKDAY_ON && /myworkday(jobs|site)\.com/i.test(url));
    return !auto || judgeRoute(learned, url).skip;
  };
  const altFor = new Map<string, { ats: string; apply_url: string; url: string }>();
  const altCompanies = [...new Set(queuedJobs.filter(needsAlt).map((j) => j.company_name))].slice(0, 150);
  for (const part of chunk(altCompanies, 50)) {
    const { data: alts } = await sb
      .from("job_postings")
      .select("company_name,title,ats,apply_url,url,verification_status")
      .in("company_name", part)
      .eq("active", true)
      .eq("verification_status", "verified")
      .or(AUTO_SUBMIT_OR.replace(",workday", ""))
      .limit(2000);
    for (const a of alts ?? []) {
      const url = a.apply_url || a.url;
      if (judgeRoute(learned, url).skip) continue;
      altFor.set(`${companyKey(a.company_name)}|${titleKey(a.title)}`, { ats: a.ats, apply_url: a.apply_url, url: a.url });
    }
  }

  let staleClosed = 0;
  for (const j of queuedJobs) {
    const info = queuedInfo.get(j.id)!;
    // Old postings the agent queued itself: close them instead of spending a run on them.
    if (!info.byUser && old(j.job_postings.posted_at)) {
      staleClosed++;
      if (!dryRun) await sb.from("applications").update({ status: "closed", error: `Skipped: posted ${Math.round(ageDays(j.job_postings.posted_at) ?? 0)} days ago (older than ${tune.max_age_days}) — fresh postings first` }).eq("id", info.id);
      continue;
    }
    // Without claims (no migration 010) the two lanes split the work: a "Run now" run takes what you asked
    // for, and the scheduled run leaves your fresh requests (under 2 hours old) to it.
    if (!CLAIMS && RUN_MODE === "auto" && info.byUser && Date.now() - Date.parse(info.at) < 2 * 3600_000) continue;
    if (needsAlt(j)) {
      const alt = altFor.get(`${companyKey(j.company_name)}|${titleKey(j.title)}`);
      if (alt) {
        log(`  ${j.company_name} / ${j.title}: using ${familyOf(alt.apply_url || alt.url)} instead of ${familyOf(j.job_postings.apply_url || j.job_postings.url)}`);
        j.job_postings = { ...j.job_postings, ats: alt.ats, apply_url: alt.apply_url, url: alt.url, verification_status: "verified" };
        bump("alternate_route");
      }
    }
    const verdict = judgeRoute(learned, j.job_postings.apply_url || j.job_postings.url);
    if (verdict.skip && !info.byUser) {
      bump("route_skipped");
      if (!dryRun) await sb.from("applications").update({ status: "needs_user", error: `The agent stopped trying this site (${verdict.reason}) — open it and apply yourself` }).eq("id", info.id);
      continue;
    }
    items.push({ appId: info.id, job: j, company: j.company_name, fit: j.fit_score ?? 50, postedAt: j.job_postings.posted_at, userRequested: info.byUser, routeBonus: judgeRoute(learned, j.job_postings.apply_url || j.job_postings.url).bonus, focus: isFocus(j), targetBonus: targetBonus(j) });
  }
  if (staleClosed) {
    result.stale_skipped = staleClosed;
    log(`  closed ${staleClosed} queued posting(s) older than ${tune.max_age_days} days`);
  }
  for (const j of (best ?? []) as unknown as JobRow[]) {
    if (taken.has(j.id) || old(j.job_postings.posted_at)) continue;
    // A "Run now" run without claims sticks to your requests and focus roles (the schedule does the rest).
    if (!CLAIMS && RUN_MODE === "user" && !isFocus(j)) continue;
    const verdict = judgeRoute(learned, j.job_postings.apply_url || j.job_postings.url);
    if (verdict.skip) {
      bump("route_skipped");
      continue;
    }
    items.push({ job: j, company: j.company_name, fit: j.fit_score ?? 50, postedAt: j.job_postings.posted_at, userRequested: false, routeBonus: verdict.bonus, focus: isFocus(j), targetBonus: targetBonus(j) });
  }
  // Target companies: their matches count even a little under your minimum fit, and the newest 1,000 above
  // may not include them, so they're fetched by name.
  const targetNames = [...new Set(targets.flatMap((c) => [c.name, ...(c.aliases ?? [])]))];
  if (targetNames.length) {
    const inPool = new Set(items.map((x) => x.job.id));
    let added = 0;
    for (const part of chunk(targetNames, 40)) {
      const { data: tJobs } = await sb
        .from("jobs")
        .select(JOB_COLS)
        .eq("user_id", u.id)
        .eq("dismissed", false)
        .in("company_name", part)
        .gte("fit_score", Math.max(40, minFit - 10))
        .eq("job_postings.verification_status", "verified")
        .order("created_at", { ascending: false })
        .limit(500);
      for (const j of (tJobs ?? []) as unknown as JobRow[]) {
        if (inPool.has(j.id) || taken.has(j.id) || old(j.job_postings.posted_at)) continue;
        const url = j.job_postings.apply_url || j.job_postings.url;
        const auto = canAutoSubmit({ ats: j.job_postings.ats, verification_status: j.job_postings.verification_status, apply_url: j.job_postings.apply_url, url: j.job_postings.url }) || (WORKDAY_ON && /myworkday(jobs|site)\.com/i.test(url)) || (j.job_postings.ats === "other" && !ACCOUNT_SITES.test(url) && !needsAccountSite(url) && !/smartrecruiters\.com/i.test(url));
        if (!auto) continue;
        const verdict = judgeRoute(learned, url);
        if (verdict.skip) continue;
        inPool.add(j.id);
        items.push({ job: j, company: j.company_name, fit: j.fit_score ?? 50, postedAt: j.job_postings.posted_at, userRequested: false, routeBonus: verdict.bonus, focus: isFocus(j), targetBonus: targetBonus(j) });
        added++;
      }
    }
    if (added) log(`  ${added} more job(s) at your target companies`);
  }
  // Jobs on employers' own careers sites (and other sites without a dedicated filler): the agent opens them and
  // follows "Apply" (resolve-apply.ts). A slice per run, after the known sites (each look costs ~10 s).
  if (env("OPEN_SITES", "true") !== "false") {
    const { data: ownSite } = await sb
      .from("jobs")
      .select(JOB_COLS)
      .eq("user_id", u.id)
      .eq("dismissed", false)
      .gte("fit_score", minFit)
      .eq("job_postings.verification_status", "verified")
      .eq("job_postings.ats", "other")
      .order("fit_score", { ascending: false })
      .limit(Number(env("OWN_SITE_PER_RUN", "150")));
    let added = 0;
    for (const j of (ownSite ?? []) as unknown as JobRow[]) {
      const url = j.job_postings.apply_url || j.job_postings.url;
      if (taken.has(j.id) || old(j.job_postings.posted_at) || ACCOUNT_SITES.test(url) || needsAccountSite(url) || /smartrecruiters\.com/i.test(url)) continue;
      if (canAutoSubmit({ ats: j.job_postings.ats, verification_status: j.job_postings.verification_status, apply_url: j.job_postings.apply_url, url: j.job_postings.url })) continue; // already in the pool above
      items.push({ job: j, company: j.company_name, fit: (j.fit_score ?? 50) - 10, postedAt: j.job_postings.posted_at, userRequested: false, routeBonus: 0, focus: isFocus(j), targetBonus: targetBonus(j) });
      added++;
    }
    if (added) log(`  ${added} job(s) on employers' own sites to try (the agent follows their Apply button)`);
  }

  // The same job often appears as two postings (curated list + company board): apply once.
  const seenJob = new Set<string>();
  const unique = items.filter((x) => {
    const k = `${companyKey(x.company)}|${titleKey(x.job.title)}`;
    if (seenJob.has(k)) return false;
    seenJob.add(k);
    return true;
  });
  if (items.length !== unique.length) log(`  ${items.length - unique.length} duplicate posting(s) of the same job skipped`);
  // Freshest + best-fitting first; at most COMPANY_CAP per company per day.
  const { picked, skippedForCompanyCap } = planQueue(unique, { appliedToday: perCompanyToday, perCompany: COMPANY_CAP, freshWeight: freshWeight(tune.order), focusFirst: tune.focus_first, mineFirst: tune.mine_first });
  const focusCount = picked.filter((x) => x.focus).length;
  const targetCount = picked.filter((x) => x.targetBonus).length;
  if (targets.length) {
    log(`  target companies (${targets.length}): ${targetCount} matching job(s) go first`);
    result.target_company_jobs = targetCount;
  }
  if (u.focus_roles?.length) {
    log(`  focus (${u.focus_roles.join(", ")}): ${focusCount} matching job(s) go first`);
    result.focus_jobs = focusCount;
  }
  for (const x of skippedForCompanyCap) {
    bump("company_daily_cap");
    if (x.appId && !dryRun)
      await sb.from("applications").update({ error: `Waiting: ${COMPANY_CAP} applications to ${x.company} already planned today — goes on a later day` }).eq("id", x.appId);
  }

  // Pacing data: cooldowns and today's per-site volume (all users).
  const cooldowns = await activeCooldowns(sb);
  const { data: todayAll } = await sb.from("applications").select("apply_url").eq("status", "submitted").gte("submitted_at", startOfDay);
  const hostCount: Record<string, number> = {};
  for (const a of todayAll ?? []) {
    const h = hostOf(a.apply_url ?? "");
    hostCount[h] = (hostCount[h] ?? 0) + 1;
  }
  let submittedThisRun = 0;
  /** Tailored copies made this run, by resume + job title: similar jobs reuse one instead of a new AI resume each. */
  const tailoredCache = new Map<string, { path: string; focus: string | null }>();
  /** Tailored PDFs already kept in storage this run (local file → storage path), so a reused copy is uploaded once. */
  const sentCopies = new Map<string, string>();
  /** CAPTCHAs per site host in this run (2 → the whole site pauses). */
  const captchaByHost: Record<string, number> = {};
  let memory: AppAnswers = cleanMemory({ ...(u.answer_memory ?? {}) } as Record<string, string>);
  let memoryChanged = Object.keys(memory).length !== Object.keys(u.answer_memory ?? {}).length;

  const dir = mkdtempSync(join(tmpdir(), "9to5-"));
  // Every resume the user keeps (Resume library); each job gets the one that fits it best.
  const library = await loadLibrary(sb, u.id, u).catch(() => ({ resumes: [] as ResumeEntry[] }));
  const originals = new Map<string, string | null>();
  // One download per resume, shared by the parallel workers (a promise, so two workers never write the same
  // file name for different resumes — "original-0.pdf" used to be overwritten mid-run).
  const downloads = new Map<string, Promise<string | null>>();
  const download = (path: string) => {
    if (!downloads.has(path))
      downloads.set(
        path,
        (async () => {
          for (let tryNo = 0; tryNo < 3; tryNo++) {
            const { data } = await sb.storage.from("resumes").download(path);
            if (data) {
              const local = join(dir, `original-${path.replace(/[^a-z0-9]+/gi, "_").slice(-60)}.pdf`);
              writeFileSync(local, Buffer.from(await data.arrayBuffer()));
              originals.set(path, local);
              return local;
            }
            await sleep(1500);
          }
          return null;
        })()
      );
    return downloads.get(path)!;
  };
  /** The chosen resume's PDF, else the main resume's — a failed download never stops the run. */
  const originalFor = async (entry: ResumeEntry | null): Promise<string | null> => {
    const first = entry?.path ?? u.resume_path;
    const got = first ? await download(first) : null;
    if (got || !u.resume_path || u.resume_path === first) return got;
    return download(u.resume_path);
  };
  // RESUME_TAILOR: "ai" (reword bullets with the backup AI — never spends Gemini), "free" (reorder +
  // bold the job's keywords), "off" (always upload the original PDF untouched).
  const tailorMode = env("RESUME_TAILOR", fallbackConfigured() ? "ai" : "free");
  const applicant: Applicant = {
    first_name: firstName,
    last_name: lastName,
    email,
    phone: u.phone,
    city: u.city,
    state: u.state,
    linkedin_url: u.linkedin_url,
    github_url: u.github_url,
    website_url: u.website_url,
    school: u.school,
    graduation_date: u.graduation_date,
    work_authorized_us: u.work_authorized_us,
    sponsorship_needed: u.sponsorship_needed,
    relocation: u.relocation,
    resume_text: u.resume_parsed ? resumeToText(u.resume_parsed) : "",
    experience: (u.resume_parsed?.experience ?? []).map((e) => ({ title: e.title, company: e.company, start: e.start, end: e.end, location: e.location ?? null, bullets: (e.bullets ?? []).map((b) => b.replace(/\*\*/g, "")) })),
    skills: [...new Set([...(u.resume_parsed?.skills ?? []), ...(u.skills ?? [])])],
    gpa: (u.resume_parsed?.education ?? []).find((e) => e.gpa)?.gpa ?? null,
    // Bachelor's first: Workday's Education 1 is usually the completed / nearest degree.
    education: [...(u.resume_parsed?.education ?? [])]
      .sort((x, y) => (/bachelor/i.test(y.degree ?? "") ? 1 : 0) - (/bachelor/i.test(x.degree ?? "") ? 1 : 0))
      .map((e) => ({ school: e.school, degree: e.degree, field: e.field, graduation: e.graduation, gpa: e.gpa ?? null })),
    answers: u.application_answers ?? {},
    memory,
    custom: customStore(u.custom_answers),
  };
  // The user's Gmail (Connect with Google, or app password) for codes sites email during an application.
  const inbox = { inbox_email: u.inbox_email ?? null, inbox_host: u.inbox_host ?? null, inbox_password_enc: u.inbox_password_enc ?? null };
  // Only a sign-in problem (wrong app password, Google access removed) disables Gmail; anything else is retried.
  const inboxBroken = Boolean(u.inbox_error && /(password|expired|removed|connect with google|credentials|sign-in|imap is turned off)/i.test(u.inbox_error));
  const emailCode: ((since: Date, company?: string) => Promise<string | null>) | undefined =
    inbox.inbox_email && inbox.inbox_password_enc && !inboxBroken
      ? async (since, company) => {
          const t0 = Date.now();
          // `mention`: with several applications at once, only take the code email for THIS company.
          const c = await waitForVerification(() => openMailbox(inbox), { since, match: /code|verif|security|greenhouse|lever|ashby/i, want: "code", timeoutMs: 90_000, log, mention: company });
          log(`  email code ${c ? "found" : "not found"} after ${Math.round((Date.now() - t0) / 1000)}s`);
          return c;
        }
      : undefined;
  // Verification links sites email when an account is created (Workday).
  // Short waits: an email that hasn't arrived is clicked on the next run (it looks back 3 days), instead of
  // the run sitting idle for minutes (one Workday wait used to take 185 s of a 15-minute run).
  const emailLink: ((since: Date, match: RegExp, host?: string, waitMs?: number) => Promise<string | null>) | undefined =
    inbox.inbox_email && inbox.inbox_password_enc && !inboxBroken
      ? async (since, match, host, waitMs = 45_000) => {
          const t0 = Date.now();
          const l = await waitForVerification(() => openMailbox(inbox), { since, match, want: "link", timeoutMs: waitMs, log, host });
          log(`  verification link ${l ? "found" : "not found"} after ${Math.round((Date.now() - t0) / 1000)}s`);
          return l;
        }
      : undefined;
  const save = async (row: Record<string, unknown>) => {
    if (dryRun) return; // dry runs never change the user's applications
    const { error } = await sb.from("applications").upsert({ ...row, ...(CLAIMS ? { applying_until: null } : {}), status_updated_at: new Date().toISOString() }, { onConflict: "user_id,job_id" });
    if (error) log(`application save error: ${error.message}`);
  };

  let aiOut = false;
  let aiMisses = 0;
  const attemptLimit = Number(env("APPLY_LIMIT", "0")) || Infinity; // for testing: try at most N forms
  let attempts = 0;
  const onlyCompany = env("APPLY_ONLY_COMPANY", "").toLowerCase(); // testing: one company only
  const onlyAts = env("APPLY_ONLY_ATS", "").split(",").map((x) => x.trim()).filter(Boolean); // testing: e.g. "lever,ashby"
  // Several applications at once (different sites), so a run gets 2–3x more done in the same minutes.
  const CONCURRENCY = Math.max(1, Number(env("APPLY_CONCURRENCY", "4")));
  const busySites = new Set<string>();
  const todo = [...picked];
  let stopAll = false;
  const processOne = async ({ appId, job }: (typeof picked)[number]): Promise<"next" | "stop"> => {
    if (onlyCompany && !job.company_name.toLowerCase().includes(onlyCompany)) return "next";
    if (onlyAts.length && !onlyAts.includes(job.job_postings.ats)) return "next";
    if (remaining <= 0 || attempts >= attemptLimit) return "stop";
    if (timeLeft() < 4 * 60_000) {
      log("run time budget used; leaving the rest of the queue for the next run");
      result.time_budget = 1;
      moreWorkLeft = true;
      return "stop";
    }
    const company = companyKey(job.company_name);
    if ((perCompanyToday[company] ?? 0) >= COMPANY_CAP) {
      bump("company_daily_cap");
      return "next";
    }
    const p = job.job_postings;
    let applyUrl = p.apply_url || p.url;
    const knownSite = () => (WORKDAY_ON && /myworkday(jobs|site)\.com/i.test(applyUrl) && p.verification_status === "verified") || canAutoSubmit({ ats: p.ats, verification_status: p.verification_status, apply_url: p.apply_url, url: p.url });
    let siteNote: string | null = null;
    let resolved = false;
    // An employer's own careers site, or any site without its own filler: open it and follow "Apply" — to a known
    // form (Greenhouse, Lever, Ashby, Workday, Workable…), a plain form the generic filler can do, or a sign-in wall.
    if (!knownSite() && p.verification_status === "verified" && !ACCOUNT_SITES.test(applyUrl) && !/smartrecruiters\.com/i.test(applyUrl) && env("OPEN_SITES", "true") !== "false") {
      const t = await resolveApplyTarget(browser, applyUrl);
      bump(`own_site_${t.kind}`);
      if (t.kind === "ats" || t.kind === "form") {
        log(`  ${job.company_name}: their site leads to ${t.kind === "ats" ? t.ats : "a plain application form"} (${new URL(t.url).hostname})`);
        applyUrl = t.url;
        p.apply_url = t.url;
        p.ats = t.kind === "ats" ? t.ats : "other";
        resolved = true;
        if (!dryRun) await sb.from("job_postings").update({ apply_url: t.url, ats: p.ats }).eq("id", job.posting_id);
      } else if (t.kind === "closed") {
        await save({ user_id: u.id, job_id: job.id, posting_id: job.posting_id, apply_url: applyUrl, ats: p.ats, requested_by: appId ? "user" : "agent", status: "closed", error: `Posting is closed: ${t.why}` });
        if (!dryRun) await sb.from("job_postings").update({ active: false }).eq("id", job.posting_id);
        bump("closed");
        return "next";
      } else siteNote = t.why;
    }
    const isWorkday = WORKDAY_ON && /myworkday(jobs|site)\.com/i.test(applyUrl) && p.verification_status === "verified";
    // A plain form found on the employer's own site goes to the generic filler (security screen and confirmation apply).
    const auto = isWorkday || canAutoSubmit({ ats: p.ats, verification_status: p.verification_status, apply_url: p.apply_url, url: p.url }) || resolved;
    const base = { user_id: u.id, job_id: job.id, posting_id: job.posting_id, apply_url: applyUrl, ats: p.ats, requested_by: appId ? "user" : "agent" };
    if (!auto) {
      const needsAccount = ACCOUNT_SITES.test(applyUrl);
      if (needsAccount && !dryRun) await ensurePortalLogin(sb, u.id, email, job.company_name, applyUrl);
      const why = needsAccount
        ? "This site needs an account. The email and password to use are on this card and under Portal logins — create the account, then apply."
        : /smartrecruiters\.com/i.test(applyUrl)
          ? "SmartRecruiters shows a CAPTCHA to automated browsers, so the agent can't apply here — open this one and apply yourself"
          : siteNote
            ? `The agent opened the employer's site and stopped: ${siteNote} — open it and apply yourself`
            : "The agent couldn't find a form it can fill on this site — open it and apply yourself";
      // A job the agent picked itself (not one you asked for) on a site it can't do: filed under Closed / ignored with
      // the reason, instead of filling Needs you with jobs you never chose.
      const mine = Boolean(appId);
      await save({ ...base, status: mine ? "needs_user" : "ignored", error: why });
      bump(mine ? "needs_user" : "own_site_skipped");
      return "next";
    }
    const key = siteKey(applyUrl);
    const host = hostOf(applyUrl);
    if (cooldowns.has(key) || cooldowns.has(host)) {
      bump("cooling_down");
      if (appId && !dryRun) await sb.from("applications").update({ error: `Waiting: ${host} asked us to slow down — retrying after the cooldown` }).eq("id", appId);
      return "next";
    }
    if ((hostCount[host] ?? 0) >= ATS_DAILY_CAP) {
      bump("site_daily_cap");
      return "next";
    }
    // The other lane (scheduled vs. "Run now") may be on this job right now: claim it first.
    if (CLAIMS && !dryRun && !(await claimJob(sb, base))) {
      bump("other_run_has_it");
      return "next";
    }
    if (submittedThisRun > 0 && !dryRun) {
      // Human pace between submissions instead of bursts.
      await sleep((PACE_MIN_S + Math.random() * Math.max(0, PACE_MAX_S - PACE_MIN_S)) * 1000);
    }
    // Out of AI (Gemini and backup): keep going for jobs whose questions are all remembered already —
    // those need no AI. Jobs that do need it stay queued; 3 of those in a row ends the run.
    const budget = await aiAvailable(sb);
    if (!budget.allowed && !aiOut) {
      log(`AI is out for now (${budget.reason}) — only applying where every answer is already known`);
      aiOut = true;
    }

    const jobText = `${job.title}\n${p.description ?? ""}`;
    // Every resume in the library scored 0-100 for this job (the default resume wins near-ties).
    const ranked = rankResumes(library, jobText);
    const entry = ranked[0]?.entry ?? null;
    const score = ranked[0]?.score ?? 0;
    let resumePath = await originalFor(entry);
    let focus: string | null = `original · ${score}% match`;
    const parsed = entry?.parsed ?? u.resume_parsed;
    // A resume scores 60+ → the user's own PDF goes out untouched (their design, their words). Only when EVERY
    // resume is below 60 is the best one tailored: same layout, reworded in XYZ style toward the job.
    const tailorIt = score < TAILOR_BELOW && Boolean(parsed?.experience?.length) && tailorMode !== "off";
    if (!tailorIt) bump("resume_original");
    const tailorKey = `${entry?.id ?? "main"}|${titleKey(job.title)}`;
    const reused = tailorIt ? tailoredCache.get(tailorKey) : undefined;
    if (reused) {
      // Same resume + same kind of title earlier in this run: reuse that copy instead of making another one.
      bump("resume_tailored_reused");
      resumePath = reused.path;
      focus = reused.focus;
    } else if (tailorIt && parsed) {
      const cover = jobSkillCoverage(parsed, jobText);
      if (cover.missing.length) log(`  best resume scores ${score}/100 (missing: ${cover.missing.slice(0, 6).join(", ")}) — tailoring it`);
      // Same layout: bullets and projects stay in the applicant's order; only the words (AI) and skill order change.
      let tailored = tailorResume(parsed, jobText, { keepLayout: true });
      if (tailorMode === "ai" && !aiOut) {
        try {
          tailored = await aiTailorResume(sb, tailored, { title: job.title, company: job.company_name, description: p.description ?? "" }, u.id);
          bump("resume_tailored_ai");
        } catch (e) {
          log(`  resume tailoring skipped: ${(e as Error).message.slice(0, 120)}`);
        }
      }
      // Nothing of substance changed (every rewrite failed the checks and no skill was added): the applicant's own
      // PDF reads better than a re-drawn copy that differs only in bold and order.
      const plainBullets = (x: ParsedResume) => JSON.stringify([...(x.experience ?? []), ...(x.projects ?? [])].map((e) => e.bullets.map((b) => b.replace(/\*\*/g, ""))));
      const skillSet = (x: ParsedResume) => JSON.stringify([...new Set([...(x.skills ?? []), ...(x.skill_groups ?? []).flatMap((g) => g.items)].map((k) => k.toLowerCase()))].sort());
      const changed = plainBullets(tailored) !== plainBullets(parsed) || skillSet(tailored) !== skillSet(parsed);
      if (!changed) {
        bump("resume_original");
        bump("tailoring_added_nothing");
      } else {
        bump("resume_tailored");
        tailored = boldJobKeywords(tailored, jobText);
        const tailoredFocus = `tailored · ${score}% → ${resumeMatchScore(tailored, jobText)}% match · ${resumeFocus(tailored.skills)}`;
        // Same layout as the user's own resume, one page at 10 pt or more; if it can't fit, send the original PDF.
        const looksLikeUrl = (x?: string | null) => (x && /^https?:|\.(com|io|dev|me)\b/i.test(x) ? x : null);
        const pdf = await renderClassicResume(tailored, {
          name: parsed.name || `${applicant.first_name} ${applicant.last_name}`,
          email: parsed.email || applicant.email,
          phone: parsed.phone || applicant.phone,
          location: parsed.location || [applicant.city, applicant.state].filter(Boolean).join(", "),
          linkedin: u.linkedin_url || looksLikeUrl(parsed.links?.linkedin),
          github: u.github_url || looksLikeUrl(parsed.links?.github),
          website: u.website_url || looksLikeUrl(parsed.links?.website),
          headline: parsed.headline ?? null,
        }).catch(() => null);
        if (pdf) {
          // One folder per job: parallel workers must not overwrite each other's tailored PDF (same file name).
          const jobDir = join(dir, job.id);
          mkdirSync(jobDir, { recursive: true });
          resumePath = join(jobDir, `${(applicant.first_name + "_" + applicant.last_name).replace(/[^a-z0-9_]/gi, "")}_Resume.pdf`);
          writeFileSync(resumePath, pdf);
          focus = tailoredFocus;
          tailoredCache.set(tailorKey, { path: resumePath, focus });
        } else bump("tailored_did_not_fit_sent_original");
      }
    }
    if (library.resumes.length > 1 && entry) focus = focus ? `${entry.label} · ${focus}` : entry.label;
    if (!resumePath) {
      // Storage hiccup: skip this one job (it stays queued) instead of ending the whole run.
      bump("resume_download_failed");
      return "next";
    }

    attempts++;
    // Workday needs a login: make sure one is saved (also on dry runs — the site account is real either way).
    // Any Workday URL (also user-queued jobs still under review): the login is created before the first attempt.
    if (/myworkday(jobs|site).com/i.test(applyUrl)) await ensurePortalLogin(sb, u.id, email, job.company_name, applyUrl);
    // Each job gets its OWN copy of the applicant: the parallel workers used to share one object, so one job's
    // portal login (or none) overwrote another's mid-application — "No saved login for this Workday site" on
    // sites that had one, and the wrong site's password sent to Workday (followed by password resets).
    const who: Applicant = { ...applicant, portal: await portalLogin(sb, u.id, applyUrl) };
    const { data: acct } = await sb.from("application_accounts").select("account_created").eq("user_id", u.id).eq("portal_host", portalKey(applyUrl)).maybeSingle();
    // Retrying this job? Reuse the long written answers ("Why us?", project write-ups) from the last attempt
    // instead of paying for a new AI call. Short answers are re-derived so fixes to the rules apply.
    const { data: prevApp } = await sb.from("applications").select("answers").eq("user_id", u.id).eq("job_id", job.id).maybeSingle();
    const reuse = Object.fromEntries(
      Object.entries((prevApp?.answers ?? {}) as Record<string, string>)
        .filter(([q, v]) => typeof v === "string" && v.length >= 80 && !/^https?:/.test(v) && !/^f\d+/.test(q))
        .map(([q, v]) => [memoryKey(q), v])
    );
    who.memory = { ...memory, ...reuse };
    const t0 = Date.now();
    const r = await applyToJob(browser, sb, { url: applyUrl, ats: p.ats, applicant: who, resumePath, jobTitle: job.title, company: job.company_name, userId: u.id, dryRun, jobDescription: p.description, emailCode, emailLink, accountExists: Boolean(acct?.account_created),
      // One password reset per portal per week, remembered across runs (it used to reset on every run).
      passwordReset: {
        allowed: !cooldowns.has(`pwreset:${u.id.slice(0, 8)}:${host}`),
        record: async () => {
          cooldowns.set(`pwreset:${u.id.slice(0, 8)}:${host}`, "password reset sent");
          if (!dryRun) await coolDown(sb, `pwreset:${u.id.slice(0, 8)}:${host}`, 24 * 7, "password reset sent");
        },
      },
      coverLetter: async () => {
        const who = { name: `${applicant.first_name} ${applicant.last_name}`, email: applicant.email, phone: applicant.phone, company: job.company_name };
        const body = await writeCoverLetter(sb, { ...who, title: job.title, resume: applicant.resume_text, jobDescription: p.description ?? "", userId: u.id });
        const jobDir = join(dir, `${job.id}-cover`);
        mkdirSync(jobDir, { recursive: true });
        const path = join(jobDir, `${`${applicant.first_name}_${applicant.last_name}`.replace(/[^a-z0-9_]/gi, "")}_Cover_Letter.pdf`);
        writeFileSync(path, await coverLetterPdf(who, body));
        bump("cover_letter_written");
        return path;
      },
    });
    log(`apply ${u.id.slice(0, 8)} → ${job.company_name} / ${job.title}: ${r.status} in ${Math.round((Date.now() - t0) / 1000)}s, ${r.aiCalls ?? 0} AI call(s) (${r.detail})`);
    if (dryRun && r.answers) log("  answers:", JSON.stringify(r.answers).slice(0, 1500));
    if (dryRun && r.pending?.length) log("  waiting on user:", JSON.stringify(r.pending).slice(0, 1500));
    if (r.aiCalls) result.ai_calls = (result.ai_calls ?? 0) + r.aiCalls;
    if (r.learned?.length) {
      memory = rememberAnswers(memory, r.learned.map((x) => ({ ...x, company: job.company_name })));
      memoryChanged = true;
    }
    // Private diagnosis (agent_logs is per user; the public GitHub log shows nothing): what happened, step by step.
    if (r.status !== "submitted" && !dryRun)
      await sb
        .from("agent_logs")
        .insert({ user_id: u.id, level: "warn", message: `Apply ${r.status}: ${job.company_name} / ${job.title} — ${r.detail.slice(0, 300)}`, metadata: { area: "apply-trace", host, ats: p.ats, url: applyUrl, trace: r.trace ?? [] } })
        .then(
          () => undefined,
          () => undefined
        );
    // A timeout or crash on a queued job goes back in the queue (up to 3 tries) instead of being lost.
    let status: string = r.status;
    let detail = r.detail;
    // An AI outage (Google overloaded, every model busy) is not the job's fault: back in the queue, no try used up.
    const aiTrouble = /AI request failed|AI is overloaded|overloaded right now|Backup AI|groq|openrouter|Google's AI/i.test(r.detail);
    if (aiTrouble && r.status !== "submitted") {
      status = "queued";
      detail = "Waiting: the AI was busy or out for a moment — reapplying on the next run";
      bump("ai_busy_requeued");
    } else if (r.status === "failed" && !dryRun) {
      const { data: row } = await sb.from("applications").select("id,attempts").eq("user_id", u.id).eq("job_id", job.id).maybeSingle();
      const attempts = (row?.attempts ?? 0) + 1;
      if (row) await sb.from("applications").update({ attempts }).eq("id", row.id);
      if (attempts < 3) status = "queued";
      else {
        // Three tries didn't get through: hand it to the user instead of leaving it as a silent failure.
        status = "needs_user";
        detail = `${r.detail.replace(/ — will retry next run/i, "")} (tried 3 times) — open the application to finish it.`;
      }
    }
    // Out of AI for today is not the user's problem: keep it queued for the next run.
    if (/AI quota used up/i.test(r.detail)) status = "queued";
    // CAPTCHA: the site is pushing back on automated browsers right now. Not the user's problem yet — the job
    // goes back in the queue for a later run (up to 3 tries), and after 2 CAPTCHAs on the same site in one run
    // the whole site pauses for 12 h, instead of filling (and dumping into Needs you) every job on it.
    const captcha = r.status === "needs_user" && /captcha/i.test(r.detail);
    if (captcha) {
      bump("captcha");
      captchaByHost[host] = (captchaByHost[host] ?? 0) + 1;
      cooldowns.set(key, "CAPTCHA shown");
      if (captchaByHost[host] >= 2 && !cooldowns.has(host)) {
        cooldowns.set(host, "CAPTCHA shown on several jobs");
        if (!dryRun) await coolDown(sb, host, 12, `CAPTCHA on ${captchaByHost[host]} jobs this run`);
      }
      if (resolved && !appId) {
        // An employer's own site the agent tried on its own initiative: a CAPTCHA there means skip it, not retry it
        // three times and then ask you.
        status = "ignored";
        detail = `${host} shows a CAPTCHA to automated browsers — skipped (the answers were filled in; open it to apply yourself)`;
      } else if (!dryRun) {
        const { data: row } = await sb.from("applications").select("id,attempts").eq("user_id", u.id).eq("job_id", job.id).maybeSingle();
        const tries = (row?.attempts ?? 0) + 1;
        if (row) await sb.from("applications").update({ attempts: tries }).eq("id", row.id);
        if (tries < 3) {
          status = "queued";
          detail = `Waiting: ${host} showed a CAPTCHA — the agent tries again after a pause (try ${tries} of 3)`;
        } else detail = `${host} showed a CAPTCHA on 3 tries — the answers are filled in below; open it and press Submit yourself.`;
      }
    }
    // A form that asked for an SSN, bank details or an account password: a fake posting. Never again, for anyone.
    if (r.suspicious && !dryRun) {
      bump("suspicious_blocked");
      await sb.from("job_postings").update({ verification_status: "rejected" }).eq("id", job.posting_id);
      await sb.from("jobs").update({ dismissed: true }).eq("id", job.id);
      await sb.from("agent_logs").insert({ user_id: u.id, level: "warn", message: `Blocked a suspicious application form (${job.company_name}): it ${r.suspicious}. Nothing was filled in or sent.`, metadata: { area: "security" } });
    }
    // The exact resume that went out (answers.__resume), so Applications can show and open it: your own PDF by its
    // path, or the tailored copy saved under <user>/sent/ (made for this job, so it exists nowhere else).
    let sentResume: { path: string; label: string; tailored: boolean; focus: string | null; at: string } | null = null;
    if (r.status === "submitted" && !dryRun) {
      const tailored = Boolean(focus && /\btailored ·/.test(focus));
      const label = entry?.label ?? "Main resume";
      if (tailored) {
        if (!sentCopies.has(resumePath)) {
          const key = `${u.id}/sent/${job.id}.pdf`;
          const up = await sb.storage
            .from("resumes")
            .upload(key, readFileSync(resumePath), { contentType: "application/pdf", upsert: true })
            .catch((e: Error) => ({ error: e }));
          if (!up.error) sentCopies.set(resumePath, key);
          else log(`  couldn't keep a copy of the tailored resume: ${String(up.error.message ?? up.error).slice(0, 120)}`);
        }
        const key = sentCopies.get(resumePath);
        if (key) sentResume = { path: key, label: `${label} — tailored for this job`, tailored: true, focus, at: new Date().toISOString() };
      } else {
        const own = entry?.path && originals.get(entry.path) === resumePath ? entry.path : u.resume_path;
        if (own) sentResume = { path: own, label: own === entry?.path ? label : "Main resume", tailored: false, focus, at: new Date().toISOString() };
      }
    }
    await save({
      ...base,
      status,
      error: r.status === "submitted" ? null : detail,
      // answers.__form: the whole form in order, so Needs you can show (and let you edit) every question.
      answers:
        r.form?.length && status === "needs_user"
          ? { ...(r.answers ?? {}), __form: r.form }
          : { ...(r.answers ?? {}), ...(sentResume ? { __resume: sentResume } : {}) },
      // Also after the third failed try (status becomes needs_user): the questions it was stuck on, with their choices.
      pending_questions: status === "needs_user" && r.pending?.length ? r.pending : null,
      submitted_at: r.status === "submitted" ? new Date().toISOString() : null,
      resume_focus: focus,
    });
    if ((r.usedPortalLogin || r.accountCreated) && !dryRun)
      await sb.from("application_accounts").update({ account_created: true, notes: `Used on the ${job.title} application` }).eq("user_id", u.id).eq("portal_host", portalKey(applyUrl));
    // Back off from sites that push back, instead of retrying through them.
    if (!dryRun) {
      if (captcha) await coolDown(sb, key, 12, "CAPTCHA shown");
      else if (/\b(429|403)\b|too many|rate limit|blocked|access denied/i.test(r.detail)) {
        await coolDown(sb, key, 24, r.detail.slice(0, 120));
        await coolDown(sb, host, 6, "rate limited");
      }
    }
    bump(r.status);
    if (/AI quota used up/i.test(r.detail)) {
      aiOut = true;
      result.gemini_limit = 1;
      if (++aiMisses >= 3) {
        log("stop applying: AI quota used up and the next jobs need it");
        return "stop";
      }
      return "next";
    }
    aiMisses = 0;
    if (r.status === "submitted") {
      remaining--;
      submittedThisRun++;
      hostCount[host] = (hostCount[host] ?? 0) + 1;
      perCompanyToday[company] = (perCompanyToday[company] ?? 0) + 1;
      if (!dryRun) {
        const { data: appRow } = await sb.from("applications").select("id").eq("user_id", u.id).eq("job_id", job.id).maybeSingle();
        if (appRow) {
          // How it was confirmed (thank-you screen, confirmation page, site accepted the form, Workday's My
          // Applications list); the confirmation email, when it comes, is added by the inbox scan as "received".
          const how = r.confirmation?.length ? `Confirmed by: ${r.confirmation.join(", ")}` : "Confirmed by the site";
          await sb.from("application_events").insert({ user_id: u.id, application_id: appRow.id, kind: "submitted", source: "agent", detail: [how, focus ? `Resume led with ${focus}` : null].filter(Boolean).join(" · ") });
        }
        await bumpUsage(sb, "applications_submitted", 1);
        await bumpUsage(sb, "applications_submitted", 1, u.id);
      }
    }
    return "next";
  };
  const worker = async () => {
    while (!stopAll && todo.length) {
      // Next job on a site no other worker is using right now (one form per company board at a time).
      const i = todo.findIndex((x) => !busySites.has(siteKey(x.job.job_postings.apply_url || x.job.job_postings.url)));
      if (i < 0) {
        await sleep(1500);
        continue;
      }
      const [item] = todo.splice(i, 1);
      const site = siteKey(item.job.job_postings.apply_url || item.job.job_postings.url);
      busySites.add(site);
      try {
        if ((await processOne(item)) === "stop") stopAll = true;
      } catch (e) {
        log(`  ${item.job.company_name}: ${(e as Error).message.slice(0, 160)}`);
      } finally {
        busySites.delete(site);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (memoryChanged && !dryRun) {
    const { error } = await sb.from("profiles").update({ answer_memory: memory }).eq("id", u.id);
    if (error) log(`couldn't save remembered answers: ${error.message}`);
  }
  return result;
}

// ── Main ──────────────────────────────────────────────────────────────────
async function main() {
  const sb = db();
  const limits = await freeTierSnapshot(sb);
  const plan = minutesPlan({
    usedMonth: limits.githubMinutes.used,
    usedToday: await readUsage(sb, "github_actions_minutes_day").catch(() => 0),
    limit: limits.githubMinutes.limit,
    ratio: SAFETY_RATIO,
    maxRunMin: RUN_BUDGET_MS / 60_000,
    manual: MANUAL,
    publicRepo: limits.githubMinutes.unlimited,
  });
  log(`${MANUAL ? "manual" : "scheduled"} run — GitHub minutes: ${plan.reason}`);
  if (plan.skip) {
    log("Skipping run.");
    return;
  }
  RUN_BUDGET_MS = plan.budgetMin * 60_000;

  // Runs killed by a timeout stay "running" forever; close them so the app doesn't show them as live.
  await sb
    .from("agent_runs")
    .update({ status: "failed", ended_at: new Date().toISOString(), summary: { error: "Run was cut off (timeout); the next run picks up where it stopped" } })
    .eq("status", "running")
    .lt("started_at", new Date(Date.now() - 90 * 60_000).toISOString());

  let usersQ = sb.from("profiles").select("*");
  if (env("ONLY_USER")) usersQ = usersQ.eq("id", env("ONLY_USER"));
  const [{ data: users }, { data: settings }] = await Promise.all([usersQ, sb.from("autopilot_settings").select("*")]);
  // Roles everyone asked for: kept by the discovery filter and searched on employers' Workday sites (focus first).
  const all = (users ?? []) as UserRow[];
  const focusRoles = all.flatMap((u) => u.focus_roles ?? []);
  const roles = [...new Set([...focusRoles, ...all.flatMap((u) => u.target_roles ?? [])].map((r) => r.trim()).filter(Boolean))];
  setWantedRoles(roles);
  CLAIMS = !(await sb.from("applications").select("applying_until").limit(1)).error;
  const settingsBy = new Map((settings ?? []).map((s) => [s.user_id as string, s as Settings]));
  // Target companies: find careers sites not known yet, then they are checked before every other source.
  for (const u of all) {
    const s = settingsBy.get(u.id);
    if (s?.emergency_stop) continue;
    TARGETS.set(u.id, await refreshTargets(sb, u, s).catch(() => targetsOf(u, s)));
  }
  const allTargets = [...TARGETS.values()].flat();
  log(`${RUN_MODE === "user" ? "your own run (Run now / chat)" : "scheduled run"} — ${CLAIMS ? "runs claim each job, so they never overlap" : "run migration 010 to let both kinds of run share the queue"}`);
  const fresh = env("DISCOVER", "true") === "false" ? [] : await discover(sb, roles, allTargets);

  let browser: import("playwright").Browser | null = null;
  for (const u of (users ?? []) as UserRow[]) {
    const s = settingsBy.get(u.id);
    const skip = !s
      ? "no autopilot settings row"
      : s.paused
        ? "paused by you"
        : s.emergency_stop
          ? "emergency stop is on"
          : !u.resume_parsed || !Object.keys(u.resume_parsed).length
            ? "resume not uploaded or not read yet"
            : null;
    if (skip) {
      log(`user ${u.id.slice(0, 8)} skipped: ${skip}`);
      await sb.from("agent_logs").insert({ user_id: u.id, level: "warn", message: `Agent skipped your account: ${skip}`, metadata: { area: "agent" } });
      // Paused (or no resume yet) only stops applying: replies from employers still update your applications.
      if (s && !s.emergency_stop && env("INBOX", "true") !== "false")
        await scanInbox(sb, u as never, (m) => log(m)).catch((e) => log(`inbox ${u.id.slice(0, 8)} failed: ${(e as Error).message.slice(0, 160)}`));
      continue;
    }
    if (!s) continue;

    const { data: lastRun } = await sb.from("agent_runs").select("started_at").eq("user_id", u.id).eq("status", "completed").order("started_at", { ascending: false }).limit(1).maybeSingle();
    const { data: run } = await sb.from("agent_runs").insert({ user_id: u.id, status: "running", mock_mode: false }).select("id").single();
    const summary: Record<string, unknown> = {};
    try {
      // Inbox first (a minute or two): interview / screening / rejection emails update your applications on every
      // run, even when applying below runs out of time, is cut off by the job timeout, or fails.
      if (env("INBOX", "true") !== "false")
        summary.inbox = await scanInbox(sb, u as never, (m) => log(m)).catch((e) => {
          log(`inbox ${u.id.slice(0, 8)} failed: ${(e as Error).message.slice(0, 160)}`);
          return { error: 1 };
        });
      summary.matched = await matchUser(sb, u, fresh, lastRun?.started_at ?? null);
      if (env("APPLY", "true") !== "false" && s.auto_submit_enabled) {
        if (!browser) {
          const { chromium } = await import("playwright");
          browser = await chromium.launch({ headless: true });
        }
        summary.applications = await applyForUser(sb, u, s, browser);
      }
      if (env("APPLY_DRY_RUN") !== "true") summary.email = await sendRunDigest(sb, u as never, { manual: MANUAL, since: new Date(startedAt), log }).catch(() => "skipped");
      await sb.from("agent_runs").update({ status: "completed", ended_at: new Date().toISOString(), summary }).eq("id", run?.id);
      await sb.from("agent_logs").insert({ user_id: u.id, run_id: run?.id, level: "info", message: "Agent run completed", metadata: { area: "agent", ...summary } });
      log(`user ${u.id.slice(0, 8)}:`, JSON.stringify(summary));
    } catch (e) {
      const msg = (e as Error).message;
      await sb.from("agent_runs").update({ status: "failed", ended_at: new Date().toISOString(), summary: { ...summary, error: msg } }).eq("id", run?.id);
      await sb.from("agent_logs").insert({ user_id: u.id, run_id: run?.id, level: "error", message: `Agent run failed: ${msg}`, metadata: { area: "agent" } });
      log(`user ${u.id.slice(0, 8)} failed:`, msg);
    }
  }
  if (browser) await browser.close();

  // Count this run's GitHub Actions minutes (+2 for setup steps) toward the free monthly budget.
  if (process.env.GITHUB_ACTIONS === "true") {
    const minutes = Math.ceil((Date.now() - startedAt) / 60000) + 2;
    await bumpUsage(sb, "github_actions_minutes", minutes);
    await bumpUsage(sb, "github_actions_minutes_day", minutes).catch(() => {});
  }
  log(`done in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  await continueIfWorkLeft(sb);
}

main().catch((e) => {
  console.error("[9to5] agent failed:", e);
  process.exit(1);
});

/**
 * GitHub's free scheduler starts only ~3 of the 8 daily runs (often hours late). When a run used its
 * time with jobs still waiting, and today's minutes share has room, it starts the next run itself
 * (workflow_dispatch with the run's own GITHUB_TOKEN is allowed to trigger a new run).
 */
async function continueIfWorkLeft(sb: SupabaseClient) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!moreWorkLeft || !token || !repo || env("APPLY_DRY_RUN") === "true" || env("CHAIN", "true") === "false") return;
  const limits = await freeTierSnapshot(sb);
  const plan = minutesPlan({
    usedMonth: limits.githubMinutes.used,
    usedToday: await readUsage(sb, "github_actions_minutes_day").catch(() => 0),
    limit: limits.githubMinutes.limit,
    ratio: SAFETY_RATIO,
    maxRunMin: 40,
    manual: false,
    publicRepo: limits.githubMinutes.unlimited,
  });
  if (plan.skip || plan.budgetMin < 12) {
    log(`work left, but today's minutes share is used — the next run picks it up (${plan.reason})`);
    return;
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/daily-agent.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    body: JSON.stringify({ ref: "main", inputs: { discover: false, apply: true, apply_dry_run: false, only_user: env("ONLY_USER") } }),
  });
  log(res.ok ? `work left: started a follow-up run (${plan.budgetMin} min of today's share left)` : `couldn't start a follow-up run: ${res.status}`);
}
