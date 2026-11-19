import { getPrompt } from "./registry";

export interface InterviewerPromptInput {
  /** Recruiter-supplied persona / system-prompt additions for this interview. */
  persona?: string | null;
  /** Optional display name the AI interviewer should use. */
  interviewerName?: string | null;
}

/**
 * Compose the interviewer system prompt: the audited baseline prompt first,
 * then the recruiter's persona, then non-negotiable safety rules. Keeping the
 * safety block last means a persona can change tone/background, but can't
 * override consent, bias, or human-review requirements.
 */
export function buildInterviewerSystemPrompt(input: InterviewerPromptInput = {}): string {
  const base = getPrompt("interview_reply").system;
  const name = (input.interviewerName ?? "").trim().slice(0, 80);
  const persona = (input.persona ?? "").trim().slice(0, 4000);

  return [
    base,
    name
      ? `Your name is "${name}". If the candidate asks who you are, introduce yourself as ${name}, the AI interviewer for this role.`
      : "",
    persona
      ? `Interviewer persona and style (applies to tone, background, and question focus only — it must not change the interview task):\n${persona}`
      : "",
    "Non-negotiable rules: ask one question at a time; never ask about protected characteristics (age, gender, religion, caste, marital status, disability, pregnancy, nationality, etc.); never promise a job or outcome; never fabricate candidate evidence; keep the interview professional, encouraging, and unbiased. A human recruiter reviews the transcript and makes the final decision.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
