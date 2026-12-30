import "server-only";

import { eq } from "drizzle-orm";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  agentsErrorResponse,
  projectAgentSummary,
} from "@/lib/agents/admin-shared";
import { agentRouteWhenSchema } from "@/lib/agents/definition";
import {
  bindingReviewSchema,
  readBindingImpact,
} from "@/lib/agents/binding-review";
import { attachAgent, reviewedProjectAgents } from "@/lib/agents/project-links";
import {
  requireActiveSession,
  requireProjectAction,
  requireProjectRole,
} from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  agentSelectedSkillPinsSchema,
  agentToolAuthorityOverrideSchema,
  nativeSubagentPolicySchema,
} from "@/lib/agents/capability-controls-schema";
import { deliveryPolicyOverrideSchema } from "@/lib/runs/delivery-policy";
import {
  agentMaxConcurrentRunsSchema,
  agentTaskParticipationSchema,
} from "@/lib/tasks/execution-target-schema";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects } = schemaModule as unknown as Record<string, any>;

const postBodySchema = z
  .object({
    // Package-qualified id `<packageName>:<stem>` (ADR-106 re-key).
    agentId: z
      .string()
      .min(1)
      .max(192)
      .regex(/^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/),
    review: bindingReviewSchema,
    enabled: z.boolean().optional(),
    runnerOverrideId: z.string().min(1).max(128).nullable().optional(),
    taskParticipation: agentTaskParticipationSchema.optional(),
    maxConcurrentRuns: agentMaxConcurrentRunsSchema.optional(),
    routeWhenOverride: agentRouteWhenSchema.nullable().optional(),
    selectedSkillPins: agentSelectedSkillPinsSchema.nullable().optional(),
    toolAuthorityOverride: agentToolAuthorityOverrideSchema
      .nullable()
      .optional(),
    nativeSubagentPolicy: nativeSubagentPolicySchema.optional(),
    deliveryPolicyOverride: deliveryPolicyOverrideSchema.nullable().optional(),
  })
  .strict();

type RouteParams = { params: Promise<{ slug: string }> };

async function resolveProject(slug: string): Promise<Record<string, any>> {
  const db = getDb() as unknown as { select: any };
  const rows = await db.select().from(projects).where(eq(projects.slug, slug));
  const project = rows[0];

  if (!project || project.archivedAt) {
    throw new MaisterError("PRECONDITION", `project not found: ${slug}`);
  }

  return project;
}

export async function GET(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;

  try {
    await requireActiveSession();

    const project = await resolveProject(slug);

    await requireProjectRole(project.id, "member");
    const { user } = await requireProjectAction(project.id, "readRepoFiles");

    const view = await reviewedProjectAgents(project.id, {
      userId: user.id,
      canReadRepoFiles: true,
    });

    return NextResponse.json({
      attached: view.attached.map((row) => ({
        ...row,
        review: view.reviews.get(String(row.agent.id))?.guard,
        agent: projectAgentSummary(row.agent),
      })),
      available: view.available.map((row) => ({
        ...projectAgentSummary(row),
        review: view.reviews.get(String(row.id))?.guard,
      })),
    });
  } catch (err) {
    return agentsErrorResponse(err);
  }
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;

  try {
    await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    const project = await resolveProject(slug);

    await requireProjectAction(project.id, "editSettings");

    const parsed = postBodySchema.safeParse(await readBoundedJson(req, 1_048_576));

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `invalid POST body: ${parsed.error.message}`,
      );
    }

    const target = { projectId: project.id, agentId: parsed.data.agentId };
    const result = await getDb().transaction(async (tx) => {
      const { linkId } = await attachAgent(
        {
          ...target,
          review: parsed.data.review,
          enabled: parsed.data.enabled,
          runnerOverrideId: parsed.data.runnerOverrideId,
          taskParticipation: parsed.data.taskParticipation,
          maxConcurrentRuns: parsed.data.maxConcurrentRuns,
          routeWhenOverride: parsed.data.routeWhenOverride,
          selectedSkillPins: parsed.data.selectedSkillPins,
          toolAuthorityOverride: parsed.data.toolAuthorityOverride,
          nativeSubagentPolicy: parsed.data.nativeSubagentPolicy,
          deliveryPolicyOverride: parsed.data.deliveryPolicyOverride,
        },
        tx,
      );

      return { linkId, review: (await readBindingImpact(tx, target)).guard };
    });

    return NextResponse.json({ ok: true, ...result }, { status: 201 });
  } catch (err) {
    if (err instanceof SyntaxError) {
      return agentsErrorResponse(
        new MaisterError("CONFIG", `invalid JSON body: ${err.message}`),
      );
    }

    return agentsErrorResponse(err);
  }
}
