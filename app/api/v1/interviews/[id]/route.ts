import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { errorResponse, successResponse } from "@/lib/utils";
import { requireOrgAccess } from "@/lib/auth/session";
import { can } from "@/lib/auth/rbac";
import { interviewUpdateSchema } from "@/lib/validations";
import { audit } from "@/lib/audit/audit";

export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const i = await prisma.interview.findUnique({
    where: { id: params.id },
    include: { questions: { orderBy: { sortOrder: "asc" } }, sessions: { orderBy: { createdAt: "desc" }, take: 20, include: { evaluations: true } } },
  });
  if (!i) return errorResponse("NOT_FOUND", "Interview could not be found.", 404);
  // Interview configs + other candidates' sessions are recruiter-only.
  try {
    const { membership } = await requireOrgAccess(i.organizationId);
    if (!can(membership.role, "candidates:view")) return errorResponse("FORBIDDEN", "No access.", 403);
  } catch (e) {
    const status = (e as Error & { status?: number }).status ?? 401;
    return errorResponse(status === 403 ? "FORBIDDEN" : "UNAUTHORIZED", "Not authorized.", status);
  }
  return successResponse(i);
}

export async function PATCH(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const existing = await prisma.interview.findUnique({ where: { id: params.id }, select: { id: true, organizationId: true } });
    if (!existing) return errorResponse("NOT_FOUND", "Interview could not be found.", 404);
    const { membership, session } = await requireOrgAccess(existing.organizationId);
    if (!can(membership.role, "interviews:manage")) return errorResponse("FORBIDDEN", "Cannot manage interviews.", 403);

    const input = interviewUpdateSchema.parse(await req.json());
    const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
    const updated = await prisma.interview.update({
      where: { id: existing.id },
      data: {
        title: input.title?.trim(),
        mode: input.mode,
        durationMin: input.durationMin,
        difficulty: input.difficulty,
        status: input.status,
        interviewerName: text(input.interviewerName),
        persona: text(input.persona),
        voiceLanguage: text(input.voiceLanguage),
        voiceSpeaker: text(input.voiceSpeaker),
      },
    });
    await audit({
      organizationId: existing.organizationId,
      actorId: session.sub,
      action: "interview.updated",
      resource: "interview",
      resourceId: existing.id,
    });
    return successResponse(updated);
  } catch (e) {
    if (e instanceof z.ZodError) return errorResponse("VALIDATION_ERROR", "Invalid interview update.", 400, e.flatten());
    const status = (e as Error & { status?: number }).status ?? 500;
    return errorResponse("INTERNAL_ERROR", e instanceof Error ? e.message : "Update failed.", status);
  }
}
