import { NextRequest } from "next/server";
import { z } from "zod";
import { errorResponse } from "@/lib/utils";
import { getSession } from "@/lib/auth/session";
import { getTTS } from "@/lib/voice/voice";
import { checkRateLimit, rateLimitKey } from "@/lib/security/rate-limit";

// POST { text, voice?, language?, model?, pace? } -> audio bytes
export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(rateLimitKey(req, "voice:tts"), 30, 60_000);
  if (!rl.allowed) return errorResponse("RATE_LIMITED", "Too many syntheses.", 429);
  const session = await getSession();
  if (!session) return errorResponse("UNAUTHORIZED", "Not signed in.", 401);
  try {
    const { text, voice, language, model, pace } = z
      .object({
        text: z.string().min(1).max(4000),
        voice: z.string().max(100).optional(),
        language: z.string().max(20).optional(),
        model: z.string().max(40).optional(),
        pace: z.number().min(0.3).max(2).optional(),
      })
      .parse(await req.json());
    const tts = getTTS();
    if (tts.name === "passthrough") {
      return errorResponse(
        "VALIDATION_ERROR",
        "Set SARVAM_API_KEY (or ELEVENLABS_API_KEY / OPENAI_API_KEY) for live TTS.",
        400
      );
    }
    const out = await tts.synthesize(text, voice, { language, model, pace });
    console.info(`[voice:tts] provider=${tts.name} chars=${text.length} bytes=${out.audio.length} language=${language ?? "default"}`);
    return new Response(new Uint8Array(out.audio), {
      headers: {
        "Content-Type": out.mimeType,
        "Cache-Control": "private, max-age=3600",
        "X-Voice-Provider": tts.name,
        ...(out.model ? { "X-Voice-Model": out.model } : {}),
      },
    });
  } catch (e) {
    if (e instanceof z.ZodError) return errorResponse("VALIDATION_ERROR", "Invalid input.", 400, e.flatten());
    console.error("[voice:tts] failed", e instanceof Error ? e.message : e);
    return errorResponse("INTERNAL_ERROR", e instanceof Error ? e.message : "Synthesis failed.", 500);
  }
}
