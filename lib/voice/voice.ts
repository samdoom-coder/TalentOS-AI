// Voice seams: STTProvider / TTSProvider / LLMProvider. Browser captures audio
// via MediaRecorder/getUserMedia; server exchanges transcripts. No hard dependency
// on any vendor — configure per deployment.
//
// Supported providers:
//   STT: Sarvam Saaras (SARVAM_API_KEY) > OpenAI Whisper > Deepgram
//   TTS: Sarvam Bulbul (SARVAM_API_KEY) > ElevenLabs > OpenAI
// Override the auto-selection with VOICE_STT_PROVIDER / VOICE_TTS_PROVIDER
// (values: sarvam | openai | deepgram | elevenlabs | passthrough).
//
// Sarvam docs:
//   STT REST: https://docs.sarvam.ai/api-reference/speech-to-text/transcribe
//   TTS REST: https://docs.sarvam.ai/api-reference/text-to-speech/convert

import { fetchWithTimeout } from "@/lib/security/fetch";

export interface SttOptions {
  /** BCP-47 language code, or "auto" to let Sarvam detect it. */
  language?: string;
  /** Optional domain terms to bias recognition (Sarvam saaras:v4 only). */
  keyterms?: string[];
}

export interface TtsOptions {
  /** BCP-47 language code (Sarvam requires a concrete language, e.g. en-IN). */
  language?: string;
  /** Override the provider model for this call. */
  model?: string;
  /** Speaking rate (Sarvam: 0.5–2.0). */
  pace?: number;
}

export interface STTProvider {
  readonly name: string;
  transcribe(audio: Buffer, mimeType: string, opts?: SttOptions): Promise<{ text: string; confidence?: number; language?: string }>;
}

export interface TTSProvider {
  readonly name: string;
  synthesize(text: string, voice?: string, opts?: TtsOptions): Promise<{ audio: Buffer; mimeType: string; model?: string }>;
}

export class PassthroughSTT implements STTProvider {
  readonly name = "passthrough";
  async transcribe(_audio: Buffer) {
    return { text: "", confidence: 0 };
  }
}

export class PassthroughTTS implements TTSProvider {
  readonly name = "passthrough";
  async synthesize(_text: string) {
    return { audio: Buffer.from(""), mimeType: "audio/mp3" };
  }
}

function sarvamKey(): string {
  return process.env.SARVAM_API_KEY ?? process.env.SARVAM_API_SUBSCRIPTION_KEY ?? "";
}

function sarvamBaseUrl(): string {
  return (process.env.SARVAM_BASE_URL ?? "https://api.sarvam.ai").replace(/\/+$/, "");
}

function errorDetail(status: number, body: string, provider: string): Error {
  return new Error(`${provider} ${status}: ${body.slice(0, 500)}`);
}

// ---------------------------------------------------------------------------
// Sarvam
// ---------------------------------------------------------------------------

function normalizeAudioMime(mimeType: string): { mime: string; ext: string } {
  // MediaRecorder reports "audio/webm;codecs=opus". Sarvam's file-type
  // allowlist matches the base MIME exactly, so strip codec parameters.
  const mime = (mimeType || "audio/webm").split(";")[0].trim().toLowerCase();
  if (mime.includes("wav")) return { mime, ext: "wav" };
  if (mime.includes("mpeg") || mime.includes("mp3")) return { mime, ext: "mp3" };
  if (mime.includes("mp4") || mime.includes("m4a")) return { mime, ext: "m4a" };
  if (mime.includes("ogg") || mime.includes("opus")) return { mime: "audio/ogg", ext: "ogg" };
  if (mime.includes("aac")) return { mime, ext: "aac" };
  if (mime.includes("flac")) return { mime, ext: "flac" };
  if (mime.includes("webm")) return { mime, ext: "webm" };
  return { mime: "audio/webm", ext: "webm" };
}

class SarvamSTT implements STTProvider {
  readonly name = "sarvam";
  async transcribe(audio: Buffer, mimeType: string, opts?: SttOptions) {
    const key = sarvamKey();
    if (!key) throw new Error("SARVAM_API_KEY is not configured");

    const model = process.env.SARVAM_STT_MODEL?.trim() || "saaras:v4";
    const requested = (opts?.language ?? process.env.SARVAM_STT_LANGUAGE ?? "unknown").trim();
    const language = !requested || requested === "auto" ? "unknown" : requested;
    const { mime, ext } = normalizeAudioMime(mimeType);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), `audio.${ext}`);
    form.append("model", model);
    form.append("language_code", language);
    form.append("mode", process.env.SARVAM_STT_MODE?.trim() || "transcribe");
    if (opts?.keyterms?.length) form.append("keyterms", JSON.stringify(opts.keyterms.slice(0, 50)));

    const res = await fetchWithTimeout(
      `${sarvamBaseUrl()}/speech-to-text`,
      {
        method: "POST",
        headers: { "api-subscription-key": key },
        body: form,
      },
      45_000
    );
    if (!res.ok) throw errorDetail(res.status, await res.text(), "Sarvam STT");

    const data = (await res.json()) as {
      transcript?: string;
      language_code?: string | null;
      language_probability?: number | null;
    };
    return {
      text: data.transcript ?? "",
      confidence: data.language_probability ?? undefined,
      language: data.language_code ?? undefined,
    };
  }
}

function defaultSarvamSpeaker(model: string): string {
  if (model.startsWith("bulbul:v4")) return "shubh_enhi_ads";
  if (model.startsWith("bulbul:v2")) return "anushka";
  return "shubh";
}

function clampForTts(text: string, max = 2500): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const boundary = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "), cut.lastIndexOf("\n"));
  return boundary > max * 0.5 ? cut.slice(0, boundary + 1) : cut;
}

class SarvamTTS implements TTSProvider {
  readonly name = "sarvam";
  async synthesize(text: string, voice?: string, opts?: TtsOptions) {
    const key = sarvamKey();
    if (!key) throw new Error("SARVAM_API_KEY is not configured");

    const model = opts?.model?.trim() || process.env.SARVAM_TTS_MODEL?.trim() || "bulbul:v3";
    const rawLanguage = (opts?.language ?? process.env.SARVAM_TTS_LANGUAGE ?? "en-IN").trim();
    const language = !rawLanguage || rawLanguage === "auto" || rawLanguage === "unknown" ? "en-IN" : rawLanguage;
    const speaker = ((voice ?? process.env.SARVAM_TTS_SPEAKER ?? defaultSarvamSpeaker(model)) || "").trim().toLowerCase();
    const codec = process.env.SARVAM_TTS_CODEC?.trim() || "wav";

    const res = await fetchWithTimeout(
      `${sarvamBaseUrl()}/text-to-speech`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-subscription-key": key,
        },
        body: JSON.stringify({
          text: clampForTts(text),
          language_code: language,
          speaker,
          model,
          pace: opts?.pace ?? Number(process.env.SARVAM_TTS_PACE ?? 1),
          output_audio_codec: codec,
          speech_sample_rate: Number(process.env.SARVAM_TTS_SAMPLE_RATE ?? 22050),
        }),
      },
      45_000
    );
    if (!res.ok) throw errorDetail(res.status, await res.text(), "Sarvam TTS");

    const data = (await res.json()) as { audios?: string[] };
    const base64 = (data.audios ?? []).join("");
    if (!base64) throw new Error("Sarvam TTS returned no audio");
    const mimeType = codec === "mp3" ? "audio/mp3" : codec === "aac" ? "audio/aac" : codec === "flac" ? "audio/flac" : "audio/wav";
    return { audio: Buffer.from(base64, "base64"), mimeType, model };
  }
}

// ---------------------------------------------------------------------------
// Existing providers
// ---------------------------------------------------------------------------

class OpenAIWhisperSTT implements STTProvider {
  readonly name = "openai-whisper";
  async transcribe(audio: Buffer, mimeType: string) {
    const key = process.env.OPENAI_API_KEY as string;
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: mimeType || "audio/webm" }), "audio.webm");
    form.append("model", process.env.OPENAI_STT_MODEL ?? "whisper-1");
    const res = await fetchWithTimeout("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form as unknown as BodyInit,
    }, 30000);
    if (!res.ok) throw new Error(`whisper ${res.status}`);
    const data = await res.json() as { text?: string };
    return { text: data.text ?? "", confidence: 0.9 };
  }
}

class DeepgramSTT implements STTProvider {
  readonly name = "deepgram";
  async transcribe(audio: Buffer, mimeType: string) {
    const key = process.env.DEEPGRAM_API_KEY as string;
    const res = await fetchWithTimeout("https://api.deepgram.com/v1/listen?model=nova-2", {
      method: "POST",
      headers: { Authorization: `Token ${key}`, "Content-Type": mimeType || "audio/webm" },
      body: audio as unknown as BodyInit,
    }, 30000);
    if (!res.ok) throw new Error(`deepgram ${res.status}`);
    const data = await res.json() as { results?: { channels?: { alternatives?: { transcript?: string; confidence?: number }[] }[] } };
    const alt = data.results?.channels?.[0]?.alternatives?.[0];
    return { text: alt?.transcript ?? "", confidence: alt?.confidence ?? 0.8 };
  }
}

class OpenAITTS implements TTSProvider {
  readonly name = "openai-tts";
  async synthesize(text: string, voice?: string) {
    const key = process.env.OPENAI_API_KEY as string;
    const res = await fetchWithTimeout("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "tts-1", voice: voice ?? "alloy", input: text.slice(0, 4000) }),
    }, 30000);
    if (!res.ok) throw new Error(`tts ${res.status}`);
    return { audio: Buffer.from(await res.arrayBuffer()), mimeType: "audio/mp3" };
  }
}

class ElevenLabsTTS implements TTSProvider {
  readonly name = "elevenlabs";
  async synthesize(text: string, voice?: string) {
    const key = process.env.ELEVENLABS_API_KEY as string;
    const id = voice ?? process.env.ELEVENLABS_VOICE_ID ?? "21m00Tcm4TlvDq8ikWAM";
    const res = await fetchWithTimeout(`https://api.elevenlabs.io/v1/text-to-speech/${id}`, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ text: text.slice(0, 4000), model_id: "eleven_monolingual_v1" }),
    }, 30000);
    if (!res.ok) throw new Error(`elevenlabs ${res.status}`);
    return { audio: Buffer.from(await res.arrayBuffer()), mimeType: "audio/mp3" };
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export function getSTT(): STTProvider {
  const explicit = (process.env.VOICE_STT_PROVIDER ?? "").trim().toLowerCase();
  if (explicit === "sarvam") return new SarvamSTT();
  if (explicit === "openai") return new OpenAIWhisperSTT();
  if (explicit === "deepgram") return new DeepgramSTT();
  if (explicit === "passthrough") return new PassthroughSTT();

  if (sarvamKey()) return new SarvamSTT();
  if (process.env.OPENAI_API_KEY) return new OpenAIWhisperSTT();
  if (process.env.DEEPGRAM_API_KEY) return new DeepgramSTT();
  return new PassthroughSTT();
}

export function getTTS(): TTSProvider {
  const explicit = (process.env.VOICE_TTS_PROVIDER ?? "").trim().toLowerCase();
  if (explicit === "sarvam") return new SarvamTTS();
  if (explicit === "elevenlabs") return new ElevenLabsTTS();
  if (explicit === "openai") return new OpenAITTS();
  if (explicit === "passthrough") return new PassthroughTTS();

  if (sarvamKey()) return new SarvamTTS();
  if (process.env.ELEVENLABS_API_KEY) return new ElevenLabsTTS();
  if (process.env.OPENAI_API_KEY) return new OpenAITTS();
  return new PassthroughTTS();
}

/** Non-network status used by the UI to show which voice stack is active. */
export function voiceProviderNames(): { stt: string; tts: string } {
  return { stt: getSTT().name, tts: getTTS().name };
}
