import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { P } from "@/lib/db/json";
import { errorResponse } from "@/lib/utils";
import { streamAi } from "@/lib/ai/stream";
import { buildInterviewerSystemPrompt } from "@/lib/ai/prompts/interviewer";
import { getSession, getMembership } from "@/lib/auth/session";
import { can } from "@/lib/auth/rbac";
import { checkRateLimit, rateLimitKey } from "@/lib/security/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/v1/interviews/sessions/[sid]/message/stream
// Server-Sent Events: token deltas first, then a final `done` event.
export async function POST(req: NextRequest, { params }: { params: { sid: string } }) {
  try {
    const rl = await checkRateLimit(rateLimitKey(req, `interview-stream:${params.sid}`), 20, 60_000);
    if (!rl.allowed) return errorResponse("RATE_LIMITED", "Too many messages. Slow down.", 429);

    const session = await getSession();
    if (!session) return errorResponse("UNAUTHORIZED", "Sign in to continue the interview.", 401);

    const { message } = z.object({ message: z.string().min(1).max(5000) }).parse(await req.json());
    const sessionRow = await prisma.interviewSession.findUnique({
      where: { id: params.sid },
      include: { interview: true, transcripts: { orderBy: { createdAt: "asc" }, take: 30 } },
    });
    if (!sessionRow) return errorResponse("NOT_FOUND", "Session not found.", 404);

    let authorized = false;
    const membership = await getMembership(session.sub, sessionRow.interview.organizationId).catch(() => null);
    if (membership && (can(membership.role, "interviews:manage") || can(membership.role, "interviews:conduct") || can(membership.role, "candidates:view"))) {
      authorized = true;
    }
    if (!authorized && sessionRow.candidateId) {
      const cand = await prisma.candidate.findUnique({ where: { id: sessionRow.candidateId }, select: { email: true } }).catch(() => null);
      if (cand && cand.email.toLowerCase() === session.email.toLowerCase()) authorized = true;
    }
    if (!authorized) return errorResponse("FORBIDDEN", "Not authorized for this session.", 403);
    if (sessionRow.status !== "in_progress") return errorResponse("CONFLICT", "Session is not active.", 409);

    await prisma.interviewTranscript.create({ data: { sessionId: sessionRow.id, speaker: "candidate", message } });

    const history = sessionRow.transcripts.map((t) => `${t.speaker.toUpperCase()}: ${t.message}`).join("\n");
    const criteria = P<string[]>(sessionRow.interview.criteria, []).join(", ");
    const interviewerName = sessionRow.interview.interviewerName?.trim() || null;
    const systemPrompt = buildInterviewerSystemPrompt({
      persona: sessionRow.interview.persona,
      interviewerName,
    });
    const userPrompt = `Role: ${sessionRow.interview.title}. Criteria: ${criteria}.\n\nConversation so far:\n${history.slice(-3000)}\nCANDIDATE: ${message}\n\nAsk ONE adaptive follow-up (probe vague claims, ask for specifics/metrics).`;
    const organizationId = sessionRow.interview.organizationId;

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            return true;
          } catch {
            return false;
          }
        };

        let full = "";
        try {
          send("start", { interviewerName });
          const gen = streamAi({
            task: "interview_reply",
            systemPrompt,
            userPrompt,
            organizationId,
            temperature: 0.6,
          });

          let next = await gen.next();
          while (!next.done) {
            full += next.value;
            if (!send("token", { delta: next.value })) return;
            next = await gen.next();
          }

          const result = next.value;
          const reply = full.trim() || result.text.trim();
          if (reply) {
            await prisma.interviewTranscript.create({ data: { sessionId: sessionRow.id, speaker: "ai", message: reply } });
          }
          send("done", {
            reply,
            provider: result.provider,
            model: result.model,
            interviewerName,
          });
        } catch (e) {
          const messageText = e instanceof Error ? e.message : "AI stream failed";
          if (full.trim()) {
            await prisma.interviewTranscript.create({ data: { sessionId: sessionRow.id, speaker: "ai", message: full.trim() } }).catch(() => undefined);
          }
          send("error", { message: messageText, partial: full });
        } finally {
          try { controller.close(); } catch { /* client already closed */ }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (e) {
    if (e instanceof z.ZodError) return errorResponse("VALIDATION_ERROR", "Message is required.", 400, e.flatten());
    return errorResponse("INTERNAL_ERROR", e instanceof Error ? e.message : "Failed.", 500);
  }
}
