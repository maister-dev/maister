import { z } from "zod";

import { canonicalCommandJson } from "./command-json.ts";
import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address.ts";
import {
  isolationPolicyDigest,
  isolationProfileShape,
  parseEffectiveIsolationPolicy,
} from "./isolation-access-policy.ts";
import { workspaceEvidenceDigest } from "./workspace-prepare.ts";

export const BOUND_PACKAGE_SLOT_PATTERN = /^bound-[a-f0-9]{32}$/u;

export function isProtectedAcpSlot(slot: string): boolean {
  return slot === "default" || BOUND_PACKAGE_SLOT_PATTERN.test(slot);
}

const opaqueId = z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/u);
const revision = z.number().int().min(1).max(2_147_483_647);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const version = z.literal(1);
const timestamp = z.iso.datetime();
const driver = z.enum(["darwin_seatbelt", "linux_bwrap"]);
const identity = {
  hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
  storeId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  bootId: z.uuid(),
};
export const PendingCreateAddressSchema = z.strictObject({
  hostSessionId: z.uuid(),
  storeId: identity.storeId,
  bootId: identity.bootId,
}).readonly();
export type PendingCreateAddress = z.infer<typeof PendingCreateAddressSchema>;
const profile = z.strictObject({
  workloadClass: z.enum(["acp_session", "workspace_command", "project_setup", "runner_probe", "mcp_probe"]),
  projectRunMcp: z.literal(true).optional(),
  ...isolationProfileShape,
}).refine(value => !value.projectRunMcp ||
  (value.workloadClass === "acp_session" &&
    (value.workspace === "worktree" || value.workspace === "none") &&
    (value.network === "none" || value.network === "allowlist"))
).readonly();

export const IsolationCapabilitySchema = z.strictObject({
  version,
  ...identity,
  build: opaqueId,
  os: z.enum(["darwin", "linux"]),
  osVersion: opaqueId,
  arch: z.enum(["arm64", "x64"]),
  driver,
  driverVersion: opaqueId,
  profiles: z.array(profile).min(1).max(32)
    .refine(values => new Set(values.map(canonicalCommandJson)).size === values.length)
    .readonly(),
}).refine(value => (value.os === "darwin") === (value.driver === "darwin_seatbelt"), { path: ["driver"] }).readonly();
export type IsolationCapability = z.infer<typeof IsolationCapabilitySchema>;

export function parseIsolationCapability(value: unknown): IsolationCapability {
  return IsolationCapabilitySchema.parse(value);
}

export function isolationCapabilityDigest(value: IsolationCapability): string {
  return workspaceEvidenceDigest(value);
}

const assignment = {
  commandId: z.uuid(),
  runId: opaqueId,
  assignmentId: z.uuid(),
  assignmentEpoch: revision,
};
const project = z.strictObject({ kind: z.literal("project"), projectId: opaqueId }).readonly();
const owner = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("acp_session"), ...assignment,
    slot: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u),
  }),
  z.strictObject({ kind: z.literal("workspace_command"), ...assignment }),
  z.strictObject({ kind: z.literal("project_setup"), operationId: z.uuid(), scope: project }),
  z.strictObject({
    kind: z.enum(["runner_probe", "mcp_probe"]), operationId: z.uuid(),
    scope: z.union([
      project,
      z.strictObject({ kind: z.literal("company"), companyId: opaqueId }).readonly(),
      z.strictObject({ kind: z.literal("installation") }).readonly(),
    ]),
  }),
]).readonly();
const target = z.strictObject({
  ...identity,
  capabilityDigest: digest,
  workspace: z.strictObject({
    id: z.string().regex(/^ws_[0-9a-f]{32}$/u),
    generation: revision,
  }).readonly().nullable(),
}).readonly();
export type IsolationOwner = z.infer<typeof owner>;
export type IsolationTarget = z.infer<typeof target>;

function hasAssignedWorkspace(value: { owner: IsolationOwner; target: IsolationTarget }): boolean {
  return value.target.workspace !== null || !("commandId" in value.owner);
}

const proof = { version, owner, target, policyDigest: digest };
const intent = z.strictObject({
  ...proof,
  authorityDigest: digest,
  policy: z.unknown().transform(parseEffectiveIsolationPolicy),
  expiresAt: timestamp,
}).refine(hasAssignedWorkspace, { path: ["target", "workspace"] })
  .refine(value => isolationPolicyDigest(value.policy) === value.policyDigest, { path: ["policyDigest"] })
  .readonly();
export type IsolationIntent = z.infer<typeof intent>;

/** Policy limits of the current offline workspace command driver. */
export function isOfflineWorktreeCommandPolicy(policy: IsolationIntent["policy"]): boolean {
  return policy.workspace === "worktree" && policy.network === "none" &&
    policy.hardLimits.length === 0 && [
      policy.toolIds, policy.mcpIds, policy.destinationIds, policy.serviceIds,
      policy.readOnlyRootIds, policy.writableRootIds,
    ].every(ids => ids.length === 0);
}

export function parseIsolationIntent(value: unknown): IsolationIntent {
  return intent.parse(value);
}

export const IsolationBindingSchema = z.strictObject({
  version, createCommandId: z.uuid(), executionId: z.uuid(), policyDigest: digest,
}).readonly();
export type IsolationBinding = z.infer<typeof IsolationBindingSchema>;

export function parseIsolationBinding(value: unknown): IsolationBinding {
  return IsolationBindingSchema.parse(value);
}

const applied = z.strictObject({
  ...proof,
  authorityDigest: digest,
  executionId: z.uuid(),
  hostSessionId: z.uuid().optional(),
  driver,
  class: z.literal("isolated"),
  appliedAt: timestamp,
}).refine(hasAssignedWorkspace, { path: ["target", "workspace"] })
  .refine(value => (value.owner.kind === "acp_session") === (value.hostSessionId !== undefined),
  { path: ["hostSessionId"] }).readonly();
export type IsolationApplied = z.infer<typeof applied>;

export function parseIsolationApplied(value: unknown): IsolationApplied {
  return applied.parse(value);
}

const retirement = z.strictObject({
  ...proof,
  reason: z.enum(["scope_empty", "boot_changed", "no_start"]),
  executionId: z.uuid().optional(),
  evidenceDigest: digest,
  observedAt: timestamp,
}).refine(hasAssignedWorkspace, { path: ["target", "workspace"] })
  .refine(value => (value.reason === "no_start") === (value.executionId === undefined),
  { path: ["executionId"] }).readonly();
export type IsolationRetirement = z.infer<typeof retirement>;

export function parseIsolationRetirement(value: unknown): IsolationRetirement {
  return retirement.parse(value);
}
