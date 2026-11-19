import { NextRequest } from "next/server";
import { errorResponse, successResponse } from "@/lib/utils";
import { getSession } from "@/lib/auth/session";
import { getSTT } from "@/lib/voice/voice";
import { checkRateLimit, rateLimitKey } from "@/lib/security/rate-limit";

function parseKeyterms(raw: FormDataEntryValue | null): string[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean).slice(0, 50);
  } catch {
    // fall through to comma-separated form
  }
  return raw.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
}

// POST multipart { audio: File, language?: string, keyterms?: string }
// -> { text, confidence, language, provider }
export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(rateLimitKey(req, "voice:stt"), 30, 60_000);
  if (!rl.allowed) return errorResponse("RATE_LIMITED", "Too many transcriptions.", 429);
  const session = await getSession();
  if (!session) return errorResponse("UNAUTHORIZED", "Not signed in.", 401);
  try {
    const form = await req.formData();
    const f = form.get("audio");
    if (!(f instanceof File) || !f.size) return errorResponse("VALIDATION_ERROR", "audio file required.", 400);
    if (f.size > 15 * 1024 * 1024) return errorResponse("VALIDATION_ERROR", "Audio under 15MB.", 400);
    const languageRaw = form.get("language");
    const language = typeof languageRaw === "string" && languageRaw.trim() ? languageRaw.trim() : undefined;
    const keyterms = parseKeyterms(form.get("keyterms"));
    const buf = Buffer.from(await f.arrayBuffer());
    const stt = getSTT();
    if (stt.name === "passthrough") {
      return successResponse({
        text: "",
        provider: "passthrough",
        note: "Set SARVAM_API_KEY (or OPENAI_API_KEY / DEEPGRAM_API_KEY) for live STT.",
      });
    }
    const out = await stt.transcribe(buf, f.type || "audio/webm", { language, keyterms });
    console.info(`[voice:stt] provider=${stt.name} bytes=${buf.length} mime=${f.type || "audio/webm"} chars=${out.text.length}`);
    return successResponse({
      text: out.text,
      confidence: out.confidence,
      language: out.language,
      provider: stt.name,
    });
  } catch (e) {
    console.error("[voice:stt] failed", e instanceof Error ? e.message : e);
    return errorResponse("INTERNAL_ERROR", e instanceof Error ? e.message : "Transcription failed.", 500);
  }
}
