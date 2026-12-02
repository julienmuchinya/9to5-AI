/**
 * Status tracking from real employer emails that were missed: rejections worded as "move forward with another
 * candidate" / "not been chosen", assessment invitations that open with "thank you for your interest", AI
 * interviews, and companies that mail from an abbreviated domain. Wording copied from real emails (names removed).
 */
import { describe, expect, it } from "vitest";
import { classifyEmail, emailMentionsCompany } from "./tracking";

describe("rejections that used to be missed", () => {
  it("another candidate / won't be proceeding", () => {
    const body =
      "Thank you for taking the time to apply for the Oil and Gas Field Technician position at Alliance Technical Group. We truly appreciate your interest in joining our team.\nAfter careful consideration, we have decided to move forward with another candidate for this position. This was not an easy decision.\nWhile we won’t be proceeding with your application at this time, we encourage you to stay in touch.";
    expect(classifyEmail("An Update on Your Oil and Gas Field Technician Application", body, "TA@alliancetg.com")).toBe("rejected");
  });
  it("not been chosen to move forward", () => {
    const body = "Thank you for your interest in Halliburton.\nUnfortunately, you have not been chosen to move forward in the selection process for Unit Test Technician - 210864.\nPlease remember to keep your candidate profile updated.";
    expect(classifyEmail("Halliburton Application Status", body, "Halliburton HIRES <system@successfactors.com>")).toBe("rejected");
  });
  it("decided not to move forward (with a hypothetical 'may reach out' sentence after it)", () => {
    const body =
      "Thanks again for considering our company and giving us the opportunity to review your credentials for the Wellbore Specialist position.\nUnfortunately, we have decided not to move forward with your application at this time. We may also reach out should your experience better fit one of our future opportunities.";
    expect(classifyEmail("Update on Your Patterson-UTI Application", body, "noreply@patenergy.com")).toBe("rejected");
  });
  it("other candidates whose experience…", () => {
    expect(classifyEmail("Your application", "Thank you for applying. We have decided to move forward with other candidates whose experience more closely matches our needs.")).toBe("rejected");
  });
  it("still not fooled by boilerplate", () => {
    expect(classifyEmail("Thanks for applying", "We have received your application. If we decide not to move forward with your application, we will let you know.")).toBe("received");
    expect(classifyEmail("Thanks for applying", "We received your application. Unfortunately, due to the high volume we will not be able to respond to every applicant individually.")).toBe("received");
  });
});

describe("assessments and AI interviews are screening", () => {
  it("online assessment after 'thank you for your interest'", () => {
    const body =
      "Thank you for your interest in Phillips 66. As a next step to be considered for the Operator Trainee position with Phillips 66, you must complete an online assessment.\nLink to assessment: https://example.shl.com/x";
    expect(classifyEmail("Phillips 66 Assessment for Operator Trainee Position", body, "ATS_P66 <ATSP66@p66.com>")).toBe("screening");
  });
  it("pending assessment(s) after a received confirmation", () => {
    const body = "We have received your application, thank you for submitting it!\nFor the next step, please complete the assessment(s) and/or questionnaire(s) that are available at the link below.\nReview Assessment(s)";
    expect(classifyEmail("Alliance Technical Group - Pending Assessment(s)", body, "TA@alliancetg.com")).toBe("screening");
  });
  it("pre-employment assessment required", () => {
    const body = "Thank you for expressing interest in the Process Operator position with HF Sinclair. In order to be considered for the position, you must complete the online assessment by December 13.";
    expect(classifyEmail("HF Sinclair Process Operator Pre-Employment Assessment Required", body)).toBe("screening");
  });
  it("AI interview is screening, not an interview", () => {
    const body = "Thanks for applying to the Claims Specialist role. The next step of the application process is to complete your AI Interview. Please note this interview link will expire in 48 hours.";
    expect(classifyEmail("Your Claims Specialist Application is Moving Forward – Complete Your Interview", body, "support@micro1.ai")).toBe("screening");
    expect(classifyEmail("AI interview with micro1", "Your AI interview is ready. Start the interview here.", "support@micro1.ai")).toBe("screening");
  });
  it("a real interview is still an interview", () => {
    expect(classifyEmail("Interview invitation", "We'd like to invite you to a technical interview with the team. Please pick a time.")).toBe("interview");
  });
});

describe("confirmations", () => {
  it("application for … has been received", () => {
    expect(classifyEmail("Your application for the position Pipeline - Laborer at B&G ROUSTABOUT SERVICE LLC has been received", "")).toBe("received");
    expect(classifyEmail("You have successfully submitted your application with Alliance Technical Group", "")).toBe("received");
  });
  it("a confirmation that only says an assessment MIGHT come stays received", () => {
    expect(classifyEmail("Thanks for applying", "We received your application. If you are a match, we will send you an online assessment.")).toBe("received");
  });
});

describe("matching the email to the company", () => {
  it("abbreviated company domains, with the company named in the body", () => {
    expect(emailMentionsCompany("Alliance Technical Group", "TA@alliancetg.com", "An Update on Your Technician Application", "…the Technician position at Alliance Technical Group.")).toBe(true);
    expect(emailMentionsCompany("Phillips 66", "ATSP66@p66.com", "Assessment", "Thank you for your interest in Phillips 66.")).toBe(true);
  });
  it("a domain that only looks similar, or no mention in the body, is not enough", () => {
    expect(emailMentionsCompany("Alliance Technical Group", "TA@alliancetg.com", "Update", "Thanks for applying.")).toBe(false);
    expect(emailMentionsCompany("Phillips 66", "news@pizzahut.com", "Deal", "Phillips 66 gas stations near you")).toBe(false);
  });
});
