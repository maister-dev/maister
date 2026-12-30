import "server-only";

import { eq } from "drizzle-orm";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  withSessionAgentHistory,
  getAgentActivityDetail,
  agentActivityErrorResponse,
} from "@/lib/agents/activity-access";
import { bindingReviewSchema } from "@/lib/agents/binding-review";
import { contextRepoSchema } from "@/lib/config.schema";
import { agentsErrorResponse } from "@/lib/agents/admin-shared";
import {
  agentSelectedSkillPinsSchema,
  agentToolAuthorityOverrideSchema,
  nativeSubagentPolicySchema,
} from "@/lib/agents/capability-controls-schema";
import { deliveryPolicyOverrideSchema } from "@/lib/runs/delivery-policy";
import { agentRouteWhenSchema } from "@/lib/agents/definition";
import { agentEventMatchFiltersSchema } from "@/lib/agents/event-match";
import {
  additionalMcpRefsSchema,
  promptOverrideSchema,
} from "@/lib/agents/project-instance-profile";
import { detachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { decodeRouteParam } from "@/lib/route-params";
import {
  agentMaxConcurrentRunsSchema,
  agentTaskParticipationSchema,
} from "@/lib/tasks/execution-target-schema";
import { wakeTaskLaunchQueue } from "@/lib/tasks/launch-wake";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects } = schemaModule as unknown as Record<string, any>;

const scheduleSchema = z
  .object({
    id: z.string().guid().optional(),
    triggerType: z.enum(["cron", "event", "mention"]),
    cronExpr: z.string().min(1).max(255).optional(),
    timezone: z.string().min(1).max(64).optional(),
    eventKinds: z.array(z.string().min(1)).max(32).optional(),
    eventFilters: agentEventMatchFiltersSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    requestAtLaunch: z.string().nullable().optional(),
    reviewForAssignments: z.boolean().optional(),
    shareEventContext: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.triggerType !== "event" && value.eventFilters !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["eventFilters"],
        message: "eventFilters is only supported on event schedules",
      });
    }
  });

// (ADR-106) Instance runner-policy override — the AgentRunnerPolicy projection
// ({autoApply, onBudgetBreach}); explicit null at the wrapping field clears it.
const executionPolicyOverrideSchema = z
  .object({
    autoApply: z.enum(["off", "permissions", "full"]).optional(),
    onBudgetBreach: z
      .enum(["escalate", "terminate", "terminate_restorable"])
      .optional(),
  })
  .strict();

const patchBodySchema = z
  .object({
    review: bindingReviewSchema,
    enabled: z.boolean().optional(),
    runnerOverrideId: z.string().min(1).max(128).nullable().optional(),
    // (ADR-106) Per-instance overrides; explicit null clears → fall back to the
    // agent `recommended`.
    branchBase: z.string().min(1).max(255).nullable().optional(),
    executionPolicyOverride: executionPolicyOverrideSchema
      .nullable()
      .optional(),
    // (ADR-111) Per-instance config values keyed by declared param key. SET =
    // an object; CLEAR = explicit null → falls back to the declared defaults.
    configValues: z.record(z.string(), z.unknown()).nullable().optional(),
    // ADR-122 (T5.3): per-link Project Brain axes — read gates memory_recall,
    // write gates memory_retain (separate axis). Both default false.
    canReadBrain: z.boolean().optional(),
    canWriteBrain: z.boolean().optional(),
    // ADR-152: per-link agent-memory axis — a SEPARATE store from Brain.
    memoryEnabled: z.boolean().optional(),
    memoryWritePolicy: z.enum(["auto", "review"]).optional(),
    // ADR-156: per-link cross-project reach grant. Rides THIS aggregating
    // PATCH — and therefore the same transaction and the same
    // `schedulesRevision` CAS predicate — so a stale editor cannot re-grant
    // reach off a view that has since changed.
    crossProjectReach: z.boolean().optional(),
    // ADR-255 (P5): explicit opt-in for direct task assignment (`off | manual | automatic`).
    taskParticipation: agentTaskParticipationSchema.optional(),
    // ADR-255 (P2): optional positive integer cap on concurrent sessions;
    // explicit null clears to inherit the agent pool cap.
    maxConcurrentRuns: agentMaxConcurrentRunsSchema.optional(),
    // ADR-255 (P4/DAR-01): nullable per-project routing guidance replacement;
    // explicit null restores package definition `route_when`.
    routeWhenOverride: agentRouteWhenSchema.nullable().optional(),
    // ADR-255 (P6): sparse per-attachment capability controls.
    selectedSkillPins: agentSelectedSkillPinsSchema.nullable().optional(),
    toolAuthorityOverride: agentToolAuthorityOverrideSchema
      .nullable()
      .optional(),
    nativeSubagentPolicy: nativeSubagentPolicySchema.optional(),
    deliveryPolicyOverride: deliveryPolicyOverrideSchema.nullable().optional(),
    expectedLinkRevision: z.number().int().min(1).optional(),
    // ADR-157: read-only sibling repos this attachment's runs may read.
    // Nullable so an operator can CLEAR the declaration; absent leaves it.
    contextRepos: z.array(contextRepoSchema).max(8).nullable().optional(),
    expectedInstallId: z.string().min(1).max(256).optional(),
    promptOverride: promptOverrideSchema.nullable().optional(),
    additionalMcpRefs: additionalMcpRefsSchema.optional(),
    schedules: z.array(scheduleSchema).max(16).optional(),
    schedulesRevision: z.number().int().min(1).optional(),
  })
  .strict()
  .refine(
    (body) => {
      const hasProfileWrite =
        body.promptOverride !== undefined ||
        body.additionalMcpRefs !== undefined;
      const hasCapabilityWrite =
        body.selectedSkillPins !== undefined ||
        body.toolAuthorityOverride !== undefined ||
        body.nativeSubagentPolicy !== undefined;

      if (hasProfileWrite) {
        return (
          body.expectedInstallId !== undefined &&
          body.schedulesRevision !== undefined
        );
      }

      return body.expectedInstallId === undefined || hasCapabilityWrite;
    },
    {
      message: "profile edits require expectedInstallId and schedulesRevision",
    },
  )
  .refine(
    (body) =>
      Object.keys(body).some(
        (k) =>
          k !== "review" &&
          k !== "schedulesRevision" &&
          k !== "expectedLinkRevision" &&
          k !== "expectedInstallId",
      ),
    {
      message: "at least one field is required",
    },
  )
  .refine(
    (body) =>
      body.schedules === undefined || body.schedulesRevision !== undefined,
    { message: "schedulesRevision is required when schedules are replaced" },
  );

type RouteParams = { params: Promise<{ slug: string; agentId: string }> };

async function resolveProject(slug: string): Promise<Record<string, any>> {
  const db = getDb() as unknown as { select: any };
  const rows = await db.select().from(projects).where(eq(projects.slug, slug));
  const project = rows[0];

  if (!project || project.archivedAt) {
    throw new MaisterError("PRECONDITION", `project not found: ${slug}`);
  }

  return project;
}

// A missing attachment is a 404 on this surface (spec contract) — the
// generic mapper would turn the service's PRECONDITION into 409.
function notAttachedTo404(err: unknown): NextResponse | null {
  if (isMaisterError(err) && err.message.includes("is not attached")) {
    return NextResponse.json(
      { code: "PRECONDITION", message: err.message },
      { status: 404 },
    );
  }

  return null;
}

export async function GET(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const { slug, agentId } = await params;
    return await withSessionAgentHistory(slug, agentId, async (access) => {
      return NextResponse.json(await getAgentActivityDetail(access));
    });
  } catch (error) {
    return agentActivityErrorResponse(error);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, agentId: rawAgentId } = await params;

  try {
    const actor = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    const agentId = decodeRouteParam(rawAgentId, "agentId");

    const project = await resolveProject(slug);

    await requireProjectAction(project.id, "editSettings");

    const parsed = patchBodySchema.safeParse(await readBoundedJson(req, 1_048_576));

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `invalid PATCH body: ${parsed.error.message}`,
      );
    }

    // Wire field `configValues` maps to the service/column key `config`
    // (ADR-111); `undefined` stays untouched, explicit null clears.
    const { configValues, review, ...rest } = parsed.data;

    await updateAgentLink({
      projectId: project.id,
      agentId,
      actorUserId: actor.id,
      review,
      patch: {
        ...rest,
        ...(configValues !== undefined ? { config: configValues } : {}),
      },
    });
    if (rest.maxConcurrentRuns !== undefined) {
      wakeTaskLaunchQueue(getDb());
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof SyntaxError) {
      return agentsErrorResponse(
        new MaisterError("CONFIG", `invalid JSON body: ${err.message}`),
      );
    }

    return notAttachedTo404(err) ?? agentsErrorResponse(err);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, agentId: rawAgentId } = await params;

  try {
    const actor = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    const agentId = decodeRouteParam(rawAgentId, "agentId");

    const project = await resolveProject(slug);

    await requireProjectAction(project.id, "editSettings");

    const parsed = z
      .strictObject({
        review: bindingReviewSchema,
        clearAssignedTasks: z.boolean().optional(),
      })
      .safeParse(await readBoundedJson(req, 262_144));

    if (!parsed.success)
      throw new MaisterError("CONFIG", "Missing or invalid binding review");
    await detachAgent({
      projectId: project.id,
      agentId,
      review: parsed.data.review,
      ...(parsed.data.clearAssignedTasks !== undefined
        ? {
            clearAssignedTasks: parsed.data.clearAssignedTasks,
            actorUserId: actor.id,
          }
        : {}),
    });

    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return notAttachedTo404(err) ?? agentsErrorResponse(err);
  }
}
