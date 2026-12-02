import { companyKey } from "../priority";
import type { CareersKind } from "../target-companies";
import { WORKDAY_BOARDS } from "./workday";

/**
 * Finds a company's careers site from whatever the user gives: a name ("Halliburton"), the company's website,
 * its careers page, or a link to one of its jobs. Plain HTTP requests to public pages and job-board APIs; no
 * login, no AI unless the caller passes `ask` (a last-resort guess that is then checked like any link).
 *
 * The result says where the jobs are listed (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable,
 * or the company's own site), the board id the agent reads postings from, the company's name, and — for a
 * job link — that job's title.
 */
export interface Detected {
  name: string;
  link: string | null;
  careers_url: string | null;
  kind: CareersKind;
  board: string | null;
  /** The job's title when the link was one job's page. */
  job_title: string | null;
  /** How it was found (shown to the user). */
  note: string;
}

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const titleCase = (s: string) =>
  s
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** "Halliburton Energy Services, Inc." → ["halliburtonenergyservices", "halliburton-energy-services", "halliburton"]. */
export function slugCandidates(name: string): string[] {
  const words = companyKey(name).split(" ").filter(Boolean);
  if (!words.length) return [];
  return [...new Set([words.join(""), words.join("-"), words[0].length >= 3 ? words[0] : ""].filter(Boolean))];
}

/** Do two company names refer to the same company? (one contains the other once spaces are gone) */
export function sameCompany(a: string, b: string): boolean {
  const x = companyKey(a).replace(/ /g, "");
  const y = companyKey(b).replace(/ /g, "");
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x)));
}

export interface ParsedLink {
  kind: Exclude<CareersKind, "site">;
  board: string;
  careers_url: string;
  /** The link points at one job (its id on that board). */
  job_id: string | null;
}

/** A link on a known job board → which board and company. Null for any other site. */
export function parseCareersLink(raw: string): ParsedLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase();
  const seg = u.pathname.split("/").filter(Boolean);
  const bad = (s: string | undefined) => !s || /^(embed|static|assets|v1|api|jobs?|search)$/i.test(s);
  if (/(^|\.)greenhouse\.io$/.test(h)) {
    const board = seg[0] === "embed" ? u.searchParams.get("for") : seg[0];
    if (!board || bad(board)) return null;
    const job = seg[0] === "embed" ? u.searchParams.get("token") : seg[1] === "jobs" && /^\d+$/.test(seg[2] ?? "") ? seg[2] : null;
    return { kind: "greenhouse", board, careers_url: `https://job-boards.greenhouse.io/${board}`, job_id: job };
  }
  if (/(^|\.)lever\.co$/.test(h) && !/^api\./.test(h)) {
    if (bad(seg[0])) return null;
    return { kind: "lever", board: seg[0], careers_url: `https://jobs.lever.co/${seg[0]}`, job_id: seg[1] && /^[0-9a-f-]{20,}$/i.test(seg[1]) ? seg[1] : null };
  }
  if (/(^|\.)ashbyhq\.com$/.test(h) && !/^api\./.test(h)) {
    if (bad(seg[0])) return null;
    const board = decodeURIComponent(seg[0]);
    return { kind: "ashby", board, careers_url: `https://jobs.ashbyhq.com/${seg[0]}`, job_id: seg[1] && /^[0-9a-f-]{20,}$/i.test(seg[1]) ? seg[1] : null };
  }
  if (/\.myworkdayjobs\.com$/.test(h)) {
    const host = h.replace(/\.myworkdayjobs\.com$/, "");
    const rest = seg[0] && /^[a-z]{2}-[a-z]{2}$/i.test(seg[0]) ? seg.slice(1) : seg;
    const site = rest[0];
    if (!site || site === "wday" || !/\.wd\d+$/.test(host)) return null;
    return { kind: "workday", board: `${host}/${site}`, careers_url: `https://${host}.myworkdayjobs.com/${site}`, job_id: rest[1] === "job" ? (rest[rest.length - 1] ?? null) : null };
  }
  if (/^(wd\d+)\.myworkdaysite\.com$/.test(h) && seg[0] === "recruiting" && seg[1] && seg[2]) {
    // wd5.myworkdaysite.com/recruiting/<tenant>/<site> is the same board as <tenant>.wd5.myworkdayjobs.com/<site>.
    const host = `${seg[1].toLowerCase()}.${h.split(".")[0]}`;
    return { kind: "workday", board: `${host}/${seg[2]}`, careers_url: `https://${host}.myworkdayjobs.com/${seg[2]}`, job_id: seg[3] === "job" ? (seg[seg.length - 1] ?? null) : null };
  }
  if (/^(jobs|careers)\.smartrecruiters\.com$/.test(h)) {
    if (bad(seg[0])) return null;
    return { kind: "smartrecruiters", board: seg[0], careers_url: `https://careers.smartrecruiters.com/${seg[0]}`, job_id: seg[1] && /^\d+/.test(seg[1]) ? seg[1] : null };
  }
  if (h === "apply.workable.com") {
    if (bad(seg[0])) return null;
    return { kind: "workable", board: seg[0], careers_url: `https://apply.workable.com/${seg[0]}/`, job_id: seg[1] === "j" ? (seg[2] ?? null) : null };
  }
  return null;
}

const BOARD_LINK =
  /https?:\/\/(?:[a-z0-9-]+\.)*(?:greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com|myworkdaysite\.com|smartrecruiters\.com|apply\.workable\.com)[^"'\s<>)\\]*/gi;

/** Job-board links in a page (decoded), best first: links to a whole board before links to one job. */
export function boardLinksIn(html: string): ParsedLink[] {
  const decoded = html.replace(/\\u002F/gi, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const out = new Map<string, ParsedLink>();
  for (const m of decoded.matchAll(BOARD_LINK)) {
    const p = parseCareersLink(m[0].replace(/[.,;]+$/, ""));
    if (p && !out.has(`${p.kind}:${p.board.toLowerCase()}`)) out.set(`${p.kind}:${p.board.toLowerCase()}`, p);
  }
  return [...out.values()];
}

/** Links on the same site that look like the careers page ("Careers", "Jobs", "Join us"). */
export function careersLinksIn(html: string, base: string): string[] {
  let origin: URL;
  try {
    origin = new URL(base);
  } catch {
    return [];
  }
  const root = origin.hostname.replace(/^www\./, "").split(".").slice(-2).join(".");
  const out: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!/\b(careers?|jobs?|join (us|our team)|work (with|for) us|opportunities|open (positions|roles))\b/i.test(`${href} ${text}`)) continue;
    if (/\.(pdf|jpg|png)$|linkedin\.com|indeed\.com|glassdoor\.com|facebook\.com|twitter\.com|x\.com\//i.test(href)) continue;
    try {
      const u = new URL(href, origin);
      if (!/^https?:$/.test(u.protocol)) continue;
      // Same company: same site or one of its subdomains (careers.example.com), or a known job board.
      if (!u.hostname.endsWith(root) && !parseCareersLink(u.href)) continue;
      if (!out.includes(u.href)) out.push(u.href);
    } catch {
      /* bad href */
    }
  }
  // The careers page itself first (/careers, careers.example.com), then deeper pages about careers.
  const rank = (href: string) => {
    const u = new URL(href);
    const path = u.pathname.replace(/\/(index\.html?)?$/, "");
    return (parseCareersLink(href) ? 4 : 0) + (/^(careers?|jobs?)\./.test(u.hostname) ? 3 : 0) + (/\/(careers?|jobs?)$/i.test(path) ? 3 : /careers?|jobs?/i.test(path) ? 1 : 0) - path.split("/").length * 0.1 - (u.search ? 0.5 : 0);
  };
  return out.sort((a, b) => rank(b) - rank(a)).slice(0, 5);
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&ndash;|&#8211;/g, "–")
    .replace(/\s+/g, " ")
    .trim();
const meta = (html: string, prop: string) =>
  html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, "i"))?.[1] ??
  html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, "i"))?.[1] ??
  null;

/** A JobPosting in the page's structured data (most careers sites have one on each job page). */
export function jobPostingIn(html: string): { title: string; company: string | null } | null {
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1].trim()) as unknown;
      const items = (Array.isArray(data) ? data : [data, ...(((data as { "@graph"?: unknown[] })?.["@graph"] as unknown[]) ?? [])]) as Record<string, unknown>[];
      for (const it of items) {
        if (!it || it["@type"] !== "JobPosting" || typeof it.title !== "string") continue;
        const org = it.hiringOrganization as { name?: unknown } | string | undefined;
        const company = typeof org === "string" ? org : typeof org?.name === "string" ? org.name : null;
        return { title: decode(it.title), company: company ? decode(company) : null };
      }
    } catch {
      /* not JSON */
    }
  }
  return null;
}

/** The company's name as the page gives it (og:site_name, else the start or end of the <title>). */
export function siteNameIn(html: string): string | null {
  const site = meta(html, "og:site_name");
  if (site) return decode(site).slice(0, 80);
  const title = html.match(/<title[^>]*>([^<]{2,200})<\/title>/i)?.[1];
  if (!title) return null;
  const parts = decode(title)
    .split(/\s[|–—·-]\s|\s*\|\s*/)
    .map((s) => s.trim())
    .filter((s) => s && !/^(home|homepage|careers?|jobs?|job search|welcome|official site|search jobs)$/i.test(s));
  const name = parts.find((s) => s.split(" ").length <= 4) ?? parts[0];
  return name ? name.replace(/\b(careers?|jobs)\b.*$/i, "").trim().slice(0, 80) || null : null;
}

async function getText(url: string, timeoutMs: number): Promise<{ html: string; url: string } | null> {
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/json" } });
    if (!res.ok) return null;
    return { html: (await res.text()).slice(0, 900_000), url: res.url || url };
  } catch {
    return null;
  }
}

async function getJson<T>(url: string, timeoutMs: number): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": BROWSER_UA, Accept: "application/json" } });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Is there a public job board with this id? Returns the company name it reports (when it does) and how many jobs. */
export async function probeBoard(kind: Exclude<CareersKind, "site" | "workable" | "workday">, board: string, timeoutMs = 8000): Promise<{ name: string | null; jobs: number } | null> {
  const b = encodeURIComponent(board);
  if (kind === "greenhouse") {
    const info = await getJson<{ name?: string }>(`https://boards-api.greenhouse.io/v1/boards/${b}`, timeoutMs);
    if (!info?.name) return null;
    const jobs = await getJson<{ meta?: { total?: number }; jobs?: unknown[] }>(`https://boards-api.greenhouse.io/v1/boards/${b}/jobs`, timeoutMs);
    return { name: info.name, jobs: jobs?.meta?.total ?? jobs?.jobs?.length ?? 0 };
  }
  if (kind === "lever") {
    const jobs = await getJson<unknown[]>(`https://api.lever.co/v0/postings/${b}?mode=json`, timeoutMs);
    return Array.isArray(jobs) ? { name: null, jobs: jobs.length } : null;
  }
  if (kind === "ashby") {
    const data = await getJson<{ jobs?: unknown[] }>(`https://api.ashbyhq.com/posting-api/job-board/${b}`, timeoutMs);
    return data?.jobs ? { name: null, jobs: data.jobs.length } : null;
  }
  const data = await getJson<{ totalFound?: number; content?: { company?: { name?: string } }[] }>(`https://api.smartrecruiters.com/v1/companies/${b}/postings?limit=1`, timeoutMs);
  // SmartRecruiters answers every id; an empty list means no such company (or no jobs: not worth tracking there).
  if (!data?.totalFound) return null;
  return { name: data.content?.[0]?.company?.name ?? null, jobs: data.totalFound };
}

/** The title of one job on a board, from the board's public API. */
async function boardJobTitle(p: ParsedLink, timeoutMs: number): Promise<string | null> {
  if (!p.job_id) return null;
  const b = encodeURIComponent(p.board);
  const id = encodeURIComponent(p.job_id);
  if (p.kind === "greenhouse") return (await getJson<{ title?: string }>(`https://boards-api.greenhouse.io/v1/boards/${b}/jobs/${id}`, timeoutMs))?.title ?? null;
  if (p.kind === "lever") return (await getJson<{ text?: string }>(`https://api.lever.co/v0/postings/${b}/${id}?mode=json`, timeoutMs))?.text ?? null;
  if (p.kind === "smartrecruiters") return (await getJson<{ name?: string }>(`https://api.smartrecruiters.com/v1/companies/${b}/postings/${id}`, timeoutMs))?.name ?? null;
  return null;
}

/** The company's name for a board: what the board says, else the curated Workday list, else the board id tidied up. */
async function boardName(p: ParsedLink, timeoutMs: number): Promise<string> {
  if (p.kind === "greenhouse" || p.kind === "smartrecruiters") {
    const got = await probeBoard(p.kind, p.board, timeoutMs);
    if (got?.name) return got.name;
  }
  if (p.kind === "workday") {
    const [host, site] = p.board.split("/");
    const known = WORKDAY_BOARDS.find((b) => b.host === host && b.site === site) ?? WORKDAY_BOARDS.find((b) => b.host === host);
    if (known) return known.company;
    return titleCase(host.split(".")[0]);
  }
  return titleCase(decodeURIComponent(p.board).replace(/([a-z])([A-Z])/g, "$1 $2"));
}

const domainName = (url: string) => {
  try {
    const parts = new URL(url).hostname.replace(/^(www|careers|jobs)\./, "").split(".");
    return titleCase(parts.length > 1 ? parts[parts.length - 2] : parts[0]);
  } catch {
    return "";
  }
};

/** Looks like a link (has a dot, no spaces) rather than a company name? */
export const looksLikeLink = (s: string) => /^https?:\/\//i.test(s.trim()) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s.trim());

export async function detectCompany(
  input: string,
  opts: { name?: string | null; timeoutMs?: number; ask?: (name: string) => Promise<string | null>; noProbe?: boolean } = {}
): Promise<Detected> {
  const t = opts.timeoutMs ?? 8000;
  const raw = input.trim();
  const given = opts.name?.trim() || null;

  if (looksLikeLink(raw)) {
    const link = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    // 1. A job-board link: the board is the company's careers site.
    const p = parseCareersLink(link);
    if (p) {
      const [name, jobTitle] = await Promise.all([given ? Promise.resolve(given) : boardName(p, t), boardJobTitle(p, t)]);
      let title = jobTitle;
      if (!title && p.job_id) {
        const page = await getText(link, t);
        title = page ? (jobPostingIn(page.html)?.title ?? (meta(page.html, "og:title") ? decode(meta(page.html, "og:title")!) : null)) : null;
      }
      return { name, link, careers_url: p.careers_url, kind: p.kind, board: p.board, job_title: title?.slice(0, 120) ?? null, note: `Jobs listed on ${label(p.kind)}${title ? ` · from the job “${title.slice(0, 60)}”` : ""}` };
    }
    // 2. The company's own page: look for a job board linked from it, then from its careers page.
    const page = await getText(link, t);
    if (!page) return { name: given ?? domainName(link), link, careers_url: link, kind: "site", board: null, job_title: null, note: "Couldn’t open that link — the agent will try again on its next run" };
    const job = jobPostingIn(page.html);
    const name = given ?? job?.company ?? siteNameIn(page.html) ?? domainName(page.url);
    const viaRedirect = parseCareersLink(page.url);
    const found = viaRedirect ?? boardLinksIn(page.html)[0];
    if (found) return { name, link, careers_url: found.careers_url, kind: found.kind, board: found.board, job_title: job?.title ?? null, note: `Found their ${label(found.kind)} board on ${hostOf(page.url)}` };
    let careersPage: string | null = /careers?|jobs?/i.test(page.url) ? page.url : null;
    for (const c of careersLinksIn(page.html, page.url).slice(0, 3)) {
      const direct = parseCareersLink(c);
      if (direct) return { name, link, careers_url: direct.careers_url, kind: direct.kind, board: direct.board, job_title: job?.title ?? null, note: `Found their ${label(direct.kind)} board from the Careers link` };
      const sub = await getText(c, t);
      if (!sub) continue;
      const b = parseCareersLink(sub.url) ?? boardLinksIn(sub.html)[0];
      if (b) return { name, link, careers_url: b.careers_url, kind: b.kind, board: b.board, job_title: job?.title ?? null, note: `Found their ${label(b.kind)} board on their careers page` };
      careersPage = sub.url;
      break;
    }
    // Careers pages built with scripts hide the board link: try the public boards under the company's name.
    const board = opts.noProbe ? null : await boardForName(name, t);
    if (board) return { name, link, careers_url: board.careers_url, kind: board.kind, board: board.board, job_title: job?.title ?? null, note: board.note };
    if (careersPage) return { name, link, careers_url: careersPage, kind: "site", board: null, job_title: job?.title ?? null, note: "Careers page found (their own site) — the agent matches their jobs found on other sites" };
    return { name, link, careers_url: null, kind: "site", board: null, job_title: job?.title ?? null, note: "No careers page found on that site yet — paste their careers link to check it directly" };
  }

  // A name: the curated Workday employers, then public boards under the likely ids, then their website.
  const name = given ?? raw;
  const wd = WORKDAY_BOARDS.find((b) => sameCompany(b.company, name));
  if (wd) return { name, link: null, careers_url: `https://${wd.host}.myworkdayjobs.com/${wd.site}`, kind: "workday", board: `${wd.host}/${wd.site}`, job_title: null, note: "Found their Workday careers site" };
  const board = await boardForName(name, t);
  if (board) return { name, link: null, careers_url: board.careers_url, kind: board.kind, board: board.board, job_title: null, note: board.note };
  const compact = slugCandidates(name)[0];
  if (compact) {
    for (const site of [`https://www.${compact}.com`, `https://careers.${compact}.com`]) {
      const page = await getText(site, t);
      if (!page) continue;
      // A parked or resold domain redirects elsewhere: only the company's own site counts.
      const seen = siteNameIn(page.html);
      if (!hostOf(page.url).replace(/[^a-z0-9.]/g, "").includes(compact) && !(seen && sameCompany(seen, name))) continue;
      const found = await detectCompany(page.url, { name, timeoutMs: t, noProbe: true });
      return { ...found, link: null, note: `${found.note} (from ${hostOf(page.url)})` };
    }
  }
  if (opts.ask) {
    const guess = await opts.ask(name).catch(() => null);
    if (guess && looksLikeLink(guess)) {
      const found = await detectCompany(guess, { name, timeoutMs: t });
      if (found.careers_url) return { ...found, link: null };
    }
  }
  return { name, link: null, careers_url: null, kind: "site", board: null, job_title: null, note: "Careers site not found — the agent matches their jobs found on other sites. Paste their careers link to check it directly." };
}

/** A public job board (Greenhouse, Lever, Ashby, SmartRecruiters) under the ids a company's name suggests. */
async function boardForName(name: string, t: number): Promise<{ kind: CareersKind; board: string; careers_url: string; note: string } | null> {
  const slugs = slugCandidates(name);
  const tries = slugs.flatMap((s) => (["greenhouse", "lever", "ashby", "smartrecruiters"] as const).map((k) => ({ k, s: k === "smartrecruiters" ? s.replace(/-/g, "") : s })));
  const answers = await Promise.all(tries.map(async ({ k, s }) => ({ k, s, r: await probeBoard(k, s, t) })));
  // A board that names itself must name this company; one that doesn't (Lever, Ashby) must hold the full name as its id.
  const fullId = slugs.slice(0, 2);
  // Several boards may carry the name ("ramp" on Greenhouse with 1 job, on Ashby with 100): the busiest one wins.
  const hit = answers
    .filter(({ k, s, r }) => r && r.jobs > 0 && (r.name ? sameCompany(r.name, name) : fullId.includes(s) && k !== "smartrecruiters"))
    .sort((a, b) => (b.r?.jobs ?? 0) - (a.r?.jobs ?? 0))[0];
  if (!hit) return null;
  const p = parseCareersLink(
    hit.k === "greenhouse" ? `https://job-boards.greenhouse.io/${hit.s}` : hit.k === "lever" ? `https://jobs.lever.co/${hit.s}` : hit.k === "ashby" ? `https://jobs.ashbyhq.com/${hit.s}` : `https://careers.smartrecruiters.com/${hit.s}`
  )!;
  return { kind: p.kind, board: p.board, careers_url: p.careers_url, note: `Found their ${label(p.kind)} board (${hit.r?.jobs} open jobs)` };
}

const LABELS: Record<CareersKind, string> = { greenhouse: "Greenhouse", lever: "Lever", ashby: "Ashby", workday: "Workday", smartrecruiters: "SmartRecruiters", workable: "Workable", site: "careers" };
const label = (k: CareersKind) => LABELS[k];
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};
