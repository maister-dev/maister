import { z } from "zod";

import { storedDeliveryPolicySchema } from "@/lib/runs/delivery-policy";
import { executionPolicySchema } from "@/lib/runs/execution-policy";

const identifier = z.string().min(1).max(256);

export const taskLaunchFieldsSchema = z
  .object({
    taskId: identifier,
    expectedTaskRevision: z.number().int().nonnegative(),
    expectedTargetRevision: z.number().int().nonnegative().optional(),
    expectedSettingsToken: identifier,
    flowId: identifier.optional(),
    agentId: identifier.optional(),
    workspace: z.enum(["none", "repo_read", "worktree"]).optional(),
    executionHostId: identifier.optional(),
    relaunchOfRunId: identifier.optional(),
    runnerId: identifier.optional(),
    baseBranch: identifier.optional(),
    baseCommit: z
      .string()
      .min(7)
      .max(64)
      .regex(/^[a-fA-F0-9]+$/)
      .optional(),
    targetBranch: identifier.optional(),
    deliveryPolicy: storedDeliveryPolicySchema.optional(),
    executionPolicy: executionPolicySchema.optional(),
    autoPromote: z.boolean().optional(),
    brainContext: z.boolean().nullable().optional(),
    packageVersions: z
      .record(identifier, z.enum(["keep", "try_once"]))
      .refine((choices) => Object.keys(choices).length <= 64)
      .meta({ maxProperties: 64 })
      .optional(),
  })
  .strict();

export function validateTaskLaunchTarget(
  target: { flowId?: string; agentId?: string; workspace?: string },
  context: z.RefinementCtx,
): void {
  if (target.agentId && target.flowId)
    context.addIssue({
      code: "custom",
      path: ["agentId"],
      message: "Select one execution target",
    });
  if (target.workspace && !target.agentId)
    context.addIssue({
      code: "custom",
      path: ["workspace"],
      message: "Workspace selection requires an agent target",
    });
}

// Metadata retains the target refinement when exporting OpenAPI/MCP JSON schemas.
// `not: {}` is the portable never schema supported by OpenAPI 3 and Zod import.
const taskLaunchTargetContract = {
  anyOf: [
    {
      type: "object",
      properties: { agentId: { not: {} }, workspace: { not: {} } },
    },
    {
      type: "object",
      properties: { flowId: { not: {} }, agentId: { type: "string" } },
      required: ["agentId"],
    },
  ],
};

export const taskLaunchBodySchema = taskLaunchFieldsSchema
  .superRefine(validateTaskLaunchTarget)
  .meta(taskLaunchTargetContract);

const draftIdentifier = identifier.regex(/^[^\u0000-\u001f\u007f]+$/u);

const flowRunnerDraftSchema = z
  .object({
    flowRevisionId: draftIdentifier,
    primaryRunnerId: draftIdentifier.optional(),
    slots: z
      .record(draftIdentifier, draftIdentifier)
      .refine(
        (slots) =>
          Object.keys(slots).length >= 1 && Object.keys(slots).length <= 64,
      )
      .optional(),
  })
  .strict()
  .refine(
    (draft) => draft.primaryRunnerId !== undefined || draft.slots !== undefined,
  );

export type FlowRunnerDraft = z.infer<typeof flowRunnerDraftSchema>;

const interactiveFields = taskLaunchFieldsSchema.extend({
  flowRunnerDraft: flowRunnerDraftSchema.optional(),
  allowFlowPublication: z.boolean().optional(),
});

function validateInteractiveTarget(
  target: z.infer<typeof interactiveFields>,
  context: z.RefinementCtx,
): void {
  validateTaskLaunchTarget(target, context);
  if (
    target.flowRunnerDraft &&
    (target.runnerId || target.agentId || target.workspace)
  )
    context.addIssue({
      code: "custom",
      path: ["flowRunnerDraft"],
      message:
        "A Flow runner draft requires a Flow target and no legacy runner selection",
    });
}

export const interactiveTaskLaunchBodySchema = interactiveFields.superRefine(
  validateInteractiveTarget,
);
export const taskLaunchPlacementSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("anyEligible") }),
  z.strictObject({
    kind: z.literal("pinned"),
    executionHostId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
  }),
]);
export type TaskLaunchPlacementPolicy = z.infer<typeof taskLaunchPlacementSchema>;

const placementField = { placement: taskLaunchPlacementSchema.optional() };
const externalTaskLaunchV2Fields = taskLaunchFieldsSchema.extend(placementField);
const taskLaunchV2Fields = interactiveFields.extend(placementField);
type PlacementFields = z.infer<typeof externalTaskLaunchV2Fields>;
export function validateV2Placement(value: Pick<PlacementFields, "placement" | "executionHostId">, ctx: z.RefinementCtx): void {
  if (value.placement && value.executionHostId)
    ctx.addIssue({ code: "custom", path: ["placement"], message: "Specify one host placement policy" });
}
export const externalTaskLaunchV2BodySchema = externalTaskLaunchV2Fields.superRefine((value, ctx) => {
  validateTaskLaunchTarget(value, ctx);
  validateV2Placement(value, ctx);
});
export const externalTaskLaunchV2ReplaceSchema = externalTaskLaunchV2Fields.extend({
  expectedStateVersion: z.number().int().positive(),
}).superRefine((value, ctx) => {
  validateTaskLaunchTarget(value, ctx);
  validateV2Placement(value, ctx);
});
const storedLaunchTokenId = z.string().min(1).max(256);
export const storedTaskLaunchTokenOriginSchema = z.strictObject({
  version: z.literal(1), kind: z.literal("token"), tokenId: storedLaunchTokenId,
  tokenKind: z.enum(["project", "user", "agent", "librarian"]), projectId: storedLaunchTokenId.nullable(),
  ownerUserId: storedLaunchTokenId.nullable(), agentId: storedLaunchTokenId.nullable(),
  boundRunId: storedLaunchTokenId.nullable(), librarianTurnId: storedLaunchTokenId.nullable(),
});
function validateInteractiveV2Target(value: z.infer<typeof taskLaunchV2Fields>, ctx: z.RefinementCtx): void {
  validateInteractiveTarget(value, ctx);
  validateV2Placement(value, ctx);
}
export const interactiveTaskLaunchV2BodySchema = taskLaunchV2Fields.superRefine(validateInteractiveV2Target);
export type TaskLaunchV2Request = z.infer<typeof interactiveTaskLaunchV2BodySchema>;
export const interactiveTaskLaunchV2ReplaceSchema = taskLaunchV2Fields
  .extend({ expectedStateVersion: z.number().int().positive() }).superRefine(validateInteractiveV2Target);
export const interactiveTaskLaunchReplaceBodySchema = interactiveFields
  .extend({
    expectedStateVersion: z.number().int().positive(),
  })
  .superRefine(validateInteractiveTarget);
export const interactiveRunLaunchPreviewSchema = interactiveFields.pick({
  taskId: true,
  flowId: true,
  executionHostId: true,
  relaunchOfRunId: true,
  packageVersions: true,
  flowRunnerDraft: true,
}).extend({ branchCursor: z.string().min(1).max(512).optional(), ...placementField })
  .superRefine(validateV2Placement);

export type TaskLaunchRequest = z.infer<typeof interactiveTaskLaunchBodySchema>;

export const taskLaunchOptionsSchema = taskLaunchFieldsSchema
  .pick({
    taskId: true,
    flowId: true,
    agentId: true,
    workspace: true,
    executionHostId: true,
    relaunchOfRunId: true,
    runnerId: true,
    packageVersions: true,
    deliveryPolicy: true,
  })
  .superRefine(validateTaskLaunchTarget)
  .meta(taskLaunchTargetContract);
export type TaskLaunchOptionsRequest = z.infer<typeof taskLaunchOptionsSchema>;

export const taskLaunchCancelBodySchema = z
  .object({
    expectedStateVersion: z.number().int().positive(),
  })
  .strict();
export type TaskLaunchCancelRequest = z.infer<
  typeof taskLaunchCancelBodySchema
>;

export const taskLaunchReplaceBodySchema = taskLaunchFieldsSchema
  .extend({
    expectedStateVersion: z.number().int().positive(),
  })
  .superRefine(validateTaskLaunchTarget)
  .meta(taskLaunchTargetContract);
export type TaskLaunchReplaceRequest = z.infer<
  typeof interactiveTaskLaunchReplaceBodySchema
>;
