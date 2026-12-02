import type { SupabaseClient } from "@supabase/supabase-js";
import { companyKey } from "./priority";

/**
 * Target companies: employers the user wants to work for. Each one's careers site is found automatically
 * (company-detect.ts), checked for new postings before any other source, and its matching jobs go to the
 * front of the apply queue (by tier).
 *
 * Stored in profiles.target_companies (migration 012). Without that column they are kept in
 * autopilot_settings.tuning.target_companies (migration 010), so the feature works before 012 runs.
 */
export type CompanyTier = "dream" | "target" | "backup";
/** Where the company's jobs are listed. "site" = its own careers page (no public job list the agent can read). */
export type CareersKind = "greenhouse" | "lever" | "ashby" | "workday" | "smartrecruiters" | "workable" | "site";

export interface TargetCompany {
  /** companyKey(name): stable id, also how postings are matched to it. */
  key: string;
  name: string;
  /** What the user typed or pasted (company site, careers page or job link). */
  link?: string | null;
  /** The careers page found (or given). */
  careers_url?: string | null;
  kind?: CareersKind | null;
  /** greenhouse / lever / ashby / smartrecruiters / workable: the board slug. workday: "host/site" (e.g. "chevron.wd5/jobs"). */
  board?: string | null;
  tier: CompanyTier;
  /** Extra job titles to look for at this company (on top of your target roles). */
  roles: string[];
  /** Other names the company posts under ("Alphabet" for Google, "Phillips 66 Company"). */
  aliases?: string[];
  /** Short note on how the careers site was found, or why it wasn't. */
  detected?: string | null;
  checked_at?: string | null;
  added_at: string;
}

export const TIERS: { value: CompanyTier; label: string; hint: string }[] = [
  { value: "dream", label: "Dream", hint: "Checked first; their matching jobs go before everything except your own requests" },
  { value: "target", label: "Target", hint: "Checked first; their matching jobs go before other companies" },
  { value: "backup", label: "Also good", hint: "Checked first; a small nudge in the queue" },
];

export const KIND_LABEL: Record<CareersKind, string> = {
  greenhouse: "Greenhouse",
  lever: "Lever",
  ashby: "Ashby",
  workday: "Workday",
  smartrecruiters: "SmartRecruiters",
  workable: "Workable",
  site: "Own careers site",
};

/** Queue priority added to a target company's jobs (focus roles get 100, your own requests 60, a posting from today 55). */
export const TIER_BONUS: Record<CompanyTier, number> = { dream: 70, target: 45, backup: 20 };
/** Fit added to a target company's jobs when matching. */
export const TIER_FIT: Record<CompanyTier, number> = { dream: 15, target: 10, backup: 5 };

export const MAX_TARGET_COMPANIES = 60;

const KINDS = new Set<CareersKind>(["greenhouse", "lever", "ashby", "workday", "smartrecruiters", "workable", "site"]);
const str = (v: unknown, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** Whatever was stored → a clean list (bad entries dropped, duplicates merged, at most MAX_TARGET_COMPANIES). */
export function readTargetCompanies(raw: unknown): TargetCompany[] {
  const list = Array.isArray(raw) ? raw : [];
  const out = new Map<string, TargetCompany>();
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const name = str(o.name, 120);
    if (!name) continue;
    const key = companyKey(name);
    if (!key || out.has(key)) continue;
    const kind = KINDS.has(o.kind as CareersKind) ? (o.kind as CareersKind) : null;
    const strList = (v: unknown) => (Array.isArray(v) ? v.map((x) => str(x, 80)).filter((x): x is string => Boolean(x)).slice(0, 15) : []);
    out.set(key, {
      key,
      name,
      link: str(o.link, 500),
      careers_url: str(o.careers_url, 500),
      kind,
      board: str(o.board, 200),
      tier: o.tier === "dream" || o.tier === "backup" ? o.tier : "target",
      roles: strList(o.roles),
      aliases: strList(o.aliases),
      detected: str(o.detected, 300),
      checked_at: str(o.checked_at, 40),
      added_at: str(o.added_at, 40) ?? new Date(0).toISOString(),
    });
    if (out.size >= MAX_TARGET_COMPANIES) break;
  }
  return [...out.values()];
}

/** All the keys a company's postings may carry (its name and aliases). */
export const companyKeys = (c: Pick<TargetCompany, "name" | "aliases">) => [...new Set([c.name, ...(c.aliases ?? [])].map(companyKey).filter(Boolean))];

/**
 * The target company a posting belongs to, or null. Same name (ignoring Inc / LLC / punctuation), or the posting's
 * name starts with the company's ("Halliburton Energy Services" → Halliburton), or it came from the company's own board.
 */
export function targetFor<T extends Pick<TargetCompany, "name" | "aliases" | "kind" | "board">>(
  companies: T[] | null | undefined,
  posting: { company_name?: string | null; ats_board?: string | null }
): T | null {
  if (!companies?.length) return null;
  const k = companyKey(posting.company_name);
  const board = (posting.ats_board ?? "").toLowerCase();
  for (const c of companies) {
    if (board && c.board && c.board.toLowerCase() === board) return c;
    if (!k) continue;
    for (const ck of companyKeys(c)) if (k === ck || (ck.length >= 4 && k.startsWith(`${ck} `))) return c;
  }
  return null;
}

/** Read a user's target companies (profile column first, the settings fallback second). */
export async function loadTargetCompanies(sb: SupabaseClient, userId: string): Promise<{ companies: TargetCompany[]; stored: "profile" | "settings" | "none" }> {
  const [p, s] = await Promise.all([
    sb.from("profiles").select("target_companies").eq("id", userId).maybeSingle(),
    sb.from("autopilot_settings").select("tuning").eq("user_id", userId).maybeSingle(),
  ]);
  const fallback = s.error ? [] : readTargetCompanies((s.data?.tuning as Record<string, unknown> | null)?.target_companies);
  if (!p.error) {
    const own = readTargetCompanies(p.data?.target_companies);
    // Saved before migration 012 ran: still in the settings until the next save moves them.
    return { companies: own.length ? own : fallback, stored: "profile" };
  }
  return { companies: fallback, stored: s.error ? "none" : "settings" };
}

/** Save the whole list (same place it was read from). Returns an error message or null. */
export async function saveTargetCompanies(sb: SupabaseClient, userId: string, companies: TargetCompany[]): Promise<string | null> {
  const clean = readTargetCompanies(companies);
  const p = await sb.from("profiles").update({ target_companies: clean, updated_at: new Date().toISOString() }).eq("id", userId);
  if (!p.error) {
    // Moved out of the pre-012 fallback, so a deleted company doesn't come back from there.
    const { data: s } = await sb.from("autopilot_settings").select("tuning").eq("user_id", userId).maybeSingle();
    const t = s?.tuning as Record<string, unknown> | null;
    if (t && "target_companies" in t) {
      const rest = { ...t };
      delete rest.target_companies;
      await sb.from("autopilot_settings").update({ tuning: rest }).eq("user_id", userId);
    }
    return null;
  }
  const missing = p.error.code === "42703" || p.error.code === "PGRST204" || /target_companies/.test(p.error.message);
  if (!missing) return p.error.message;
  // No migration 012: keep them inside the settings' tuning JSON (migration 010), next to the other settings.
  const { data: s, error: readErr } = await sb.from("autopilot_settings").select("tuning").eq("user_id", userId).maybeSingle();
  if (readErr) return "Run supabase/migrations/012_target_companies.sql in Supabase to save target companies";
  const tuning = { ...((s?.tuning as Record<string, unknown> | null) ?? {}), target_companies: clean };
  const up = s
    ? await sb.from("autopilot_settings").update({ tuning }).eq("user_id", userId)
    : await sb.from("autopilot_settings").insert({ user_id: userId, tuning });
  if (up.error) return `Couldn’t save target companies: ${up.error.message}`;
  // A changed profile makes the agent re-match the jobs it already has (so a new company's postings count at once).
  await sb.from("profiles").update({ updated_at: new Date().toISOString() }).eq("id", userId);
  return null;
}

/** For the agent: a profiles row + its settings row → the target companies (either storage). */
export function targetsOf(u: { target_companies?: unknown }, s?: { tuning?: unknown } | null): TargetCompany[] {
  const own = readTargetCompanies(u.target_companies);
  return own.length ? own : readTargetCompanies((s?.tuning as Record<string, unknown> | null)?.target_companies);
}
