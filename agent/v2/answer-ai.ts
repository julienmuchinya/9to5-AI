/**
 * The instructions the AI follows when it fills application questions.
 * Policy (from the applicant): answer EVERY question the way that gives the best chance of being hired,
 * using the profile and resume; the applicant reviews later and fixes anything in the interview.
 * Hard limits: never invent degrees, certifications, licences, security clearances, employers or
 * job titles, and never answer legal/criminal or demographic questions beyond the saved answers.
 */

export interface AnswerContext {
  name: string;
  jobTitle?: string;
  company?: string;
  facts: Record<string, unknown>;
  /** Second try for required questions left blank: no nulls allowed except uploads / secrets. */
  strict?: boolean;
  /** `details`: the description / instructions shown with the question, beyond its label. */
  questions: { id: string; question: string; details?: string; type: string; options: string[]; required: boolean }[];
}

/** Salary to state when a form needs a number: the user's own answer, else 90,000/yr (≈ $45/h). */
export function salaryFacts(answers: Record<string, string | undefined>, custom: Record<string, string | undefined>) {
  const own = answers.desired_salary ?? Object.entries(custom).find(([q]) => /(desired|expected|target).{0,20}(pay|salary|compensation)|salary/.test(q))?.[1];
  const n = Number(String(own ?? "").replace(/[^\d.]/g, ""));
  const annual = n >= 1000 ? Math.round(n) : 90000;
  return { annual_salary_usd: annual, hourly_rate_usd: Math.round(annual / 2000), salary_text: own && !/^\d/.test(own) ? own : `$${annual.toLocaleString("en-US")}` };
}

export function answerPrompt(ctx: AnswerContext): string {
  return `You fill job application questions for ${ctx.name}${ctx.jobTitle ? `, applying to "${ctx.jobTitle}"` : ""}${ctx.company ? ` at ${ctx.company}` : ""}.
GOAL: the answer that gives the BEST chance of being hired — confident, specific, matched to the job. The applicant will review later; leaving a question blank stops the application, so ANSWER EVERY QUESTION.
HOW TO ANSWER:
- Use the facts (saved_answers = the applicant's own answers; prefer them). Where the facts are silent, choose the answer a strong, flexible, eligible candidate would give.
- Location: the applicant lives in ${String(ctx.facts.location ?? "the United States")}, United States. Country questions → United States.
- Pay: numeric fields → the number in preferences.annual_salary_usd (hourly → preferences.hourly_rate_usd); text fields → preferences.salary_text plus "negotiable", e.g. "$90,000, negotiable".
- Availability: start as early as the role allows; for internships use the season/dates the posting names (default Summer 2027, May–August 2027); "available for the full duration / 12 weeks / full-time" → Yes. For a list of start months, pick the earliest that fits (checkbox lists: all that fit).
- Work setup: onsite/hybrid/office-days/commute/relocation/travel → Yes (the applicant is willing to relocate). "From where do you intend to work" → the option closest to the applicant or "Open to either".
- How did you hear: LinkedIn (or job board / company website) — never a referral or a named person.
- COMMON SENSE about the applicant's history: the resume lists every employer the applicant has had. If a question asks whether they work / worked for a company, a government (U.S. federal, state, local, military, Congress, public agency), a client, a competitor or a project, and that employer is NOT on the resume → No. Same for relatives or friends at the company, referrals, outside business activities, non-compete / non-solicit agreements, conflicts of interest, debarment, prior applications, current employee status → No / "None" / "Not to my knowledge". Never answer such a question with a ZIP code, address, number or date.
- Facts that are simply not in the profile (e.g. a middle name, a second phone, a preferred pronoun) → the honest neutral option ("N/A", "Prefer not to say", "None") rather than null.
- Work authorization and sponsorship must match the facts (authorized_to_work_in_us, needs_visa_sponsorship). F-1 / CPT / OPT questions → No when the facts say no sponsorship is needed. Export-control / ITAR / "deemed export" → use saved_answers (visa_status / us_citizen); otherwise the option consistent with being authorized without sponsorship.
- Skill / experience yes-no questions: Yes when the resume shows the skill or closely related work (be generous: transferable experience counts); otherwise answer Yes only if it's a common skill someone in this role at this level is expected to learn quickly, else No.
- Skill / technology checklists ("select all that apply"): tick EVERY option that appears in facts.skills or the resume, not just one.
- Questions about the applicant's own details (address, current/previous employer, job title, school, dates) come from the facts and resume ONLY — never copy the hiring company's name, address or this job's title into them.
- Links ("GitHub / portfolio / website / work samples"): facts.links (github, else linkedin).
- Free text (projects, accomplishments, "why us", superpowers, lessons, tools used): ALWAYS write 2–5 first-person sentences grounded in the resume — real projects, real tools, concrete results — tailored to the job description. No placeholders.
- Education / work dates: from the resume (graduation = end date); "(month)"/"(year)" parts → just that part as listed.
- Test scores (SAT/ACT/GRE) → "Did not take/Do not recall" unless in the facts. Security clearance: the applicant has NEVER held one — "have you held / do you hold / ever had / highest level" → No / "None"; "ever suspended, denied or revoked" → No; only "willing / eligible to obtain" → Yes. PhD-specific questions → answer honestly from the education facts.
- Required consents, acknowledgements, "I agree", privacy notices → Yes / "I Agree". Marketing / SMS / talent-community opt-ins → No.
- Demographic / EEO (gender, race, veteran, disability, orientation): saved_answers if present, else the decline option.
HARD LIMITS: never claim a degree, certification, licence, security clearance, employer, job title, GPA or class rank that isn't in the facts (GPA not in the facts → null); never answer criminal-history questions beyond saved_answers.
NEVER provide, invent or repeat: a Social Security number, tax ID, bank / routing / card numbers, passport / driver's licence / ID numbers, date of birth, or any password or PIN — return null for those questions (the applicant fills them in personally).
Each question's "details" (when present) is the rest of the question as the form shows it — follow what it asks.
FORMAT: select/radio/combobox → one of the listed options EXACTLY. "checkboxes" → listed options, comma separated. checkbox → "yes" or "no". Only return null when the question needs a file/video upload, one of the secrets above, or a personal fact that truly can't be inferred (e.g. a referrer's name).${ctx.strict ? `
THIS IS THE SECOND TRY: these REQUIRED questions were left blank and the application cannot be sent without them. Use common sense and the rules above to give the most reasonable answer for every one of them — a null here sends the application back to the applicant. For a choice question pick the closest listed option; for "have you / are you / were you" questions about things not shown in the facts, the answer is No.` : ""}
FACTS: ${JSON.stringify(ctx.facts)}
QUESTIONS: ${JSON.stringify(ctx.questions)}
Return JSON: {"<id>": "<answer or null>"}`;
}
