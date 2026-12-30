import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";

import { and, eq, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  agentEventMatchFiltersSchema,
  evaluateAgentEventFilter,
} from "@/lib/agents/event-match";
import { readBoundedStreamBytes } from "@/lib/auth/http-body";
import { getDb } from "@/lib/db/client";
import {
  agents,
  agentProjectLinks,
  agentSchedules,
  flows,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { resolveFlowRef } from "@/lib/flows/resolve-flow-ref";
import { assertAttachmentEligibleForTaskAssignment } from "@/lib/tasks/execution-target";
import { postBodySchema } from "@/lib/tasks/external-create-schema";
import { handleExt, httpStatusForExtError } from "@/lib/tokens/ext-handler";
import {
  assertExplicitTaskTargetAuthority,
  lockPublicProjectAuthority,
} from "@/lib/tokens/public-project-authority";
import { tokenHasExactScope } from "@/lib/tokens/scopes";
import { socialActorForToken } from "@/lib/tokens/verify";

async function visibleRules(
  tx: Db,
  actor: TokenActor,
  projectId: string,
  flowId: string | null,
): Promise<string[]> {
  const kind = actor.publicCredential;

  if (
    !kind ||
    kind === "S" ||
    !tokenHasExactScope(actor.scopes, "schedules:read")
  )
    return [];
  try {
    await lockPublicProjectAuthority(
      tx,
      { kind, tokenId: actor.tokenId, ownerUserId: actor.ownerUserId },
      projectId,
      ["tasks:create", "schedules:read"],
      ["createTask", "editSettings"],
      { exactScopes: ["schedules:read"], purpose: "preview" },
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") return [];
    throw error;
  }
  const [flow] = flowId
    ? await tx
        .select({ ref: flows.flowRefId })
        .from(flows)
        .where(and(eq(flows.projectId, projectId), eq(flows.id, flowId)))
    : [];
  const candidates = await tx
    .select({ id: agentSchedules.id, rule: agentSchedules.eventMatch })
    .from(agentSchedules)
    .innerJoin(agents, eq(agents.id, agentSchedules.agentId))
    .innerJoin(
      agentProjectLinks,
      and(
        eq(agentProjectLinks.agentId, agents.id),
        eq(agentProjectLinks.projectId, agentSchedules.projectId),
      ),
    )
    .where(
      and(
        eq(agentSchedules.projectId, projectId),
        eq(agentSchedules.enabled, true),
        eq(agentSchedules.triggerType, "event"),
        eq(agents.enabled, true),
        isNull(agents.quarantinedAt),
        eq(agentProjectLinks.enabled, true),
        sql`${agentSchedules.eventMatch}->'kinds' ? 'task.created'`,
      ),
    )
    .orderBy(agentSchedules.id)
    .limit(100);

  return candidates.flatMap(({ id, rule }) => {
    const parsed = agentEventMatchFiltersSchema
      .optional()
      .safeParse(rule?.filters);

    if (
      !parsed.success ||
      !Array.isArray(rule?.kinds) ||
      !rule.kinds.includes("task.created")
    )
      return [];

    return evaluateAgentEventFilter(parsed.data, {
      kind: "task.created",
      flowId,
      flowAliases: flow ? [flow.ref] : [],
      actorType: socialActorForToken(actor).type,
      taskStatus: "Backlog",
    }).matched
      ? [id]
      : [];
  });
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "tasks:create",
      publicCredentials: ["P", "U", "S"],
      method: "POST",
      endpoint: "POST /api/v1/ext/projects/[slug]/tasks/creation-preview",
      db,
    },
    async ({ actor, projectId }) => {
      const invalid = (status: number, message: string) =>
        NextResponse.json({ code: "CONFIG", message }, { status });

      if (
        req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
      )
        return invalid(415, "Expected application/json");
      const bytes = await readBoundedStreamBytes(req.body, 262144);

      if (!bytes) return invalid(413, "Task preview exceeds 256 KiB");
      let input: unknown;

      try {
        input = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError))
          throw error;

        return invalid(422, "Invalid JSON");
      }
      const parsed = postBodySchema.safeParse(input);

      if (!parsed.success || !parsed.data.prompt)
        return invalid(422, "Supply a task title and prompt");

      try {
        const result = await db.transaction(async (tx: Db) => {
          let resolvedFlowId: string | null = null;

          if (parsed.data.executionTarget !== undefined) {
            await assertExplicitTaskTargetAuthority(
              tx,
              actor,
              projectId,
              "tasks:create",
              "createTask",
              "preview",
            );
            if (parsed.data.executionTarget.kind === "agent") {
              await assertAttachmentEligibleForTaskAssignment(tx, {
                projectId,
                linkId: parsed.data.executionTarget.attachmentId,
                requireOptIn: true,
              });
            } else if (parsed.data.executionTarget.kind === "flow") {
              const flow = await resolveFlowRef(
                projectId,
                parsed.data.executionTarget.flowId,
                tx,
              );

              if (!flow.ok) return { invalidFlow: true as const };
              resolvedFlowId = flow.flowId;
            }
          } else if (parsed.data.flowId) {
            const flow = await resolveFlowRef(
              projectId,
              parsed.data.flowId,
              tx,
            );

            if (!flow.ok) return { invalidFlow: true as const };
            resolvedFlowId = flow.flowId;
          }

          const rules = await visibleRules(tx, actor, projectId, resolvedFlowId);

          return { invalidFlow: false as const, rules };
        });

        if (result.invalidFlow) return invalid(422, "Invalid project flow");

        return NextResponse.json({
          mayTrigger: result.rules.length ? "yes" : "unknown",
          visibleRules: result.rules,
        });
      } catch (err) {
        if (isMaisterError(err)) {
          return NextResponse.json(
            { code: err.code, message: err.message, details: err.details },
            { status: httpStatusForExtError(err) },
          );
        }
        throw err;
      }
    },
  );
}
