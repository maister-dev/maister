import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalCommandJson } from "./command-json.ts";
import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address.ts";
import { workspaceIntegrityLimitSchema } from "./operational-integrity-types.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";

export const WORKSPACE_INTEGRITY_CAPABILITY = "workspace.integrity.v1" as const;
export const WORKSPACE_RETAINED_DIAGNOSTIC_CAPABILITY =
  "workspace.retained.diagnostic.v1" as const;
export const WORKSPACE_PREPARE_BRANCH_CAPABILITY =
  "workspace.prepare.branch.v1" as const;

export const WORKSPACE_INTEGRITY_CAPTURE_OPERATION =
  "stageCIntegrityCapture" as const;
export const WORKSPACE_INTEGRITY_ADVANCE_OPERATION =
  "stageCIntegrityAdvance" as const;
export const WORKSPACE_INTEGRITY_VERIFY_OPERATION =
  "stageCIntegrityVerify" as const;

export const OPERATIONAL_DIAGNOSIS_NDJSON_SCHEMA =
  "maister.operational.diagnosis.ndjson.v1" as const;

export const OPERATIONAL_DIAGNOSIS_MANIFEST_NAME =
  "operational-diagnosis-manifest.ndjson" as const;

export const OPERATIONAL_DIAGNOSIS_PART_NAME_PATTERN =
  /^operational-diagnosis-(?:0|[1-9][0-9]{0,5})\.ndjson$/u;

export function isOperationalDiagnosisLogicalName(name: string): boolean {
  return (
    name === OPERATIONAL_DIAGNOSIS_MANIFEST_NAME ||
    OPERATIONAL_DIAGNOSIS_PART_NAME_PATTERN.test(name)
  );
}

export const OPERATIONAL_DIAGNOSIS_BUDGETS = {
  maxInlineFileBytes: 1 * 1024 * 1024,
  maxPartBytes: 8 * 1024 * 1024,
  maxSingleFileBytes: 256 * 1024 * 1024,
  maxTotalEncodedBytes: 384 * 1024 * 1024,
  maxReflogHeads: 64,
} as const;

export const OPERATIONAL_INTEGRITY_COMMAND_KINDS = [
  "workspace.integrity.capture",
  "workspace.integrity.advance",
  "workspace.integrity.verify",
] as const;

export type WorkspaceIntegrityCommandKind =
  (typeof OPERATIONAL_INTEGRITY_COMMAND_KINDS)[number];

export type WorkspaceIntegrityOperationId =
  | typeof WORKSPACE_INTEGRITY_CAPTURE_OPERATION
  | typeof WORKSPACE_INTEGRITY_ADVANCE_OPERATION
  | typeof WORKSPACE_INTEGRITY_VERIFY_OPERATION;

const opaqueIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const hostKeySchema = z.string().regex(EXECUTION_HOST_KEY_PATTERN);
const uuidSchema = z.guid();
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const shaSchema = z.string().regex(GIT_OBJECT_ID);
const workspaceHandleSchema = z.string().regex(/^ws_[a-f0-9]{32}$/u);
const ownedBranchRefSchema = z
  .string()
  .regex(/^refs\/heads\/maister-op\/[A-Za-z0-9._-]{1,128}$/u);
const safeRelPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.split("/").includes("..") &&
      !/[\u0000-\u001f\u007f]/u.test(value),
  );
const positiveIntSchema = z.int().min(1).max(2_147_483_647);
const nonNegIntSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const isoDateTimeSchema = z.iso.datetime();

export const IntegrityVerifyPhaseSchema = z.enum([
  "pre_create",
  "pre_prompt",
  "post_checkpoint",
  "pre_resume",
  "terminal",
  "cleanup",
]);
export type IntegrityVerifyPhase = z.infer<typeof IntegrityVerifyPhaseSchema>;

export const IntegritySettingProvenanceSchema = z.enum([
  "default",
  "env",
  "db",
]);

export const IntegrityLimitsSnapshotBaseSchema = z.strictObject({
  maxSizeMiB: z.int().min(1).max(8192),
  maxDurationSeconds: z.int().min(1).max(240),
  maxEntries: z.int().min(1).max(500_000),
  worktreeConfigBytes: z.literal(1_048_576),
  provenance: z.strictObject({
    maxSizeMiB: IntegritySettingProvenanceSchema,
    maxDurationSeconds: IntegritySettingProvenanceSchema,
    maxEntries: IntegritySettingProvenanceSchema,
  }),
  expiresAt: isoDateTimeSchema,
});
export type IntegrityLimitsSnapshotBase = z.infer<
  typeof IntegrityLimitsSnapshotBaseSchema
>;

export function computeIntegrityLimitsDigest(
  limits: IntegrityLimitsSnapshotBase,
): string {
  return createHash("sha256")
    .update(
      canonicalCommandJson({
        maxSizeMiB: limits.maxSizeMiB,
        maxDurationSeconds: limits.maxDurationSeconds,
        maxEntries: limits.maxEntries,
        worktreeConfigBytes: limits.worktreeConfigBytes,
        provenance: limits.provenance,
        expiresAt: limits.expiresAt,
      }),
      "utf8",
    )
    .digest("hex");
}

export const IntegrityLimitsSnapshotSchema = IntegrityLimitsSnapshotBaseSchema.extend({
  digest: digestSchema,
}).refine(
  (value) => value.digest === computeIntegrityLimitsDigest(value),
  "integrity limits digest mismatch",
);
export type IntegrityLimitsSnapshot = z.infer<
  typeof IntegrityLimitsSnapshotSchema
>;

export const IntegrityContextMountTargetSchema = z.strictObject({
  ordinal: z.int().min(0).max(63),
  digest: digestSchema,
  expectedHead: shaSchema,
});
export type IntegrityContextMountTarget = z.infer<
  typeof IntegrityContextMountTargetSchema
>;

export const WorkspaceAssignmentIntegrityOwnerSchema = z.strictObject({
  kind: z.literal("assignment"),
  hostKey: hostKeySchema,
  runId: opaqueIdSchema,
  assignmentId: uuidSchema,
  assignmentEpoch: positiveIntSchema,
});
export type WorkspaceAssignmentIntegrityOwner = z.infer<
  typeof WorkspaceAssignmentIntegrityOwnerSchema
>;

export const WorkspaceRetainedIntegrityOwnerSchema = z.strictObject({
  kind: z.literal("retained"),
  hostKey: hostKeySchema,
  runId: opaqueIdSchema,
  workspaceHandle: workspaceHandleSchema,
  workspaceGeneration: positiveIntSchema,
  claimId: uuidSchema,
  fence: positiveIntSchema,
  releasedAssignmentId: uuidSchema,
  releasedEpoch: positiveIntSchema,
});
export type WorkspaceRetainedIntegrityOwner = z.infer<
  typeof WorkspaceRetainedIntegrityOwnerSchema
>;

export const WorkspaceIntegrityOwnerSchema = z.union([
  WorkspaceAssignmentIntegrityOwnerSchema,
  WorkspaceRetainedIntegrityOwnerSchema,
]);
export type WorkspaceIntegrityOwner = z.infer<
  typeof WorkspaceIntegrityOwnerSchema
>;

export function isWorkspaceRetainedIntegrityOwner(
  value: unknown,
): value is WorkspaceRetainedIntegrityOwner {
  return WorkspaceRetainedIntegrityOwnerSchema.safeParse(value).success;
}

export function isWorkspaceIntegrityOwner(
  value: unknown,
): value is WorkspaceIntegrityOwner {
  return WorkspaceIntegrityOwnerSchema.safeParse(value).success;
}

export const WorkspaceIntegrityCapturePayloadSchema = z.strictObject({
  workspaceGeneration: positiveIntSchema,
  stage: z.literal("capture"),
  attempt: positiveIntSchema,
  expectedHead: shaSchema.nullable(),
  ownedBranchRef: ownedBranchRefSchema.nullable(),
  limits: IntegrityLimitsSnapshotSchema,
});
export type WorkspaceIntegrityCapturePayload = z.infer<
  typeof WorkspaceIntegrityCapturePayloadSchema
>;

export const WorkspaceIntegrityAdvancePayloadSchema = z.strictObject({
  workspaceGeneration: positiveIntSchema,
  stage: z.literal("advance"),
  attempt: positiveIntSchema,
  expectedBaselineGeneration: z.int().min(0).max(2_147_483_647),
  expectedBaselineDigest: digestSchema,
  materializationDigest: digestSchema,
  contextMounts: z.array(IntegrityContextMountTargetSchema).max(64).optional(),
  limits: IntegrityLimitsSnapshotSchema,
});
export type WorkspaceIntegrityAdvancePayload = z.infer<
  typeof WorkspaceIntegrityAdvancePayloadSchema
>;

export const WorkspaceIntegrityVerifyPayloadSchema = z.strictObject({
  workspaceGeneration: positiveIntSchema,
  stage: z.literal("verify"),
  verifyPhase: IntegrityVerifyPhaseSchema,
  attempt: positiveIntSchema,
  expectedBaselineGeneration: positiveIntSchema,
  expectedBaselineDigest: digestSchema,
  expectedHead: shaSchema.nullable().optional(),
  ownedBranchRef: ownedBranchRefSchema.nullable().optional(),
  materializationDigest: digestSchema.nullable().optional(),
  contextVectorDigest: digestSchema.nullable().optional(),
  contextMounts: z.array(IntegrityContextMountTargetSchema).max(64).optional(),
  limits: IntegrityLimitsSnapshotSchema,
});
export type WorkspaceIntegrityVerifyPayload = z.infer<
  typeof WorkspaceIntegrityVerifyPayloadSchema
>;

export const WorkspaceIntegrityCaptureRequestSchema = z.strictObject({
  workspaceProtocol: z.literal(1),
  command: z.strictObject({
    id: uuidSchema,
    kind: z.literal("workspace.integrity.capture"),
    issuedAt: isoDateTimeSchema,
  }),
  owner: WorkspaceAssignmentIntegrityOwnerSchema,
  payload: WorkspaceIntegrityCapturePayloadSchema,
});
export type WorkspaceIntegrityCaptureRequest = z.infer<
  typeof WorkspaceIntegrityCaptureRequestSchema
>;

export const WorkspaceIntegrityAdvanceRequestSchema = z.strictObject({
  workspaceProtocol: z.literal(1),
  command: z.strictObject({
    id: uuidSchema,
    kind: z.literal("workspace.integrity.advance"),
    issuedAt: isoDateTimeSchema,
  }),
  owner: WorkspaceAssignmentIntegrityOwnerSchema,
  payload: WorkspaceIntegrityAdvancePayloadSchema,
});
export type WorkspaceIntegrityAdvanceRequest = z.infer<
  typeof WorkspaceIntegrityAdvanceRequestSchema
>;

export const WorkspaceIntegrityVerifyRequestSchema = z
  .strictObject({
    workspaceProtocol: z.literal(1),
    command: z.strictObject({
      id: uuidSchema,
      kind: z.literal("workspace.integrity.verify"),
      issuedAt: isoDateTimeSchema,
    }),
    owner: WorkspaceIntegrityOwnerSchema,
    payload: WorkspaceIntegrityVerifyPayloadSchema,
  })
  .refine(
    (req) =>
      req.owner.kind !== "retained" ||
      (req.payload.verifyPhase === "cleanup" &&
        req.owner.workspaceGeneration === req.payload.workspaceGeneration),
    "retained integrity owner is permitted only for cleanup verify matching workspace generation",
  );
export type WorkspaceIntegrityVerifyRequest = z.infer<
  typeof WorkspaceIntegrityVerifyRequestSchema
>;

export const WorkspaceIntegrityRequestSchema = z.union([
  WorkspaceIntegrityCaptureRequestSchema,
  WorkspaceIntegrityAdvanceRequestSchema,
  WorkspaceIntegrityVerifyRequestSchema,
]);
export type WorkspaceIntegrityRequest = z.infer<
  typeof WorkspaceIntegrityRequestSchema
>;

export function parseWorkspaceIntegrityRequest(
  value: unknown,
): WorkspaceIntegrityRequest {
  return WorkspaceIntegrityRequestSchema.parse(value);
}

export function isWorkspaceIntegrityCommandKind(
  kind: string,
): kind is WorkspaceIntegrityCommandKind {
  return (
    kind === "workspace.integrity.capture" ||
    kind === "workspace.integrity.advance" ||
    kind === "workspace.integrity.verify"
  );
}

export function workspaceIntegrityOperationId(
  kind: WorkspaceIntegrityCommandKind,
): WorkspaceIntegrityOperationId {
  switch (kind) {
    case "workspace.integrity.capture":
      return WORKSPACE_INTEGRITY_CAPTURE_OPERATION;
    case "workspace.integrity.advance":
      return WORKSPACE_INTEGRITY_ADVANCE_OPERATION;
    case "workspace.integrity.verify":
      return WORKSPACE_INTEGRITY_VERIFY_OPERATION;
  }
}

export const WorkspaceIntegrityResultBaseSchema = z.strictObject({
  commandId: uuidSchema,
  runId: opaqueIdSchema,
  hostKey: hostKeySchema,
  storeId: opaqueIdSchema,
  bootId: opaqueIdSchema,
  workspaceHandle: workspaceHandleSchema,
  workspaceGeneration: positiveIntSchema,
  requestSha256: digestSchema,
  stage: z.enum(["capture", "advance", "verify"]),
  verifyPhase: IntegrityVerifyPhaseSchema.optional(),
  generation: z.int().min(0).max(2_147_483_647),
  verdict: z.enum(["clean", "changed", "indeterminate"]),
  reasonCodes: z.array(z.string().min(1).max(64)).max(32),
  baselineDigest: digestSchema,
  sourceDigest: digestSchema,
  sourceEntryCount: nonNegIntSchema,
  materializationDigest: digestSchema.nullable().optional(),
  contextVectorDigest: digestSchema.nullable().optional(),
  head: shaSchema.nullable(),
  branch: z.string().min(1).max(256).nullable(),
  gitIdentity: digestSchema.nullable(),
  indexDigest: digestSchema.nullable(),
  indexContentDigest: digestSchema.nullable(),
  historyDigest: digestSchema.nullable(),
  gitConfigDigest: digestSchema.nullable(),
  worktreeConfigDigest: digestSchema.nullable(),
  refs: z.record(z.string().min(1).max(256), shaSchema),
  changedPaths: z.array(safeRelPathSchema).max(100),
  integrityLimit: workspaceIntegrityLimitSchema.nullable().optional(),
  counters: z.strictObject({
    entries: nonNegIntSchema,
    bytes: nonNegIntSchema,
    durationMs: nonNegIntSchema,
  }),
  snapshotId: z.string().min(1).max(128).nullable().optional(),
});
export type WorkspaceIntegrityResultBase = z.infer<
  typeof WorkspaceIntegrityResultBaseSchema
>;

export function computeIntegrityReceiptDigest(
  result: WorkspaceIntegrityResultBase,
): string {
  return createHash("sha256")
    .update(canonicalCommandJson(result), "utf8")
    .digest("hex");
}

export const WorkspaceIntegrityResultSchema =
  WorkspaceIntegrityResultBaseSchema.extend({
    receiptDigest: digestSchema,
  })
    .refine(
      (result) =>
        (result.stage === "verify") === (result.verifyPhase !== undefined),
      "verifyPhase must be present iff stage is verify",
    )
    .refine((result) => {
      const { receiptDigest, ...rest } = result;
      if (Object.values(rest).some((value) => value === undefined)) {
        return false;
      }
      return receiptDigest === computeIntegrityReceiptDigest(rest);
    }, "integrity receiptDigest mismatch");
export type WorkspaceIntegrityResult = z.infer<
  typeof WorkspaceIntegrityResultSchema
>;

export function parseWorkspaceIntegrityResult(
  value: unknown,
): WorkspaceIntegrityResult {
  return WorkspaceIntegrityResultSchema.parse(value);
}

export const OperationalWorkspaceCapabilitySchema = z.strictObject({
  version: z.literal(1),
  diagnosticArchive: z.boolean(),
  worktreeBranch: z.boolean(),
  companyWorkspace: z.boolean(),
});
export type OperationalWorkspaceCapability = z.infer<
  typeof OperationalWorkspaceCapabilitySchema
>;
