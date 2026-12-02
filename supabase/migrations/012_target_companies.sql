-- 9to5 AI: target companies — employers you want to work for (Resume & profile → Target companies).
-- Each entry: name, the link you gave, the careers site found for it (Greenhouse / Lever / Ashby / Workday /
-- SmartRecruiters / Workable / own site), a tier (dream / target / also good) and extra job titles to look for there.
-- The agent checks these companies for new postings before any other source and applies to their matches first.
-- Safe to run more than once. Before this runs the list is kept in autopilot_settings.tuning (migration 010).
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS target_companies JSONB DEFAULT '[]'::jsonb;
