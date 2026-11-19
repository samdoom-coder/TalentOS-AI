import { afterEach, describe, expect, it, vi } from "vitest";
import { buildInterviewerSystemPrompt } from "@/lib/ai/prompts/interviewer";
import { SarvamProvider } from "@/lib/ai/providers/sarvam";

describe("interviewer persona", () => {
  it("appends the recruiter persona and keeps safety rules last", () => {
    const prompt = buildInterviewerSystemPrompt({
      interviewerName: "Meera",
      persona: "You are a warm but rigorous staff engineer. Focus on trade-offs.",
    });
    expect(prompt).toContain("Meera");
    expect(prompt).toContain("warm but rigorous staff engineer");
    expect(prompt).toContain("protected characteristics");
    expect(prompt.indexOf("warm but rigorous")).toBeLessThan(prompt.indexOf("Non-negotiable rules"));
  });

  it("works with the default persona", () => {
    const prompt = buildInterviewerSystemPrompt();
    expect(prompt).toContain("professional AI interviewer");
    expect(prompt).toContain("human recruiter reviews");
  });
});

describe("Sarvam provider", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("calls the Sarvam chat endpoint with the subscription key", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Tell me about a hard trade-off." } }],
          usage: { prompt_tokens: 12, completion_tokens: 8 },
          model: "sarvam-105b-conversations",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new SarvamProvider("sk_test_key", "https://api.sarvam.ai");
    const result = await provider.complete({
      task: "interview_reply",
      systemPrompt: "You are an interviewer.",
      userPrompt: "Hello",
    });

    expect(result.provider).toBe("sarvam");
    expect(result.text).toBe("Tell me about a hard trade-off.");
    expect(result.tokensIn).toBe(12);
    expect(result.tokensOut).toBe(8);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.sarvam.ai/v1/chat/completions");
    expect((init.headers as Record<string, string>)["api-subscription-key"]).toBe("sk_test_key");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("sarvam-105b-conversations");
    expect(body.messages[0]).toEqual({ role: "system", content: "You are an interviewer." });
  });

  it("fails clearly when the key is missing", async () => {
    const provider = new SarvamProvider("", "https://api.sarvam.ai");
    await expect(
      provider.complete({ task: "candidate_summary", systemPrompt: "s", userPrompt: "u" })
    ).rejects.toThrow("SARVAM_API_KEY is not configured");
  });
});
