import "server-only";

import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { agentsErrorResponse } from "@/lib/agents/admin-shared";
import { assertAgentTaskProject, launchAgentRun, loadAgentContext } from "@/lib/agents/launch";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  isJsonBodyTooLargeError,
  readOptionalBoundedJson,
} from "@/lib/http/bounded-json";
import { storedDeliveryPolicySchema } from "@/lib/runs/delivery-policy";
import { decodeRouteParam } from "@/lib/route-params";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveHelperAgentTaskLaunch } from "@/lib/tasks/launch-intent";
import { replaceInteractiveHelperTaskLaunch } from "@/lib/tasks/launch-replace";
import {
  acceptVersionedInteractiveHelperTaskLaunch,
  acceptsTaskLaunchV2,
  hasTaskLaunchV2Body,
  taskLaunchV2Response,
} from "@/lib/tasks/launch-v2";
import {
  assertInteractiveLaunchOrigin,
  taskLaunchRequestKey,
  taskLaunchErrorResponse,
} from "@/lib/tasks/launch-http";
import { isIsolationLaunchReason } from "@/lib/tasks/launch-reason";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { taskLaunchPlacementSchema, validateV2Placement } from "@/lib/tasks/launch-schema";
import { privateJson } from "@/lib/api/private-json";
import { projectRoutedManualAssignmentRequestSchema } from "@/lib/specialist-assignments/intake-types";
import { submitProjectRoutedManualAssignment } from "@/lib/specialist-assignments/project-routed-manual-intake";

const directBodySchema = z.strictObject({
  taskId: z.string().guid().optional(),
  runnerId: z.string().min(1).max(128).optional(),
  workspace: z.enum(["none", "repo_read", "worktree"]).optional(),
  placement: taskLaunchPlacementSchema.optional(),
});

const reviewedHelperBodySchema = directBodySchema.extend({
  taskId: z.string().guid(),
  deliveryPolicy: storedDeliveryPolicySchema.optional(),
  executionHostId: z.string().min(1).max(128).optional(),
  expectedTaskRevision: z.number().int().nonnegative(),
  expectedSettingsToken: z.string().min(1).max(256),
  replacement: z.strictObject({
    requestId: z.string().guid(),
    expectedStateVersion: z.number().int().positive(),
  }).optional(),
}).superRefine(validateV2Placement);

const bodySchema = z.union([
  directBodySchema,
  reviewedHelperBodySchema,
  projectRoutedManualAssignmentRequestSchema,
]);

type RouteParams = { params: Promise<{ slug: string; agentId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, agentId: rawAgentId } = await params;

  try {
    // Authz-first: authenticate before resolving the slug; project
    // membership is enforced right after the minimal project lookup.
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    const agentId = decodeRouteParam(rawAgentId, "agentId");

    const db = getDb();
    const projectRows = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, slug));
    const project = projectRows[0];

    if (!project) {
      throw new MaisterError("PRECONDITION", `project not found: ${slug}`);
    }

    await requireProjectAction(project.id, "launchRun");

    if (project.archivedAt) {
      throw new MaisterError("PRECONDITION", `project not found: ${slug}`);
    }

    const rawBody = await readOptionalBoundedJson(req, 64 * 1024, {
      requireContentType: false,
    });
    const parsed = bodySchema.safeParse(rawBody);

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `invalid POST body: ${parsed.error.message}`,
      );
    }
    const body: z.infer<typeof bodySchema> = parsed.data;

    if ("schemaVersion" in body) {
      const receipt = await submitProjectRoutedManualAssignment(
        getDb(),
        user.id,
        project.id,
        agentId,
        body,
        await interactiveTaskLaunchPrincipal(),
      );

      if (receipt.projectAdmission?.kind === "accepted")
        wakeAcceptedTaskLaunch(db, receipt.projectAdmission.receipt);

      return privateJson(receipt.assignment, receipt.duplicate ? 200 : 201);
    }

    const input = {
      agentId,
      projectId: project.id,
      userId: user.id,
      taskId: body.taskId ?? null,
      launchOverrideRunnerId: body.runnerId ?? null,
      workspace: body.workspace ?? null,
      placement: body.placement ?? null,
      trigger: { source: "manual" as const },
    };

    if (body.taskId) {
      // Preview-backed submissions can be retries after the attachment changed.
      // Admission verifies live agent eligibility only for a new decision.
      if ("expectedSettingsToken" in body) {
        await assertAgentTaskProject(db, project.id, body.taskId);
        const principal = await interactiveTaskLaunchPrincipal();
        const metadata = {
          taskId: body.taskId,
          agentId,
          ...(body.workspace ? { workspace: body.workspace } : {}),
          expectedTaskRevision: body.expectedTaskRevision,
          expectedSettingsToken: body.expectedSettingsToken,
          ...(body.runnerId ? { runnerId: body.runnerId } : {}),
          ...(body.deliveryPolicy
            ? { deliveryPolicy: body.deliveryPolicy }
            : {}),
          ...(body.executionHostId
            ? { executionHostId: body.executionHostId }
            : {}),
        };
        const requestKey = taskLaunchRequestKey(req);
        const wantsVersioned =
          body.placement !== undefined ||
          hasTaskLaunchV2Body(req) ||
          acceptsTaskLaunchV2(req);

        if (wantsVersioned) {
          const receipt = await acceptVersionedInteractiveHelperTaskLaunch(
            db,
            principal,
            {
              ...metadata,
              ...(body.placement ? { placement: body.placement } : {}),
            },
            requestKey,
            body.replacement,
          );

          return taskLaunchV2Response(
            receipt,
            202,
            `/api/task-launch-intents/${receipt.requestId}`,
          );
        }

        const receipt = body.replacement
          ? await replaceInteractiveHelperTaskLaunch(
              db,
              principal,
              body.replacement.requestId,
              { ...metadata, expectedStateVersion: body.replacement.expectedStateVersion },
              requestKey,
            )
          : await acceptInteractiveHelperAgentTaskLaunch(db, principal, metadata, requestKey);

        wakeAcceptedTaskLaunch(db, receipt);

        return NextResponse.json(receipt, {
          status: 202,
          headers: {
            Location: `/api/task-launch-intents/${receipt.intentId}`,
            "Cache-Control": "no-store",
          },
        });
      }
      const context = await loadAgentContext(db, input);

      if (context.effective.parsed.kind === "code_delivery")
        throw new MaisterError(
          "CONFIG",
          "Read the task launch preview before launching this agent",
          { details: { reason: "launch_request_upgrade_required" } },
        );
    }
    const result = await launchAgentRun(input);

    if ("deduped" in result) {
      throw new MaisterError("CONFLICT", "agent trigger already claimed");
    }
    if ("queued" in result) {
      wakeAcceptedTaskLaunch(db, result.receipt);

      return NextResponse.json(result.receipt, {
        status: 202,
        headers: {
          Location: `/api/task-launch-intents/${result.receipt.intentId}`,
          "Cache-Control": "no-store",
        },
      });
    }

    return NextResponse.json(
      {
        runId: result.runId,
        status: result.status,
        ...(result.queuePosition !== undefined
          ? { queuePosition: result.queuePosition }
          : {}),
        ...(result.queueReason ? { queueReason: result.queueReason } : {}),
      },
      { status: 202 },
    );
  } catch (err) {
    if (err instanceof MaisterError && isJsonBodyTooLargeError(err)) {
      return NextResponse.json(
        {
          code: err.code,
          message: err.message,
          details: { reason: "json_body_too_large" },
        },
        { status: 413 },
      );
    }
    if (err instanceof SyntaxError) {
      return agentsErrorResponse(
        new MaisterError("CONFIG", `invalid JSON body: ${err.message}`),
      );
    }

    if (
      err instanceof MaisterError &&
      typeof err.details?.reason === "string" &&
      (err.details.reason.startsWith("launch_") ||
        err.details.reason === "delivery_policy_inconsistent" ||
        isIsolationLaunchReason(err.details.reason))
    )
      return taskLaunchErrorResponse(err);

    return agentsErrorResponse(err);
  }
}
