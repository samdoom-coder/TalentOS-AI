import { NextRequest } from "next/server";
import { SignJWT } from "jose";
import { z } from "zod";
import { errorResponse, successResponse } from "@/lib/utils";
import { getSession } from "@/lib/auth/session";
import { getAuthSecret } from "@/lib/auth/jwt";
import { checkRateLimit, rateLimitKey } from "@/lib/security/rate-limit";

/**
 * Mints a 5-minute token for the realtime STT WebSocket proxy. The Sarvam key
 * never reaches the browser. If VOICE_REALTIME_WS_URL is unset, the client
 * falls back to the REST MediaRecorder flow.
 */
export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(rateLimitKey(req, "voice:realtime-token"), 30, 60_000);
  if (!rl.allowed) return errorResponse("RATE_LIMITED", "Too many voice token requests.", 429);

  const session = await getSession();
  if (!session) return errorResponse("UNAUTHORIZED", "Sign in to start a voice interview.", 401);

  const url = process.env.VOICE_REALTIME_WS_URL?.trim() ?? "";
  if (!url) {
    return errorResponse("NOT_CONFIGURED", "Realtime voice is not configured. Set VOICE_REALTIME_WS_URL.", 503);
  }

  try {
    const { sessionId } = z
      .object({ sessionId: z.string().max(100).optional() })
      .parse(await req.json().catch(() => ({})));

    const token = await new SignJWT({
      sub: session.sub,
      email: session.email,
      scope: "voice:realtime",
      sessionId: sessionId ?? null,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("talentos")
      .setAudience("voice-realtime")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(getAuthSecret());

    return successResponse({ token, url, expiresIn: 300 });
  } catch (e) {
    if (e instanceof z.ZodError) return errorResponse("VALIDATION_ERROR", "Invalid token request.", 400, e.flatten());
    return errorResponse("INTERNAL_ERROR", e instanceof Error ? e.message : "Could not mint voice token.", 500);
  }
}
