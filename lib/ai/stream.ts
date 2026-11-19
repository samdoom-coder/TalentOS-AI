import type { AiCompletionResult } from "./types";
import { getPrompt } from "./prompts/registry";
import { getProvider, recordAiRun, runAi, type RunAiInput } from "./service";
import { SarvamProvider, streamSarvamChat } from "./providers/sarvam";

/**
 * Token-streaming wrapper around the AI provider seam. Sarvam streams SSE
 * natively; every other provider falls back to a single chunk from runAi()
 * (still audited) so callers can use one code path.
 */
export async function* streamAi(input: RunAiInput): AsyncGenerator<string, AiCompletionResult, void> {
  const provider = getProvider();
  if (!(provider instanceof SarvamProvider)) {
    const result = await runAi(input);
    if (result.text) yield result.text;
    return result;
  }

  const prompt = getPrompt(input.task, input.promptVersion);
  const systemPrompt = input.systemPrompt ?? prompt.system;
  const started = Date.now();
  let text = "";

  try {
    const gen = streamSarvamChat({
      task: input.task,
      systemPrompt,
      userPrompt: input.userPrompt,
      jsonSchema: input.jsonSchema,
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      model: input.model,
    });

    let next = await gen.next();
    while (!next.done) {
      text += next.value;
      yield next.value;
      next = await gen.next();
    }

    const result = next.value;
    const output: AiCompletionResult = {
      text,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      latencyMs: Date.now() - started,
      provider: "sarvam",
      model: result.model,
    };
    if (input.jsonSchema) output.json = input.jsonSchema.parse(JSON.parse(text));

    await recordAiRun(input, prompt.version, output, "succeeded");
    return output;
  } catch (e) {
    const message = e instanceof Error ? e.message : "AI stream failed";
    await recordAiRun(
      input,
      prompt.version,
      {
        provider: "sarvam",
        model: input.model ?? "unknown",
        tokensIn: 0,
        tokensOut: Math.ceil(text.length / 4),
        latencyMs: Date.now() - started,
        text,
      },
      "failed",
      message
    );
    throw e;
  }
}
