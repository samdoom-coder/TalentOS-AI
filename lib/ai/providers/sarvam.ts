import type { AiCompletionOptions, AiCompletionResult, AiProvider, AiTask } from "../types";
import { fetchWithTimeout, parseJsonSafe } from "@/lib/security/fetch";

/**
 * Sarvam AI chat provider (OpenAI-compatible /v1/chat/completions).
 *
 * Sarvam models:
 *  - `sarvam-105b`              128K context, reasoning on by default (scoring,
 *                               extraction, evaluation, long-form drafting).
 *  - `sarvam-105b-conversations` 32K context, reasoning off, tuned for low-latency
 *                               conversational/voice agents (interview replies).
 *
 * Auth uses the `api-subscription-key` header (the key from the Sarvam dashboard),
 * not a bearer JWT. Docs: https://docs.sarvam.ai/api-reference/chat/chat-completions
 */

const CONVERSATIONAL_TASKS: ReadonlySet<AiTask> = new Set<AiTask>(["interview_reply", "roleplay_reply"]);

function resolveModel(task: AiTask, override?: string): string {
  if (override?.trim()) return override.trim();
  if (process.env.SARVAM_MODEL?.trim()) return process.env.SARVAM_MODEL.trim();
  if (CONVERSATIONAL_TASKS.has(task)) {
    return process.env.SARVAM_CONVERSATION_MODEL?.trim() || "sarvam-105b-conversations";
  }
  return process.env.SARVAM_REASONING_MODEL?.trim() || "sarvam-105b";
}

function parseJsonWithSchema(text: string, schema: AiCompletionOptions["jsonSchema"]): unknown {
  const sliced = text.slice(0, 50_000);
  let json: unknown;
  try {
    json = JSON.parse(sliced);
  } catch {
    throw new Error(`Sarvam returned malformed JSON (preview: ${sliced.slice(0, 200)})`);
  }
  if (schema) schema.parse(json);
  return json;
}

interface SarvamChatResponse {
  choices?: {
    finish_reason?: string;
    message?: { content?: string | null; reasoning_content?: string | null };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  model?: string;
}

/**
 * Sarvam's reasoning models spend completion tokens on a hidden reasoning trace.
 * With the default 1.2K budget, that can consume the whole response and return
 * `content: null`. Turn reasoning off by default for predictable JSON/latency;
 * opt in with SARVAM_REASONING_EFFORT=low|medium|high|max.
 */
function reasoningEffort(): "low" | "medium" | "high" | "max" | null {
  const raw = (process.env.SARVAM_REASONING_EFFORT ?? "").trim().toLowerCase();
  if (!raw || raw === "off" || raw === "none") return null;
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "max") return raw;
  return null;
}

export interface SarvamStreamResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
  model: string;
}

function deltaText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  return "";
}

/**
 * Streams OpenAI-compatible SSE from Sarvam. Yields text deltas and returns
 * final usage/model metadata. Used by the interview reply stream so captions
 * appear as the model generates them.
 */
export async function* streamSarvamChat(opts: AiCompletionOptions): AsyncGenerator<string, SarvamStreamResult, void> {
  const apiKey = process.env.SARVAM_API_KEY ?? process.env.SARVAM_API_SUBSCRIPTION_KEY ?? "";
  if (!apiKey) throw new Error("SARVAM_API_KEY is not configured");
  const baseUrl = (process.env.SARVAM_BASE_URL ?? "https://api.sarvam.ai").replace(/\/+$/, "");
  const conversational = CONVERSATIONAL_TASKS.has(opts.task);
  let model = resolveModel(opts.task, opts.model);

  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: "system", content: opts.systemPrompt },
      { role: "user", content: opts.userPrompt },
    ],
    temperature: opts.temperature ?? (conversational ? 0.6 : 0.3),
    max_tokens: opts.maxTokens ?? 1200,
    reasoning_effort: reasoningEffort(),
    stream: true,
  };
  if (opts.jsonSchema) body.response_format = { type: "json_object" };

  const res = await fetchWithTimeout(
    `${baseUrl}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-subscription-key": apiKey },
      body: JSON.stringify(body),
    },
    30_000
  );
  if (!res.ok) throw new Error(`Sarvam error: ${res.status} ${(await res.text()).slice(0, 500)}`);
  if (!res.body) throw new Error("Sarvam returned an empty stream");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let tokensIn = 0;
  let tokensOut = 0;

  const consumeLine = (line: string): string => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return "";
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") return "";
    let json: {
      choices?: { delta?: { content?: unknown }; message?: { content?: unknown }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      model?: string;
    };
    try {
      json = JSON.parse(data);
    } catch {
      return "";
    }
    if (json.usage) {
      tokensIn = json.usage.prompt_tokens ?? tokensIn;
      tokensOut = json.usage.completion_tokens ?? tokensOut;
    }
    if (json.model) model = json.model;
    return deltaText(json.choices?.[0]?.delta?.content ?? json.choices?.[0]?.message?.content);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const delta = consumeLine(line);
        if (delta) {
          text += delta;
          yield delta;
        }
      }
    }
    if (buffer) {
      const delta = consumeLine(buffer);
      if (delta) {
        text += delta;
        yield delta;
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (!text.trim()) throw new Error("Sarvam returned no streamed content");
  return {
    text,
    tokensIn: tokensIn || Math.ceil((opts.systemPrompt.length + opts.userPrompt.length) / 4),
    tokensOut: tokensOut || Math.ceil(text.length / 4),
    model,
  };
}

export class SarvamProvider implements AiProvider {
  readonly name = "sarvam";
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(
    apiKey = process.env.SARVAM_API_KEY ?? process.env.SARVAM_API_SUBSCRIPTION_KEY ?? "",
    baseUrl = process.env.SARVAM_BASE_URL ?? "https://api.sarvam.ai"
  ) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async complete(opts: AiCompletionOptions): Promise<AiCompletionResult> {
    if (!this.apiKey) throw new Error("SARVAM_API_KEY is not configured");

    const started = Date.now();
    const model = resolveModel(opts.task, opts.model);
    const conversational = CONVERSATIONAL_TASKS.has(opts.task);
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: opts.systemPrompt },
        { role: "user", content: opts.userPrompt },
      ],
      temperature: opts.temperature ?? (conversational ? 0.6 : 0.3),
      max_tokens: opts.maxTokens ?? 1200,
      reasoning_effort: reasoningEffort(),
      stream: false,
    };
    if (opts.jsonSchema) body.response_format = { type: "json_object" };

    const res = await fetchWithTimeout(
      `${this.baseUrl}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-subscription-key": this.apiKey,
        },
        body: JSON.stringify(body),
      },
      conversational ? 20_000 : 45_000
    );

    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      throw new Error(`Sarvam error: ${res.status} ${detail}`);
    }

    const data = (await parseJsonSafe(res)) as SarvamChatResponse;
    const text = data.choices?.[0]?.message?.content ?? "";
    if (!text.trim()) {
      const finish = data.choices?.[0]?.finish_reason;
      throw new Error(
        `Sarvam returned no final content${finish ? ` (finish_reason=${finish})` : ""}. ` +
          "Try SARVAM_REASONING_EFFORT=off or a larger maxTokens."
      );
    }
    const json = opts.jsonSchema ? parseJsonWithSchema(text, opts.jsonSchema) : undefined;

    return {
      text,
      json,
      tokensIn: data.usage?.prompt_tokens ?? Math.ceil((opts.systemPrompt.length + opts.userPrompt.length) / 4),
      tokensOut: data.usage?.completion_tokens ?? Math.ceil(text.length / 4),
      latencyMs: Date.now() - started,
      provider: this.name,
      model: data.model ?? model,
    };
  }
}
