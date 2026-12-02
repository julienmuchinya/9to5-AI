/**
 * Reads the user's inbox (Gmail API via "Connect with Google", or IMAP + app password; both free) and updates application statuses
 * from recruiter emails: received → under review → interview → offer / rejected.
 * Only reads; never sends, deletes or marks mail as read.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { openMailbox, type Mailbox } from "./mailbox";
import { GmailRateLimitError } from "../../src/lib/v2/gmail";
import { inboxErrorMessage } from "./mailcode";
import { classifyEmail, emailMentionsCompany, nextStatus, statusFromEvents, titleOverlap, type Stage } from "../../src/lib/v2/tracking";
import { geminiJson } from "../../src/lib/v2/gemini";

type InboxUser = { id: string; inbox_email: string | null; inbox_host: string | null; inbox_password_enc: string | null; inbox_last_scan_at: string | null };

/** Stages an email can set that, if wrong, make the timeline say something happened that didn't. */
const CHECKED = ["under_review", "screening", "interview", "offer", "rejected"];
/** Words of a decision or a next step: an email from a matched company with these, that the rules can't place, goes to the AI. */
const DECISION_WORDS = /(unfortunately|regret|not (been )?(selected|chosen|successful)|other (candidate|applicant)|another candidate|move forward|moving forward|proceed|assessment|interview|next step|schedul|availability|offer|filled|decision|questionnaire|screen)/i;
const AI_STAGES = ["received", "under_review", "screening", "interview", "offer", "rejected"] as const;
/** At most this many emails per scan are read by the AI (the rules handle the rest for free). */
const AI_PER_SCAN = 10;
/** When the email rules last changed: an inbox last scanned before this is read again from 30 days back, once. */
const RULES_CHANGED_AT = Date.parse("2026-12-02T10:40:00Z");
/** Ends the timeline note of an email the AI placed. */
const AI_TAG = " · read by AI";

/**
 * Backup for wording the rules don't know: asks the AI what the email says happened to THIS application.
 * Returns null when unsure, when the AI is unavailable, or when the email is about something else.
 */
async function aiStage(sb: SupabaseClient, userId: string, msg: { from: string; subject: string; body: string }, job: { company_name: string; title: string }): Promise<Stage | null> {
  const prompt = [
    "You read one email a job applicant received and say what it states has ALREADY happened to their application.",
    `The application: "${job.title}" at "${job.company_name}".`,
    "Answer JSON only: {\"about_this_application\": true|false, \"stage\": \"received\"|\"under_review\"|\"screening\"|\"interview\"|\"offer\"|\"rejected\"|\"none\", \"sure\": true|false}",
    "- rejected: they are not moving forward / chose someone else / position filled.",
    "- screening: asked to complete an assessment, test, questionnaire, AI or recorded video interview, or a recruiter / phone screen.",
    "- interview: a real interview with people at the company is being scheduled or confirmed.",
    "- offer: a job offer.",
    "- under_review: explicitly says the application is being reviewed or moved to a next stage, nothing else.",
    "- received: only confirms the application arrived.",
    "- none: marketing, a job alert, a newsletter, or about a different job or company.",
    "Things that MIGHT happen later (\"if selected we will contact you\") do not count.",
    "",
    `From: ${msg.from.slice(0, 200)}`,
    `Subject: ${msg.subject.slice(0, 300)}`,
    msg.body.replace(/\s+/g, " ").slice(0, 2500),
  ].join("\n");
  try {
    const r = await geminiJson<{ about_this_application?: boolean; stage?: string; sure?: boolean }>(sb, prompt, [], userId, { prefer: "fallback", maxTokens: 120 });
    if (!r?.about_this_application || r.sure === false) return null;
    return (AI_STAGES as readonly string[]).includes(r.stage ?? "") ? (r.stage as Stage) : null;
  } catch {
    return null;
  }
}

export interface ScanOptions {
  /** Newest emails to look at (default 300). */
  maxMessages?: number;
  /** Stop after this long (ms); the scan is then partial and the next one starts from the same point. */
  deadlineMs?: number;
  /** Re-read the emails behind earlier stages (default true; skipped for the quick check from the web page). */
  recheck?: boolean;
  /** Emails the AI may read this scan (default AI_PER_SCAN). */
  aiPerScan?: number;
}

export async function scanInbox(sb: SupabaseClient, u: InboxUser, log: (m: string) => void, opts: ScanOptions = {}): Promise<Record<string, number>> {
  const t0 = Date.now();
  const outOfTime = () => opts.deadlineMs != null && Date.now() - t0 > opts.deadlineMs;
  const out: Record<string, number> = {};
  // Said in the run summary (public logs show only these counts), so "inbox: {}" never hides why nothing was read.
  if (!u.inbox_email || !u.inbox_password_enc) return { not_connected: 1 };

  const { data: apps } = await sb
    .from("applications")
    .select("id,status,created_at, jobs(company_name,title)")
    .eq("user_id", u.id)
    // "failed" too: the agent sometimes couldn't see the thank-you page although the form went through — an email
    // from the employer about that exact job proves it did (those need the job title in the email, below).
    .in("status", ["submitted", "received", "under_review", "screening", "interview", "needs_user", "failed"])
    .order("created_at", { ascending: false })
    .limit(2000);
  type App = { id: string; status: string; created_at: string; jobs: { company_name: string; title: string } | null };
  const open = ((apps ?? []) as unknown as App[]).filter((a) => a.jobs?.company_name);
  let aiReads = 0;

  // After the rules change, read the whole last 30 days again once (emails they missed before get placed now).
  const lastScan = u.inbox_last_scan_at ? new Date(u.inbox_last_scan_at).getTime() : 0;
  const since = new Date(Math.max(Date.now() - 30 * 86400_000, lastScan < RULES_CHANGED_AT ? 0 : lastScan - 86400_000));
  // Emails already on a timeline: never sent to the AI again, and only re-read to move a "received" one forward.
  const { data: recorded } = await sb
    .from("application_events")
    .select("id,application_id,kind,message_id")
    .eq("user_id", u.id)
    .eq("source", "email")
    .not("message_id", "is", null)
    .gte("created_at", new Date(since.getTime() - 2 * 86400_000).toISOString())
    .limit(5000);
  type Rec = { id: string; application_id: string; kind: string; message_id: string };
  const seen = new Map(((recorded ?? []) as Rec[]).map((r) => [r.message_id, r]));
  let box: Mailbox | null = null;
  try {
    box = await openMailbox(u);
    // Statuses set by earlier emails under looser rules: read those emails again and undo the ones that don't hold up.
    const fixed = opts.recheck === false ? 0 : await recheckEmailStages(sb, u.id, box, log).catch((e) => {
      log(`inbox ${u.id.slice(0, 8)}: recheck skipped (${(e as Error).message.slice(0, 120)})`);
      return 0;
    });
    if (fixed) out.corrected = fixed;
    if (!open.length) {
      await sb.from("profiles").update({ inbox_last_scan_at: new Date().toISOString(), inbox_error: null }).eq("id", u.id);
      return out;
    }
    // Only mail that could be about an application (Gmail search does the filtering — far fewer API calls).
    // Job-board alerts are left out of the search itself, so they don't crowd real employer mail out of the 300.
    const hint =
      "{application applying applied interview candidate candidacy position role offer thank opportunity update status assessment unfortunately} -from:(lensa.com OR linkedin.com OR ziprecruiter.com OR glassdoor.com OR jobright.ai OR talent.com)";
    let partial = false;
    for (const msg of await box.list(since, opts.maxMessages ?? 300, hint)) {
      if (outOfTime()) {
        partial = true;
        break;
      }
      const from = msg.from;
      const subject = msg.subject;
      const prior = seen.get(msg.id);
      // Already placed past "received": the recheck below the scan looks after those.
      if (prior && prior.kind !== "received") continue;
      // Cheap pre-filter on sender + subject before downloading the body: recruiting words, or the sender / subject
      // names a company you applied to ("Halliburton Application Status", "Patterson-UTI" in the subject).
      const quick = classifyEmail(subject, "", from);
      const maybe =
        quick ||
        /(application|candidate|interview|position|role|opportunity|thank you|thanks|update|assessment|next steps?|status|your candidacy|regarding)/i.test(subject) ||
        open.some((x) => emailMentionsCompany(x.jobs!.company_name, from, subject, ""));
      if (!maybe) continue;
      const body = (await msg.body()).text.slice(0, 6000);
      let stage = classifyEmail(subject, body, from);
      let byAi = false;
      const when = msg.date ?? new Date();
      // Every application at that company the email could be about; the one whose job title it names wins,
      // else the most recent one (never an arbitrary one). A "failed" one only when the email names its job.
      const candidates = open
        .filter((x) => new Date(x.created_at).getTime() - 86400_000 <= when.getTime() && emailMentionsCompany(x.jobs!.company_name, from, subject, body))
        .map((x) => ({ x, score: titleOverlap(x.jobs!.title, subject, body) }))
        .filter((c) => c.x.status !== "failed" || c.score >= 2)
        .sort((a, b) => b.score - a.score || Date.parse(b.x.created_at) - Date.parse(a.x.created_at));
      if (!candidates.length) continue;
      // The rules found nothing past "received", but the email talks about a decision or a next step: ask the AI.
      if (!prior && (!stage || stage === "received") && aiReads < (opts.aiPerScan ?? AI_PER_SCAN) && DECISION_WORDS.test(`${subject}\n${body.slice(0, 3000)}`)) {
        aiReads++;
        const ai = await aiStage(sb, u.id, { from, subject, body }, candidates[0].x.jobs!);
        if (ai && ai !== "received") {
          log(`inbox ${u.id.slice(0, 8)}: AI read a ${candidates[0].x.jobs!.company_name} email as ${ai} (rules: ${stage ?? "nothing"})`);
          stage = ai;
          byAi = true;
        } else if (ai === "received" && !stage) stage = "received";
      }
      if (!stage) continue;
      if (prior) {
        // Recorded as "received" under the old rules, and the email actually says more (an assessment, a rejection):
        // move that timeline entry and the application forward.
        if (stage === "received") continue;
        const app = open.find((x) => x.id === prior.application_id);
        if (!app) continue;
        await sb.from("application_events").update({ kind: stage }).eq("id", prior.id);
        prior.kind = stage;
        const status = nextStatus(app.status === "failed" ? "submitted" : app.status, stage);
        if (status !== app.status) {
          await sb.from("applications").update({ status, status_updated_at: new Date().toISOString(), last_email_at: when.toISOString() }).eq("id", app.id);
          app.status = status;
        }
        out[stage] = (out[stage] ?? 0) + 1;
        log(`inbox ${u.id.slice(0, 8)}: ${app.jobs!.company_name} received → ${stage} (re-read)`);
        continue;
      }
      // Several applications at one company and the email names none of their titles: only safe for "received".
      if (candidates.length > 1 && candidates[0].score === 0 && stage !== "received" && stage !== "rejected") {
        log(`inbox ${u.id.slice(0, 8)}: ${stage} email from ${candidates[0].x.jobs!.company_name} matches ${candidates.length} applications — left for you`);
        continue;
      }
      const app = candidates[0].x;

      const { error } = await sb.from("application_events").insert({
        user_id: u.id,
        application_id: app.id,
        kind: stage,
        source: "email",
        detail: `${subject.slice(0, 280)}${byAi ? AI_TAG : ""}`,
        message_id: msg.id,
        created_at: when.toISOString(),
      });
      if (error) continue; // duplicate message already recorded
      // A "failed" application the employer wrote about was sent after all.
      const status = nextStatus(app.status === "failed" ? "submitted" : app.status, stage);
      if (status !== app.status) {
        await sb.from("applications").update({ status, status_updated_at: new Date().toISOString(), last_email_at: when.toISOString() }).eq("id", app.id);
        app.status = status;
      } else {
        await sb.from("applications").update({ last_email_at: when.toISOString() }).eq("id", app.id);
      }
      out[stage] = (out[stage] ?? 0) + 1;
      log(`inbox ${u.id.slice(0, 8)}: ${app.jobs!.company_name} → ${stage}`);
    }
    // A scan cut short keeps the old "last scanned" time, so the next one reads the rest.
    if (partial) out.partial = 1;
    else await sb.from("profiles").update({ inbox_last_scan_at: new Date().toISOString(), inbox_error: null }).eq("id", u.id);
  } catch (e) {
    const friendly = inboxErrorMessage(e);
    // A temporary Gmail rate limit must not mark the inbox as broken (that switched off security-code reading).
    if (e instanceof GmailRateLimitError || /quota|rate ?limit|429/i.test(friendly)) {
      log(`inbox ${u.id.slice(0, 8)}: Gmail rate limit — will scan again next run`);
      out.rate_limited = 1;
    } else {
      out.connection_error = 1;
      await sb.from("profiles").update({ inbox_error: friendly }).eq("id", u.id);
      log(`inbox ${u.id.slice(0, 8)} error: ${friendly}`);
    }
  } finally {
    await box?.close().catch(() => {});
  }
  return out;
}

/**
 * Re-reads the emails behind "In review / Screening / Interview / Offer / Rejected" and removes the timeline
 * events the current rules don't confirm (a "thanks for applying — we may invite you to interview" email,
 * a job-alert newsletter, the wrong application at the same company). The status is then rebuilt from the
 * events that remain. Applications you updated yourself are left alone.
 */
async function recheckEmailStages(sb: SupabaseClient, userId: string, box: Mailbox, log: (m: string) => void): Promise<number> {
  const { data: apps } = await sb
    .from("applications")
    .select("id,status,submitted_at, jobs(company_name,title)")
    .eq("user_id", userId)
    .in("status", CHECKED)
    .gte("status_updated_at", new Date(Date.now() - 90 * 86400_000).toISOString())
    .limit(60);
  type A = { id: string; status: string; submitted_at: string | null; jobs: { company_name: string; title: string } | null };
  const list = ((apps ?? []) as unknown as A[]).filter((a) => a.jobs?.company_name);
  if (!list.length) return 0;
  const { data: evs } = await sb
    .from("application_events")
    .select("id,application_id,kind,source,message_id,created_at,detail")
    .in(
      "application_id",
      list.map((a) => a.id)
    )
    .order("created_at", { ascending: true });
  type E = { id: string; application_id: string; kind: string; source: string; message_id: string | null; created_at: string; detail: string | null };
  const byApp = new Map<string, E[]>();
  for (const e of (evs ?? []) as E[]) byApp.set(e.application_id, [...(byApp.get(e.application_id) ?? []), e]);

  let fixed = 0;
  let reads = 0;
  for (const a of list) {
    const events = byApp.get(a.id) ?? [];
    // You set a stage yourself: your record wins.
    if (events.some((e) => e.source === "user" && CHECKED.includes(e.kind))) continue;
    // Emails the AI placed (wording the rules don't know) aren't second-guessed by those same rules.
    const suspects = events.filter((e) => e.source === "email" && e.message_id && CHECKED.includes(e.kind) && !(e.detail ?? "").endsWith(AI_TAG));
    if (!suspects.length) continue;
    const drop: string[] = [];
    let moved = false;
    for (const e of suspects) {
      if (reads >= 40) break; // a few dozen reads per run at most
      reads++;
      const m = await box.get(e.message_id!).catch(() => null);
      if (!m) continue; // can't read it again: leave it as it is
      const stage = classifyEmail(m.subject, m.text, m.from);
      const same = emailMentionsCompany(a.jobs!.company_name, m.from, m.subject, m.text);
      if (!same || stage !== e.kind) {
        // Still about this application, just a different stage (an AI interview is screening, not an interview):
        // keep it with the stage the email really states. Not about it at all, or no stage: drop it.
        if (same && stage) {
          await sb.from("application_events").update({ kind: stage }).eq("id", e.id);
          e.kind = stage;
          moved = true;
        } else {
          drop.push(e.id);
          e.kind = "__dropped";
        }
      }
    }
    const changed = moved || drop.length > 0;
    if (!changed) continue;
    if (drop.length) await sb.from("application_events").delete().in("id", drop);
    const status = statusFromEvents(
      "submitted",
      events.filter((e) => e.kind !== "__dropped").map((e) => e.kind)
    );
    if (status !== a.status) {
      await sb.from("applications").update({ status, status_updated_at: new Date().toISOString() }).eq("id", a.id);
      await sb.from("application_events").insert({ user_id: userId, application_id: a.id, kind: "note", source: "agent", detail: `Corrected: an email had marked this “${a.status.replace("_", " ")}”, but it didn’t say that about this application.` });
      fixed++;
      log(`inbox ${userId.slice(0, 8)}: ${a.jobs!.company_name} corrected ${a.status} → ${status}`);
    }
  }
  return fixed;
}
