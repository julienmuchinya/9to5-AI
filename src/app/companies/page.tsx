import Link from "next/link";
import { requireUser } from "@/lib/v2/session";
import { Badge, buttonCls, Notice, PageHeader, Section, inputCls } from "@/components/ui";
import { SubmitButton } from "@/components/submit-button";
import { PendingButton } from "../jobs/pending-button";
import { KIND_LABEL, loadTargetCompanies, MAX_TARGET_COMPANIES, targetFor, TIERS, type TargetCompany } from "@/lib/v2/target-companies";
import { addTargetCompanies, recheckTargetCompany, removeTargetCompany, updateTargetCompany } from "./actions";

export const dynamic = "force-dynamic";
// Adding looks each company up on the web (a few seconds each).
export const maxDuration = 60;

const tierVariant = { dream: "accent", target: "info", backup: "default" } as const;

export default async function CompaniesPage({ searchParams }: { searchParams: Promise<{ msg?: string }> }) {
  const { supabase, user } = await requireUser();
  const sp = await searchParams;
  const { companies, stored } = await loadTargetCompanies(supabase, user.id);

  // How many of your matches and applications are at each company.
  const counts = new Map<string, { matched: number; applied: number }>();
  if (companies.length) {
    const [{ data: jobs }, { data: apps }] = await Promise.all([
      supabase.from("jobs").select("company_name").eq("user_id", user.id).eq("dismissed", false).limit(5000),
      supabase.from("applications").select("status, jobs!inner(company_name)").eq("user_id", user.id).not("submitted_at", "is", null).limit(5000),
    ]);
    const bump = (name: string | null | undefined, k: "matched" | "applied") => {
      const t = targetFor(companies, { company_name: name });
      if (!t) return;
      const c = counts.get(t.key) ?? { matched: 0, applied: 0 };
      c[k]++;
      counts.set(t.key, c);
    };
    for (const j of jobs ?? []) bump(j.company_name as string, "matched");
    for (const a of (apps ?? []) as unknown as { jobs: { company_name: string } | { company_name: string }[] }[]) {
      const j = Array.isArray(a.jobs) ? a.jobs[0] : a.jobs;
      bump(j?.company_name, "applied");
    }
  }
  const order = { dream: 0, target: 1, backup: 2 };
  const sorted = [...companies].sort((a, b) => order[a.tier] - order[b.tier] || a.name.localeCompare(b.name));

  return (
    <div className="max-w-4xl">
      <PageHeader
        eyebrow="You"
        title="Target companies"
        description="Companies you want to work for. The agent finds each one’s careers site, checks it for new postings before any other source, and applies to their matching jobs first."
      />

      {sp.msg && (
        <div className="mb-4">
          <Notice tone={/couldn't|couldn’t|isn’t/i.test(sp.msg) ? "danger" : "success"}>{sp.msg}</Notice>
        </div>
      )}
      {stored === "settings" && (
        <div className="mb-4">
          <Notice tone="info">
            Saved with your settings for now. Run <code>supabase/migrations/012_target_companies.sql</code> in Supabase to keep them on your profile (they move over on the next save).
          </Notice>
        </div>
      )}

      <Section
        className="mb-6"
        icon="+"
        title="Add companies"
        description="Type a name, or paste their website, careers page, or a link to one of their jobs — one per line. The careers site (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable or their own site) is found automatically; a job link also adds that job’s title."
      >
        <form action={addTargetCompanies} className="space-y-3">
          <label className="block text-sm">
            Companies
            <textarea
              className={inputCls}
              name="companies"
              rows={3}
              required
              placeholder={"Chevron\nhttps://www.figma.com/careers\nhttps://jobs.lever.co/palantir/…"}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              Type
              <select className={inputCls} name="tier" defaultValue="target">
                {TIERS.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label} — {t.hint.toLowerCase()}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              Job titles to look for there (optional)
              <input className={inputCls} name="roles" placeholder="Leave empty to use your target roles" />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <PendingButton className={buttonCls("primary")} pending="Finding their careers sites…">Add &amp; find careers sites</PendingButton>
            <span className="text-xs text-[var(--muted)]">
              {companies.length}/{MAX_TARGET_COMPANIES} companies · up to 8 at a time
            </span>
          </div>
        </form>
      </Section>

      {!sorted.length ? (
        <p className="text-sm text-[var(--muted)]">
          No target companies yet. Your <Link className="underline" href="/profile#roles">target roles</Link> still decide which jobs fit; companies listed here are checked first and get priority.
        </p>
      ) : (
        <ul className="space-y-3">
          {sorted.map((c) => (
            <CompanyCard key={c.key} c={c} count={counts.get(c.key)} />
          ))}
        </ul>
      )}

      <p className="mt-6 text-xs text-[var(--muted)]">
        How priority works: a dream company’s matching jobs go before everything except jobs you queued yourself and your focus roles, and can be anywhere in the US; target companies come next; “also good” gets a small nudge. Every company here is checked at the start of each agent run, and a careers site not found yet is looked for again every few days.
      </p>
    </div>
  );
}

function CompanyCard({ c, count }: { c: TargetCompany; count?: { matched: number; applied: number } }) {
  const tier = TIERS.find((t) => t.value === c.tier)!;
  return (
    <li id={`c-${c.key}`} className="scroll-mt-6 rounded-sm border border-[var(--border)] bg-[var(--card)] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold">{c.name}</h3>
            <Badge variant={tierVariant[c.tier]}>{tier.label}</Badge>
            {c.kind ? <Badge variant={c.kind === "site" ? "default" : "success"}>{KIND_LABEL[c.kind]}</Badge> : <Badge variant="warning">Looking for careers site</Badge>}
          </div>
          {c.careers_url && (
            <a href={c.careers_url} target="_blank" rel="noreferrer" className="mt-1 block truncate text-sm text-[var(--accent-text)] underline">
              {c.careers_url.replace(/^https?:\/\//, "")}
            </a>
          )}
          {c.detected && <p className="mt-1 text-xs text-[var(--muted)]">{c.detected}</p>}
          {c.roles.length > 0 && <p className="mt-1 text-xs">Also looking for: {c.roles.join(", ")}</p>}
        </div>
        <div className="flex shrink-0 gap-4 text-right text-xs">
          <Link href={`/jobs?q=${encodeURIComponent(c.name)}`} className="hover:underline">
            <span className="block font-mono text-lg">{count?.matched ?? 0}</span>matches
          </Link>
          <Link href={`/applications?tab=all&q=${encodeURIComponent(c.name)}`} className="hover:underline">
            <span className="block font-mono text-lg">{count?.applied ?? 0}</span>applied
          </Link>
        </div>
      </div>
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer text-xs text-[var(--muted)]">Edit</summary>
        <form action={updateTargetCompany} className="mt-3 grid gap-3 sm:grid-cols-2">
          <input type="hidden" name="key" value={c.key} />
          <label className="block text-sm">
            Name
            <input className={inputCls} name="name" defaultValue={c.name} />
          </label>
          <label className="block text-sm">
            Type
            <select className={inputCls} name="tier" defaultValue={c.tier}>
              {TIERS.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm sm:col-span-2">
            Careers page (change it to point the agent at the right one; empty = find it again)
            <input className={inputCls} name="careers_url" defaultValue={c.careers_url ?? ""} placeholder="https://…" />
          </label>
          <label className="block text-sm">
            Job titles to look for there
            <input className={inputCls} name="roles" defaultValue={c.roles.join(", ")} placeholder="Your target roles" />
          </label>
          <label className="block text-sm">
            Other names they post under
            <input className={inputCls} name="aliases" defaultValue={(c.aliases ?? []).join(", ")} placeholder="e.g. Alphabet, P66" />
          </label>
          <div className="sm:col-span-2">
            <SubmitButton variant="secondary">Save</SubmitButton>
          </div>
        </form>
        <div className="mt-3 flex flex-wrap gap-2">
          <form action={recheckTargetCompany}>
            <input type="hidden" name="key" value={c.key} />
            <PendingButton className={buttonCls("secondary", "sm")} pending="Looking…">
              Find careers site again
            </PendingButton>
          </form>
          <form action={removeTargetCompany}>
            <input type="hidden" name="key" value={c.key} />
            <PendingButton className={buttonCls("danger", "sm")} pending="Removing…">
              Remove
            </PendingButton>
          </form>
        </div>
      </details>
    </li>
  );
}
