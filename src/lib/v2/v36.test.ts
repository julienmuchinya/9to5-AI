import { describe, expect, it } from "vitest";
import { boardLinksIn, careersLinksIn, jobPostingIn, looksLikeLink, parseCareersLink, sameCompany, siteNameIn, slugCandidates } from "./discovery/company-detect";
import { readTargetCompanies, targetFor, targetsOf, TIER_BONUS } from "./target-companies";
import { matchPosting, profileToMatch } from "./match";
import { planQueue } from "./priority";

describe("careers links", () => {
  it("reads every job board's link", () => {
    expect(parseCareersLink("https://boards.greenhouse.io/stripe/jobs/123456")).toMatchObject({ kind: "greenhouse", board: "stripe", job_id: "123456" });
    expect(parseCareersLink("https://job-boards.greenhouse.io/embed/job_app?for=figma&token=55")).toMatchObject({ kind: "greenhouse", board: "figma", job_id: "55" });
    expect(parseCareersLink("https://jobs.lever.co/palantir")).toMatchObject({ kind: "lever", board: "palantir", job_id: null });
    expect(parseCareersLink("https://jobs.ashbyhq.com/ramp/0b6f6d2e-1234-4c3d-9a8b-abcdefabcdef")).toMatchObject({ kind: "ashby", board: "ramp" });
    expect(parseCareersLink("https://chevron.wd5.myworkdayjobs.com/en-US/jobs/job/Houston-TX/Engineer_R123")).toMatchObject({ kind: "workday", board: "chevron.wd5/jobs", careers_url: "https://chevron.wd5.myworkdayjobs.com/jobs" });
    expect(parseCareersLink("https://wd5.myworkdaysite.com/recruiting/acme/External")).toMatchObject({ kind: "workday", board: "acme.wd5/External" });
    expect(parseCareersLink("https://jobs.smartrecruiters.com/BoschGroup/744000164774968")).toMatchObject({ kind: "smartrecruiters", board: "BoschGroup" });
    expect(parseCareersLink("https://apply.workable.com/acme/j/ABC123/")).toMatchObject({ kind: "workable", board: "acme", job_id: "ABC123" });
    expect(parseCareersLink("https://www.example.com/careers")).toBeNull();
    expect(parseCareersLink("https://boards.greenhouse.io/embed/job_board/js")).toBeNull();
  });

  it("finds the board a company's page links to, whole boards and escaped JSON included", () => {
    const html = `<a href="https://www.linkedin.com/company/x">in</a><script>{"url":"https:\\/\\/jobs.lever.co\\/acme\\/abc"}</script><iframe src="https://boards.greenhouse.io/embed/job_board?for=acme&amp;b=1"></iframe>`;
    expect(boardLinksIn(html).map((b) => `${b.kind}:${b.board}`)).toEqual(["lever:acme", "greenhouse:acme"]);
  });

  it("picks the careers page over pages that only mention careers", () => {
    const html = `<a href="/careers/awards.html?x=1">Awards</a><a href="https://careers.acme.com/">Careers</a><a href="/about">About</a><a href="https://www.linkedin.com/jobs">Jobs</a><a href="https://other.com/careers">Careers</a>`;
    expect(careersLinksIn(html, "https://www.acme.com/")).toEqual(["https://careers.acme.com/", "https://www.acme.com/careers/awards.html?x=1"]);
  });

  it("reads a job page's structured data and a site's name", () => {
    const job = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"Field Operator &amp; Trainee","hiringOrganization":{"@type":"Organization","name":"Acme Energy"}}</script>`;
    expect(jobPostingIn(job)).toEqual({ title: "Field Operator & Trainee", company: "Acme Energy" });
    expect(siteNameIn(`<meta property="og:site_name" content="Acme Energy">`)).toBe("Acme Energy");
    expect(siteNameIn(`<title>Careers | Acme Energy</title>`)).toBe("Acme Energy");
    expect(siteNameIn(`<title>Home - Acme</title>`)).toBe("Acme");
  });

  it("guesses board ids from a name and compares names loosely", () => {
    expect(slugCandidates("Halliburton Energy Services, Inc.")).toEqual(["halliburtonenergyservices", "halliburton-energy-services", "halliburton"]);
    expect(slugCandidates("Phillips 66")).toEqual(["phillips66", "phillips-66", "phillips"]);
    expect(sameCompany("Stripe, Inc.", "stripe")).toBe(true);
    expect(sameCompany("Halliburton", "Halliburton Energy Services")).toBe(true);
    expect(sameCompany("ABC", "ABC Supply")).toBe(false);
    expect(looksLikeLink("figma.com/careers")).toBe(true);
    expect(looksLikeLink("Phillips 66")).toBe(false);
  });
});

describe("target companies", () => {
  const raw = [
    { name: "Chevron", kind: "workday", board: "chevron.wd5/jobs", tier: "dream", roles: ["Process Operator"] },
    { name: "chevron inc", tier: "backup" }, // same company: dropped
    { name: "Phillips 66", tier: "weird", aliases: ["P66"] },
    { name: "  " },
    "junk",
  ];

  it("cleans what was stored", () => {
    const list = readTargetCompanies(raw);
    expect(list.map((c) => `${c.key}:${c.tier}:${c.kind ?? "-"}`)).toEqual(["chevron:dream:workday", "phillips 66:target:-"]);
    expect(list[0].roles).toEqual(["Process Operator"]);
  });

  it("matches postings by name, longer names and other names", () => {
    const list = readTargetCompanies(raw);
    expect(targetFor(list, { company_name: "Chevron Corporation" })?.name).toBe("Chevron");
    expect(targetFor(list, { company_name: "Chevron Phillips Chemical" })?.name).toBe("Chevron");
    expect(targetFor(list, { company_name: "P66" })?.name).toBe("Phillips 66");
    expect(targetFor(list, { company_name: "Chevrolet" })).toBeNull();
    expect(targetFor(list, { company_name: "x", ats_board: "chevron.wd5/jobs" })?.name).toBe("Chevron");
  });

  it("falls back to the settings copy (before migration 012)", () => {
    expect(targetsOf({ target_companies: [] }, { tuning: { target_companies: raw } }).length).toBe(2);
    expect(targetsOf({ target_companies: [{ name: "Shell" }] }, { tuning: { target_companies: raw } }).map((c) => c.name)).toEqual(["Shell"]);
  });

  it("gives a target company's jobs a fit bonus, their own titles, and (dream) any US location", () => {
    const base = { skills: ["safety"], target_roles: ["Roustabout"], job_levels: ["entry"], locations: ["my_state"], state: "GA", min_salary: 30000 };
    const posting = { title: "Process Operator", company_name: "Chevron U.S.A. Inc.", level: "entry", locations: ["Houston, TX"], is_remote: false, salary_min: null, salary_max: null, description: "safety first" };
    const without = matchPosting(profileToMatch(base), posting);
    expect(without.eligible).toBe(false); // Texas isn't the user's state
    const withIt = matchPosting(profileToMatch({ ...base, target_companies: raw }), posting);
    expect(withIt.eligible).toBe(true);
    expect(withIt.reasons[0]).toBe("One of your target companies (dream)");
    expect(withIt.reasons).toContain("Title matches your target roles");
    const plain = matchPosting(profileToMatch({ ...base, locations: ["anywhere_us"] }), posting);
    expect(withIt.score).toBeGreaterThan(plain.score);
  });

  it("puts target companies ahead in the queue by tier", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const today = new Date(now - 3600_000).toISOString();
    const weekAgo = new Date(now - 6 * 86400_000).toISOString();
    const { picked } = planQueue(
      [
        { company: "Fresh Co", fit: 80, postedAt: today },
        { company: "Dream Co", fit: 70, postedAt: weekAgo, targetBonus: TIER_BONUS.dream },
        { company: "Backup Co", fit: 70, postedAt: weekAgo, targetBonus: TIER_BONUS.backup },
        { company: "Mine", fit: 60, postedAt: today, userRequested: true },
      ],
      { now, mineFirst: true }
    );
    expect(picked.map((x) => x.company)).toEqual(["Mine", "Dream Co", "Fresh Co", "Backup Co"]);
  });
});
