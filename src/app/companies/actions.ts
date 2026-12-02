"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser, serviceClient } from "@/lib/v2/session";
import { companyKey } from "@/lib/v2/priority";
import { detectCompany, looksLikeLink, type Detected } from "@/lib/v2/discovery/company-detect";
import { KIND_LABEL, loadTargetCompanies, MAX_TARGET_COMPANIES, saveTargetCompanies, type CompanyTier, type TargetCompany } from "@/lib/v2/target-companies";

const back = (msg: string, key?: string): never => redirect(`/companies?msg=${encodeURIComponent(msg)}${key ? `#c-${encodeURIComponent(key)}` : ""}`);
const tierOf = (v: FormDataEntryValue | null): CompanyTier => (v === "dream" || v === "backup" ? v : "target");
const words = (v: FormDataEntryValue | null) =>
  String(v ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 15);

/** Last resort for a name nothing else found: ask the AI for the careers page, then check that link like any other. */
async function askAi(name: string): Promise<string | null> {
  try {
    const { geminiJson } = await import("@/lib/v2/gemini");
    const out = await geminiJson<{ url?: string | null }>(
      serviceClient(),
      `What is the official careers / jobs page URL of the company "${name}" (its US job listings)? Reply as JSON {"url": "https://..."}. If you are not sure the company exists or don't know its careers page, reply {"url": null}. Never invent a URL.`,
      [],
      undefined,
      { prefer: "fallback", maxTokens: 120 }
    );
    return typeof out?.url === "string" && /^https?:\/\//.test(out.url) ? out.url : null;
  } catch {
    return null;
  }
}

const fromDetected = (d: Detected, prev: Partial<TargetCompany>, tier: CompanyTier, roles: string[]): TargetCompany => ({
  key: companyKey(d.name),
  name: d.name,
  link: d.link ?? prev.link ?? null,
  careers_url: d.careers_url ?? prev.careers_url ?? null,
  kind: d.kind,
  board: d.board,
  tier,
  roles: [...new Set([...(prev.roles ?? []), ...roles, ...(d.job_title ? [d.job_title] : [])])].slice(0, 15),
  aliases: prev.aliases ?? [],
  detected: d.note,
  checked_at: new Date().toISOString(),
  added_at: prev.added_at ?? new Date().toISOString(),
});

/**
 * Add one or more companies (one per line, or comma separated names): each is looked up — careers site, board,
 * the job's title for a job link — and saved. Adding one that's already there updates it.
 */
export async function addTargetCompanies(form: FormData) {
  const { supabase, user } = await requireUser();
  const entries = String(form.get("companies") ?? "")
    .split(/\n/)
    .flatMap((line) => (looksLikeLink(line.trim()) ? [line] : line.split(",")))
    .map((s) => s.trim())
    .filter(Boolean);
  if (!entries.length) back("Type a company name or paste a link (company site, careers page or a job).");
  const tier = tierOf(form.get("tier"));
  const roles = words(form.get("roles"));
  const { companies } = await loadTargetCompanies(supabase, user.id);
  const room = MAX_TARGET_COMPANIES - companies.length;
  const todo = entries.slice(0, Math.min(8, Math.max(1, room)));
  const results = await Promise.all(todo.map((e) => detectCompany(e, { timeoutMs: 7000, ask: askAi }).catch(() => null)));
  const added: string[] = [];
  let lastKey = "";
  for (const [i, d] of results.entries()) {
    const det: Detected = d ?? { name: todo[i], link: null, careers_url: null, kind: "site", board: null, job_title: null, note: "Couldn’t look it up just now — the agent tries again on its next run" };
    const key = companyKey(det.name);
    if (!key) continue;
    const at = companies.findIndex((c) => c.key === key || (det.board && c.board === det.board));
    const next = fromDetected(det, at >= 0 ? companies[at] : {}, tier, roles);
    if (at >= 0) companies[at] = next;
    else if (companies.length < MAX_TARGET_COMPANIES) companies.push(next);
    else continue;
    added.push(det.kind === "site" ? det.name : `${det.name} (${KIND_LABEL[det.kind]})`);
    lastKey = next.key;
  }
  const err = await saveTargetCompanies(supabase, user.id, companies);
  if (err) back(`Couldn't save: ${err}`);
  revalidatePath("/companies");
  revalidatePath("/profile");
  const skipped = entries.length - todo.length;
  back(
    `Added ${added.join(", ")}.${skipped ? ` ${skipped} more not added (8 at a time${room < entries.length ? `, ${MAX_TARGET_COMPANIES} at most` : ""}).` : ""} The agent checks them first on its next run.`,
    lastKey
  );
}

/** Save edits to one company (tier, titles, other names, careers link). A changed careers link is looked up again. */
export async function updateTargetCompany(form: FormData) {
  const { supabase, user } = await requireUser();
  const key = String(form.get("key") ?? "");
  const { companies } = await loadTargetCompanies(supabase, user.id);
  const c = companies.find((x) => x.key === key);
  if (!c) back("That company isn’t on your list any more.");
  const t = c!;
  const name = String(form.get("name") ?? "").trim().slice(0, 120) || t.name;
  t.tier = tierOf(form.get("tier"));
  t.roles = words(form.get("roles"));
  t.aliases = words(form.get("aliases"));
  const careers = String(form.get("careers_url") ?? "").trim();
  if (careers && careers !== t.careers_url) {
    const d = await detectCompany(careers, { name, timeoutMs: 7000 }).catch(() => null);
    Object.assign(t, { careers_url: d?.careers_url ?? careers, kind: d?.kind ?? "site", board: d?.board ?? null, detected: d?.note ?? "Your link", checked_at: new Date().toISOString() });
  } else if (!careers && t.careers_url) Object.assign(t, { careers_url: null, kind: null, board: null, detected: null, checked_at: null });
  if (name !== t.name) {
    t.name = name;
    t.key = companyKey(name) || t.key;
  }
  const err = await saveTargetCompanies(supabase, user.id, companies);
  if (err) back(`Couldn't save: ${err}`);
  revalidatePath("/companies");
  back(`Saved ${t.name}.`, t.key);
}

/** Look for the careers site again (from the careers link, the link given, or the name). */
export async function recheckTargetCompany(form: FormData) {
  const { supabase, user } = await requireUser();
  const key = String(form.get("key") ?? "");
  const { companies } = await loadTargetCompanies(supabase, user.id);
  const c = companies.find((x) => x.key === key);
  if (!c) back("That company isn’t on your list any more.");
  const t = c!;
  // From the name first (finds a board under their name); a link given by the user next.
  let d = await detectCompany(t.name, { name: t.name, timeoutMs: 7000, ask: askAi }).catch(() => null);
  if ((!d || d.kind === "site") && (t.link || t.careers_url)) d = (await detectCompany((t.link || t.careers_url)!, { name: t.name, timeoutMs: 7000 }).catch(() => null)) ?? d;
  if (d) Object.assign(t, { careers_url: d.careers_url ?? t.careers_url, kind: d.kind, board: d.board, detected: d.note, checked_at: new Date().toISOString() });
  const err = await saveTargetCompanies(supabase, user.id, companies);
  if (err) back(`Couldn't save: ${err}`);
  revalidatePath("/companies");
  back(d ? `${t.name}: ${d.note}` : `${t.name}: couldn’t look it up just now — try again in a minute.`, t.key);
}

export async function removeTargetCompany(form: FormData) {
  const { supabase, user } = await requireUser();
  const key = String(form.get("key") ?? "");
  const { companies } = await loadTargetCompanies(supabase, user.id);
  const gone = companies.find((c) => c.key === key);
  const err = await saveTargetCompanies(
    supabase,
    user.id,
    companies.filter((c) => c.key !== key)
  );
  if (err) back(`Couldn't save: ${err}`);
  revalidatePath("/companies");
  back(gone ? `Removed ${gone.name}.` : "Removed.");
}
