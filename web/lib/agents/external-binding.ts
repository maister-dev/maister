import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BindingTarget } from "./binding-review";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  agentSelectedSkillPinsSchema,
  agentToolAuthorityOverrideSchema,
  nativeSubagentPolicySchema,
} from "./capability-controls-schema";
import { bindingChanged, lockBindingImpact, reserveDetachTasks } from "./binding-review";
import {
  publicAgentConfiguration,
  publicAgentFields,
} from "./external-catalog";
import { agentError } from "./external-http";
import { resolveEffectiveAgentDefinition } from "./effective";
import { assertQualifierSkillSelection } from "./qualification-policy";
import {
  attachAgent,
  detachAgent,
  updateAgentLink,
  validateAgentMcpGrants,
  validateRunnerOverride,
} from "./project-links";

import { agentProjectLinks, projects } from "@/lib/db/schema";
import { resolveAgentSelectedSkills } from "@/lib/capabilities/selected-skills";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  deliveryPolicyOverrideSchema,
  resolveLayeredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import { loadTaskAgentAttachmentAdditionalMcpRefs } from "@/lib/tasks/agent-attachment-digest";
import {
  agentMaxConcurrentRunsSchema,
  agentTaskParticipationSchema,
  classifyAgentDefinitionForTaskAssignment,
  evaluateAttachmentTaskEligibility,
  previewNewAttachmentTaskEligibility,
} from "@/lib/tasks/execution-target";
import { projectWrite } from "@/lib/tokens/project-write";
import { wakeTaskLaunchQueue } from "@/lib/tasks/launch-wake";
import { handleExt } from "@/lib/tokens/ext-handler";

const id = z.string().min(1).max(256);
const revision = z.number().int().positive();
const installRevision = id;
const impactDigest = z.string().regex(/^[0-9a-f]{64}$/);
const settings = {
  enabled: z.boolean().optional(),
  runnerOverrideId: id.nullable().optional(),
  taskParticipation: agentTaskParticipationSchema.optional(),
  maxConcurrentRuns: agentMaxConcurrentRunsSchema.optional(),
  selectedSkillPins: agentSelectedSkillPinsSchema.nullable().optional(),
  toolAuthorityOverride: agentToolAuthorityOverrideSchema
    .nullable()
    .optional(),
  nativeSubagentPolicy: nativeSubagentPolicySchema.optional(),
  deliveryPolicyOverride: deliveryPolicyOverrideSchema.nullable().optional(),
  configuration: z
    .array(z.strictObject({ name: id, value: z.string().min(1).max(65536) }))
    .max(100)
    .optional(),
};
const expected = {
  installRevision,
  linkId: id,
  expectedRevision: revision,
  schedulesRevision: z.number().int().nonnegative(),
};
const change = z
  .strictObject({ ...expected, ...settings })
  .refine(
    (v) =>
      v.enabled !== undefined ||
      v.runnerOverrideId !== undefined ||
      v.taskParticipation !== undefined ||
      v.maxConcurrentRuns !== undefined ||
      v.selectedSkillPins !== undefined ||
      v.toolAuthorityOverride !== undefined ||
      v.nativeSubagentPolicy !== undefined ||
      v.deliveryPolicyOverride !== undefined ||
      v.configuration !== undefined,
  );
const attach = z.strictObject({
  ...settings,
  enabled: z.boolean(),
  runnerOverrideId: id.optional(),
  installRevision,
});
const detach = z.strictObject({
  ...expected,
  clearAssignedTasks: z.boolean().optional(),
});
const preview = z.discriminatedUnion("action", [
  attach.extend({ action: z.literal("attach") }),
  change.safeExtend({ action: z.literal("update") }),
  detach.extend({ action: z.literal("detach") }),
]);
const commands = {
  externalAgentAttach: attach.extend({
    impactDigest,
    expectedAbsent: z.literal(true),
  }),
  externalAgentUpdate: change.safeExtend({ impactDigest }),
  externalAgentDetach: detach.extend({ impactDigest }),
};

type Command = keyof typeof commands;
type Preview = z.infer<typeof preview>;

export async function inspectBinding(
  tx: Db,
  target: BindingTarget,
  tokenId: string,
  input: Preview,
  reservedTaskIds?: readonly string[],
) {
  const impact = await lockBindingImpact(tx, target, undefined, {
    lockMode: input.action === "detach" ? "detach" : "update",
    reservedTaskIds,
  });
  const { guard, impacts } = impact;

  if (
    guard.installRevision !== input.installRevision ||
    (input.action === "attach"
      ? guard.linkId !== null
      : input.linkId !== guard.linkId ||
        input.expectedRevision !== guard.expectedRevision ||
        input.schedulesRevision !== guard.schedulesRevision)
  )
    bindingChanged();
  const effective = await resolveEffectiveAgentDefinition(target, tx);

  if (effective.packageInstallId !== guard.installRevision) bindingChanged();
  let config: Record<string, unknown> | undefined;
  const blockers: string[] = [];

  if (input.action === "detach") {
    if (impact.activeAssignedTaskIds.length > 0) {
      blockers.push("agent_detach_active_owner");
    } else if (
      impact.assignedTaskIds.length > 0 &&
      !input.clearAssignedTasks
    ) {
      blockers.push("agent_detach_assigned_tasks_exist");
    }
  } else {
    if (input.runnerOverrideId)
      await validateRunnerOverride(tx, input.runnerOverrideId);
    if (input.configuration) {
      let existingPrivateFields: Record<string, unknown> | undefined;

      if (input.action === "update") {
        const [link] = await tx
          .select({ config: agentProjectLinks.config })
          .from(agentProjectLinks)
          .where(eq(agentProjectLinks.id, input.linkId));

        if (!link) bindingChanged();
        const visible = new Set(
          publicAgentFields(effective.parsed.config).map((field) => field.name),
        );

        existingPrivateFields = Object.fromEntries(
          Object.entries(link.config ?? {}).filter(
            ([name]) => !visible.has(name),
          ),
        );
      }
      config = publicAgentConfiguration(
        effective.parsed.config,
        input.configuration,
        existingPrivateFields,
      );
    }

    // R17 / F19: Validate P6/P7 controls during preview so invalid mutations
    // report structured blockers instead of returning an empty blocker list.
    if (
      effective.parsed.flow !== null &&
      ((input.toolAuthorityOverride !== undefined &&
        input.toolAuthorityOverride !== null) ||
        input.nativeSubagentPolicy === "forbidden")
    ) {
      blockers.push("flow_agent_capability_override_unsupported");
    }

    if (
      input.selectedSkillPins !== undefined &&
      input.selectedSkillPins !== null
    ) {
      try {
        assertQualifierSkillSelection(effective, input.selectedSkillPins);
        await resolveAgentSelectedSkills(tx, {
          projectId: target.projectId,
          agentId: target.agentId,
          providerPackageName: effective.packageName,
          providerPackageInstallId: effective.packageInstallId,
          declaredSkills: effective.parsed.capabilityProfile?.skills,
          selectedSkillPins: input.selectedSkillPins,
          mode: "enforce",
        });
      } catch (err) {
        blockers.push(
          isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "selected_skill_invalid",
        );
      }
    }

    if (
      input.toolAuthorityOverride !== undefined &&
      input.toolAuthorityOverride !== null
    ) {
      try {
        await validateAgentMcpGrants(
          tx,
          target.projectId,
          effective,
          input.toolAuthorityOverride,
          input.action === "update"
            ? await loadTaskAgentAttachmentAdditionalMcpRefs(tx, input.linkId)
            : [],
        );
      } catch (err) {
        blockers.push(
          isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "tool_authority_invalid",
        );
      }
    }

    if (
      input.deliveryPolicyOverride !== undefined &&
      input.deliveryPolicyOverride !== null
    ) {
      try {
        const [projectRow] = await tx
          .select({
            mainBranch: projects.mainBranch,
            promotionMode: projects.promotionMode,
            deliveryPolicyDefault: projects.deliveryPolicyDefault,
            deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
          })
          .from(projects)
          .where(eq(projects.id, target.projectId));

        if (!projectRow) {
          blockers.push("project_not_found");
        } else {
          resolveLayeredDeliveryPolicy({
            projectDefault: projectRow.deliveryPolicyDefault,
            projectPromotionMode: projectRow.promotionMode,
            projectMainBranch: projectRow.mainBranch,
            projectRestrictions: projectRow.deliveryPolicyRestrictions,
            linkOverride: input.deliveryPolicyOverride,
            isDirectAgent: true,
          });
        }
      } catch (err) {
        blockers.push(
          isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "delivery_policy_restricted",
        );
      }
    }

    if (
      input.action === "attach" &&
      input.enabled &&
      input.taskParticipation !== undefined &&
      input.taskParticipation !== "off"
    ) {
      const structural = classifyAgentDefinitionForTaskAssignment(
        effective.parsed,
      );

      if (structural.length > 0) blockers.push(...structural);
      else {
        const eligibility = await previewNewAttachmentTaskEligibility(tx, {
          ...target,
          taskParticipation: input.taskParticipation,
          config: config ?? null,
          runnerOverrideId: input.runnerOverrideId ?? null,
          selectedSkillPins: input.selectedSkillPins ?? null,
          toolAuthorityOverride: input.toolAuthorityOverride ?? null,
          nativeSubagentPolicy: input.nativeSubagentPolicy ?? "inherited",
          deliveryPolicyOverride: input.deliveryPolicyOverride ?? null,
        });

        blockers.push(...eligibility.blockers);
      }
    }

    if (
      input.action === "update" &&
      (input.taskParticipation !== undefined ||
        input.enabled === true ||
        input.runnerOverrideId !== undefined ||
        config !== undefined)
    ) {
      const [currentLink] = await tx
        .select({
          enabled: agentProjectLinks.enabled,
          taskParticipation: agentProjectLinks.taskParticipation,
        })
        .from(agentProjectLinks)
        .where(eq(agentProjectLinks.id, input.linkId));

      const nextEnabled = input.enabled ?? Boolean(currentLink?.enabled);
      const nextParticipation =
        input.taskParticipation ??
        (currentLink?.taskParticipation as
          | "off"
          | "manual"
          | "automatic"
          | undefined) ??
        "off";

      if (nextEnabled && nextParticipation !== "off") {
        const eligibility = await evaluateAttachmentTaskEligibility(tx, {
          projectId: target.projectId,
          linkId: input.linkId,
          requireOptIn: false,
          runnerOverrideId: input.runnerOverrideId,
          candidateConfig: config,
          candidateEnabled: nextEnabled,
          candidateTaskParticipation: nextParticipation,
        });

        if (!eligibility.canParticipate) {
          blockers.push(...eligibility.blockers);
        }
      }
    }
  }

  return {
    guard,
    impacts,
    blockers: [...new Set(blockers)],
    config,
    digest: contentDigest({
      tokenId,
      target,
      guard,
      input,
      definition: effective.parsed,
    }),
  };
}

export async function bindingResponse(
  request: Request,
  params: { slug: string; agentId: string },
  operation: Command | "preview",
) {
  const { slug, agentId } = params;
  const db = getDb();
  const suffix =
    operation === "preview"
      ? "/preview"
      : operation === "externalAgentDetach"
        ? "/detach"
        : "";
  const method = operation === "externalAgentUpdate" ? "PATCH" : "POST";
  const endpoint =
    method + " /api/v1/ext/projects/[slug]/agents/[agentId]/binding" + suffix;

  return handleExt(
    request,
    {
      slug,
      scopeLabel: "agents:configure",
      publicCredentials: ["P", "U"],
      method,
      db,
      endpoint,
      successAuditInWork: operation !== "preview",
    },
    async (context) => {
      const target = { agentId, projectId: context.projectId };
      const tokenId = context.actor.tokenId;

      try {
        if (new URL(request.url).search || !id.safeParse(agentId).success)
          throw new MaisterError("CONFIG", "Invalid binding target");
        if (
          request.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== "application/json"
        )
          return NextResponse.json(
            { code: "CONFIG", message: "JSON required" },
            { status: 415 },
          );
        const raw = await readBoundedJson(request, 262144);

        if (operation === "preview") {
          const parsed = preview.parse(raw);
          const { digest, impacts, blockers } = await db.transaction((tx) =>
            inspectBinding(tx, target, tokenId, parsed),
          );

          return NextResponse.json({ digest, impacts, blockers });
        }
        if (!request.headers.has("idempotency-key"))
          throw new MaisterError("CONFIG", "Idempotency-Key required");
        const body = commands[operation].parse(raw);
        const destination = `/api/v1/ext/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/binding${suffix}`;

        const write = (connection: Db, reservedTaskIds?: readonly string[]) => projectWrite({
          db: connection,
          request,
          context,
          endpoint,
          body,
          kind: operation,
          destination,
          replay: async (_tx, { httpStatus: _, ...prior }) => prior,
          apply: async (tx, claim) => {
            if (!claim)
              throw new MaisterError("CONFIG", "Missing operation claim");
            const { impactDigest: approved, ...fields } = body;
            const action =
              operation === "externalAgentAttach"
                ? "attach"
                : operation === "externalAgentUpdate"
                  ? "update"
                  : "detach";
            const proposal = Object.fromEntries(
              Object.entries(fields).filter(
                ([name]) => name !== "expectedAbsent",
              ),
            );
            const input = preview.parse({ action, ...proposal });
            const { guard, config, digest } = await inspectBinding(
              tx,
              target,
              tokenId,
              input,
              reservedTaskIds,
            );

            if (approved !== digest) bindingChanged();
            let linkId = guard.linkId;
            let revision = guard.expectedRevision ?? 1;

            if (input.action === "attach") {
              const created = await attachAgent(
                {
                  ...target,
                  review: guard,
                  config,
                  enabled: input.enabled,
                  runnerOverrideId: input.runnerOverrideId,
                  taskParticipation: input.taskParticipation,
                  maxConcurrentRuns: input.maxConcurrentRuns,
                  selectedSkillPins: input.selectedSkillPins,
                  toolAuthorityOverride: input.toolAuthorityOverride,
                  nativeSubagentPolicy: input.nativeSubagentPolicy,
                  deliveryPolicyOverride: input.deliveryPolicyOverride,
                },
                tx,
              );

              linkId = created.linkId;
            } else if (input.action === "update") {
              await updateAgentLink(
                {
                  ...target,
                  review: guard,
                  actorUserId: context.actor.ownerUserId,
                  patch: {
                    enabled: input.enabled,
                    runnerOverrideId: input.runnerOverrideId,
                    taskParticipation: input.taskParticipation,
                    maxConcurrentRuns: input.maxConcurrentRuns,
                    selectedSkillPins: input.selectedSkillPins,
                    toolAuthorityOverride: input.toolAuthorityOverride,
                    nativeSubagentPolicy: input.nativeSubagentPolicy,
                    deliveryPolicyOverride: input.deliveryPolicyOverride,
                    config,
                    schedulesRevision: input.schedulesRevision,
                    expectedInstallId: input.installRevision,
                  },
                },
                tx,
              );
              revision++;
            } else
              await detachAgent(
                {
                  ...target,
                  review: guard,
                  clearAssignedTasks: input.clearAssignedTasks,
                  actorUserId: context.actor.ownerUserId,
                  reservedTaskIds,
                },
                tx,
              );
            if (!linkId) bindingChanged();
            const effect = {
              nativeId: linkId,
              nativeKind: "agent_binding",
              revision,
              status: "stored" as const,
            };

            return {
              body: { operationId: claim.operationId, ...effect },
              effect: {
                ...effect,
                httpStatus: input.action === "attach" ? 201 : 200,
              },
            };
          },
        });
        // projectWrite locks the project during token authorization. Match
        // first dispatch by reserving affected tasks in the same transaction first.
        if (operation === "externalAgentDetach")
          return await db.transaction(async (tx) =>
            write(tx, await reserveDetachTasks(tx, target)),
          );

        const response = await write(db);

        if (response.ok && operation === "externalAgentUpdate" && "maxConcurrentRuns" in body)
          wakeTaskLaunchQueue(db);

        return response;
      } catch (error) {
        if (error instanceof z.ZodError)
          return NextResponse.json(
            { code: "CONFIG", message: "Invalid binding request" },
            { status: 422 },
          );
        if (
          error instanceof MaisterError &&
          error.details?.reason === "json_body_too_large"
        )
          return NextResponse.json(
            { code: error.code, message: error.message },
            { status: 413 },
          );

        return agentError(error);
      }
    },
  );
}
