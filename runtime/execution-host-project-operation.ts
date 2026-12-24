import {
  parseIsolationApplied,
  parseIsolationIntent,
  parseIsolationRetirement,
  type IsolationApplied,
  type IsolationIntent,
  type IsolationRetirement,
} from "./execution-isolation.ts";
import type { ProjectChecks } from "./project-checks.ts";
import type { RunnerProbeScope } from "./project-runner-probe.ts";
import { remoteChange, type RemoteChange } from "./managed-remote.ts";
import {
  discoveryReceipt,
  readDiscoveryPreview,
  type Discovery,
  type DiscoveryPreview,
} from "./execution-host-registration.ts";
import type { TransferWindow } from "./project-transfer.ts";
import {
  readProjectObject,
  type ProjectObject,
} from "./project-object-primitives.ts";
import { exactRecord, isRuntimeEventWatermark } from "./wire-primitives.ts";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "./workspace-prepare.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";

export { readProjectObject, type ProjectObject };

export type ProjectLookup = Readonly<{
  operationId: string;
  hostId: string;
  storeId: string;
  requestDigest: string;
}>;
export type ProjectRetirement = ProjectLookup &
  Readonly<{ appliedDigest: string }>;
export type ProjectFetch = ProjectLookup &
  Readonly<{
    authorityDigest: string;
    deadline: string;
    projectId: string;
    grantRevision: string;
    sourceRevision: string;
    checkoutGeneration: number;
    fence: number;
    action: "fetch";
    remoteId: "origin";
    branch: string;
    expectedHead: string;
    targetDigest: string;
    decisionId: string;
  }>;
export type ProjectMutation =
  | ProjectFetch
  | (Omit<ProjectFetch, "action" | "remoteId" | "expectedHead"> & RemoteChange);
export type ProjectDisposal = Pick<
  ProjectFetch,
  | keyof ProjectLookup
  | "authorityDigest"
  | "deadline"
  | "projectId"
  | "grantRevision"
  | "sourceRevision"
  | "checkoutGeneration"
  | "fence"
> &
  Readonly<{ quiescenceId: string; preservationDigest: string }>;

export function disposalDigest(
  input: Omit<ProjectDisposal, "requestDigest"> & { requestDigest?: string },
): string {
  const { requestDigest: _, ...payload } = input;
  return workspaceEvidenceDigest([
    "project-operation.v1",
    "checkout_disposal",
    payload,
  ]);
}

export function readProjectDisposal(value: unknown): ProjectDisposal {
  const r = exactRecord(value, [
    ...lookupFields,
    "authorityDigest",
    "deadline",
    "projectId",
    "grantRevision",
    "sourceRevision",
    "checkoutGeneration",
    "fence",
    "quiescenceId",
    "preservationDigest",
  ]);
  if (
    !r ||
    !matches(r.projectId, id) ||
    !matches(r.authorityDigest, digest) ||
    !matches(r.preservationDigest, digest) ||
    !matches(r.quiescenceId, uuid) ||
    !isRuntimeEventWatermark(r.grantRevision) ||
    r.grantRevision === "0" ||
    !isRuntimeEventWatermark(r.sourceRevision) ||
    !positive(r.checkoutGeneration) ||
    !positive(r.fence) ||
    typeof r.deadline !== "string" ||
    !Number.isFinite(Date.parse(r.deadline)) ||
    new Date(r.deadline).toISOString() !== r.deadline
  )
    throw new Error("Invalid managed checkout disposal");
  const claim = {
    ...lookupFromFields(r),
    projectId: r.projectId,
    authorityDigest: r.authorityDigest,
    deadline: r.deadline,
    grantRevision: r.grantRevision,
    sourceRevision: r.sourceRevision,
    checkoutGeneration: r.checkoutGeneration,
    fence: r.fence,
    quiescenceId: r.quiescenceId,
    preservationDigest: r.preservationDigest,
  };
  if (
    claim.operationId === claim.quiescenceId ||
    disposalDigest(claim) !== claim.requestDigest
  )
    throw new Error("Invalid disposal identity");
  return claim;
}

export type ProjectFailure =
  | { status: 422; code: "CONFIG"; reason: "source_manifest_invalid" }
  | { status: 413; code: "PRECONDITION"; reason: "source_limit_exceeded" }
  | { status: 422; code: "CONFIG"; reason: "source_locator_unapproved" }
  | {
      status: 409;
      code: "PRECONDITION";
      reason:
        | "project_binding_required"
        | "host_setup_unverified"
        | "mcp_probe_failed";
    }
  | { status: 409; code: "CONFLICT"; reason: "non_run_operation_conflict" }
  | {
      status: 503;
      code: "EXECUTOR_UNAVAILABLE";
      reason: "source_unavailable" | "effect_unconfirmed";
    };

export type ProjectReceipt = ProjectLookup &
  Readonly<{ isolationRetirement?: IsolationRetirement }> &
  (
    | { phase: "accepted" | "indeterminate" | "retired" }
    | { phase: "completed"; result: ProjectObject; preview?: DiscoveryPreview; isolationApplied?: IsolationApplied }
    | { phase: "rejected"; error: ProjectFailure }
  );

export function projectRemoteTargetDigest(
  locator: string,
  branch: string,
): string {
  return workspaceEvidenceDigest([
    "project-remote-target.v1",
    "fetch",
    "origin",
    locator,
    branch,
  ]);
}

export function projectOperationDigest(
  input: Omit<ProjectMutation, "requestDigest"> & { requestDigest?: string },
): string {
  const { requestDigest: _, ...payload } = input;
  return workspaceEvidenceDigest([
    "project-operation.v1",
    "remote_mutation",
    payload,
  ]);
}

export function projectReceiptDigest(receipt: ProjectReceipt): string {
  const { isolationRetirement: _retirement, ...outcome } = receipt;
  return workspaceEvidenceDigest(["project-receipt.v1", outcome]);
}

const lookupFields = ["operationId", "hostId", "storeId", "requestDigest"];
const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const digest = /^[a-f0-9]{64}$/u;
function matches(v: unknown, pattern: RegExp): v is string {
  return typeof v === "string" && pattern.test(v);
}
function positive(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}
export function projectLookup({
  operationId,
  hostId,
  storeId,
  requestDigest,
}: ProjectLookup): ProjectLookup {
  return { operationId, hostId, storeId, requestDigest };
}
function lookupFromFields(
  r: Record<string, unknown> | undefined,
): ProjectLookup {
  if (
    !r ||
    !matches(r.operationId, uuid) ||
    !matches(r.hostId, id) ||
    !matches(r.storeId, id) ||
    !matches(r.requestDigest, digest)
  )
    throw new Error("Invalid project operation identity");
  return {
    operationId: r.operationId,
    hostId: r.hostId,
    storeId: r.storeId,
    requestDigest: r.requestDigest,
  };
}
export function readProjectLookup(value: unknown): ProjectLookup {
  return lookupFromFields(exactRecord(value, lookupFields));
}
export function readProjectRetirement(value: unknown): ProjectRetirement {
  const r = exactRecord(value, [...lookupFields, "appliedDigest"]);
  if (!r || !matches(r.appliedDigest, digest))
    throw new Error("Invalid project acknowledgement");
  return { ...lookupFromFields(r), appliedDigest: r.appliedDigest };
}
export function readProjectFetch(value: unknown): ProjectFetch {
  const claim = readProjectMutation(value);
  if (!isAcquisition(claim)) throw new Error("Invalid project acquisition");
  return claim;
}
export function isAcquisition(claim: ProjectMutation): claim is ProjectFetch {
  return claim.action === "fetch" && !("snapshot" in claim);
}
export function readProjectMutation(value: unknown): ProjectMutation {
  if (!value || typeof value !== "object" || !("action" in value))
    throw new Error("Missing remote action");
  const acquisition = value.action === "fetch" && !("snapshot" in value);
  const extras = acquisition || value.action === "inspect" ? [] : ["snapshot"];
  if (value.action === "add" || value.action === "replace")
    extras.push("locator");
  if (value.action === "upstream") extras.push("upstream");
  const r = exactRecord(value, [
    ...lookupFields,
    ...extras,
    "authorityDigest",
    "deadline",
    "projectId",
    "grantRevision",
    "sourceRevision",
    "checkoutGeneration",
    "fence",
    "action",
    "remoteId",
    "branch",
    "expectedHead",
    "targetDigest",
    "decisionId",
  ]);
  if (
    !r ||
    !matches(r.projectId, id) ||
    !matches(r.authorityDigest, digest) ||
    !matches(r.targetDigest, digest) ||
    !matches(r.decisionId, id) ||
    !isRuntimeEventWatermark(r.grantRevision) ||
    r.grantRevision === "0" ||
    !isRuntimeEventWatermark(r.sourceRevision) ||
    !positive(r.checkoutGeneration) ||
    !positive(r.fence) ||
    typeof r.branch !== "string" ||
    r.branch.length > 512 ||
    !isWorkspaceSourceRef(r.branch) ||
    typeof r.deadline !== "string" ||
    !Number.isFinite(Date.parse(r.deadline)) ||
    new Date(r.deadline).toISOString() !== r.deadline
  )
    throw new Error("Invalid project acquisition claim");
  const scope = {
    ...lookupFromFields(r),
    branch: r.branch,
    authorityDigest: r.authorityDigest,
    deadline: r.deadline,
    projectId: r.projectId,
    grantRevision: r.grantRevision,
    sourceRevision: r.sourceRevision,
    checkoutGeneration: r.checkoutGeneration,
    fence: r.fence,
    decisionId: r.decisionId,
    targetDigest: r.targetDigest,
  };
  let claim: ProjectMutation;
  if (acquisition) {
    if (r.remoteId !== "origin" || !matches(r.expectedHead, GIT_OBJECT_ID))
      throw new Error("Invalid acquisition target");
    claim = {
      ...scope,
      action: "fetch",
      remoteId: "origin",
      expectedHead: r.expectedHead,
    };
  } else claim = { ...scope, ...remoteChange(r) };
  if (projectOperationDigest(claim) !== claim.requestDigest)
    throw new Error("Project request digest mismatch");
  return claim;
}

export function readProjectReceipt(value: unknown): ProjectReceipt {
  if (
    typeof value !== "object" || value === null ||
    !(Object.hasOwn(value, "isolationApplied") || Object.hasOwn(value, "isolationRetirement"))
  )
    return readProjectReceiptBody(value);

  const raw = value as Record<string, unknown>;
  const { isolationApplied, isolationRetirement, ...body } = raw;
  const receipt = readProjectReceiptBody(body);
  const retirement = Object.hasOwn(raw, "isolationRetirement")
    ? parseIsolationRetirement(isolationRetirement)
    : undefined;
  const applied = Object.hasOwn(raw, "isolationApplied")
    ? parseIsolationApplied(isolationApplied)
    : undefined;
  for (const proof of [retirement, applied]) {
    if (
      proof && (
        (proof.owner.kind !== "project_setup" && proof.owner.kind !== "mcp_probe") ||
        proof.owner.operationId !== receipt.operationId ||
        proof.target.storeId !== receipt.storeId ||
        proof.target.workspace !== null
      )
    )
      throw new Error("Project setup isolation evidence has the wrong owner or store");
  }
  if (retirement && receipt.phase === "completed" && !applied)
    throw new Error("Completed protected project setup requires applied isolation evidence");
  if (retirement && applied && (
    retirement.executionId !== applied.executionId ||
    retirement.reason !== "scope_empty" ||
    Date.parse(retirement.observedAt) < Date.parse(applied.appliedAt) ||
    workspaceEvidenceDigest([retirement.owner, retirement.target, retirement.policyDigest]) !==
      workspaceEvidenceDigest([applied.owner, applied.target, applied.policyDigest])
  ))
    throw new Error("Project setup isolation retirement disagrees with the applied scope");

  const result = retirement ? { ...receipt, isolationRetirement: retirement } : receipt;
  if (!applied) return result;
  if (result.phase !== "completed" || result.preview)
    throw new Error("Unexpected applied project setup isolation evidence");
  return { ...result, isolationApplied: applied };
}

function readProjectReceiptBody(value: unknown): ProjectReceipt {
  const keys = [...lookupFields, "phase"];
  const simple = exactRecord(value, keys);
  if (
    simple &&
    (simple.phase === "accepted" ||
      simple.phase === "retired" ||
      simple.phase === "indeterminate")
  )
    return { ...lookupFromFields(simple), phase: simple.phase };
  const discovery = exactRecord(value, [...keys, "result", "preview"]);
  if (discovery?.phase === "completed") {
    const parsed = discoveryReceipt(
      lookupFromFields(discovery),
      readDiscoveryPreview(discovery.preview),
    );
    if (workspaceEvidenceDigest(parsed) !== workspaceEvidenceDigest(value))
      throw new Error("Inspection result mismatch");
    return parsed;
  }
  const completed = exactRecord(value, [...keys, "result"]);
  if (completed?.phase === "completed")
    return {
      ...lookupFromFields(completed),
      phase: "completed",
      result: readProjectObject(completed.result),
    };
  const rejected = exactRecord(value, [...keys, "error"]);
  if (rejected?.phase === "rejected") {
    const e = exactRecord(rejected.error, ["code", "status", "reason"]);
    if (
      e?.code === "CONFIG" &&
      e.status === 422 &&
      e.reason === "source_manifest_invalid"
    )
      return {
        ...lookupFromFields(rejected),
        phase: "rejected",
        error: { status: 422, code: e.code, reason: e.reason },
      };
    if (
      e?.code === "PRECONDITION" &&
      e.status === 413 &&
      e.reason === "source_limit_exceeded"
    )
      return {
        ...lookupFromFields(rejected),
        phase: "rejected",
        error: { status: 413, code: e.code, reason: e.reason },
      };
    if (
      e?.code === "CONFIG" &&
      e.status === 422 &&
      e.reason === "source_locator_unapproved"
    )
      return {
        ...lookupFromFields(rejected),
        phase: "rejected",
        error: { code: e.code, status: e.status, reason: e.reason },
      };
    if (
      e?.code === "PRECONDITION" &&
      e.status === 409 &&
      (e.reason === "project_binding_required" ||
        e.reason === "host_setup_unverified" ||
        e.reason === "mcp_probe_failed")
    )
      return {
        ...lookupFromFields(rejected),
        phase: "rejected",
        error: { code: e.code, status: e.status, reason: e.reason },
      };
    if (
      e?.code === "CONFLICT" &&
      e.status === 409 &&
      e.reason === "non_run_operation_conflict"
    )
      return {
        ...lookupFromFields(rejected),
        phase: "rejected",
        error: { code: e.code, status: e.status, reason: e.reason },
      };
    if (
      e?.code === "EXECUTOR_UNAVAILABLE" &&
      e.status === 503 &&
      (e.reason === "source_unavailable" || e.reason === "effect_unconfirmed")
    )
      return {
        ...lookupFromFields(rejected),
        phase: "rejected",
        error: { code: e.code, status: e.status, reason: e.reason },
      };
  }
  throw new Error("Invalid project receipt");
}

type ConfigScope = Omit<ProjectDisposal, "quiescenceId" | "preservationDigest">;
export type ProjectConfigCommit = ConfigScope &
  Readonly<{
    configRevision: number;
    expectedHead: string;
    indexDigest: string;
    projection: ProjectObject;
  }>;
export type ProjectConfigPush = ConfigScope &
  Readonly<{
    commit: string;
    expectedRemote: string | null;
    ref: string;
    destinationDigest: string;
    decisionId: string;
  }>;
export type ProjectConfigCommand = ProjectConfigCommit | ProjectConfigPush;
export function configOperationDigest(
  input: (
    | Omit<ProjectConfigCommit, "requestDigest">
    | Omit<ProjectConfigPush, "requestDigest">
  ) & { requestDigest?: string },
): string {
  const { requestDigest: _, ...payload } = input;
  return workspaceEvidenceDigest([
    "project-operation.v1",
    "projection" in input ? "config_commit" : "config_push",
    payload,
  ]);
}
export function configDestinationDigest(locator: string, ref: string): string {
  return workspaceEvidenceDigest([
    "project-config-destination.v1",
    locator,
    ref,
  ]);
}
const configKeys = [
  ...lookupFields,
  "authorityDigest",
  "deadline",
  "projectId",
  "grantRevision",
  "sourceRevision",
  "checkoutGeneration",
  "fence",
];
function configScope(r: Record<string, unknown> | null): ConfigScope {
  if (
    !r ||
    !matches(r.projectId, id) ||
    !matches(r.authorityDigest, digest) ||
    !isRuntimeEventWatermark(r.grantRevision) ||
    r.grantRevision === "0" ||
    !isRuntimeEventWatermark(r.sourceRevision) ||
    !positive(r.checkoutGeneration) ||
    !positive(r.fence) ||
    typeof r.deadline !== "string" ||
    !Number.isFinite(Date.parse(r.deadline)) ||
    new Date(r.deadline).toISOString() !== r.deadline
  )
    throw new Error("Invalid config operation owner");
  return {
    ...lookupFromFields(r),
    projectId: r.projectId,
    authorityDigest: r.authorityDigest,
    deadline: r.deadline,
    grantRevision: r.grantRevision,
    sourceRevision: r.sourceRevision,
    checkoutGeneration: r.checkoutGeneration,
    fence: r.fence,
  };
}
export function readConfigCommit(input: unknown): ProjectConfigCommit {
  const r = exactRecord(input, [
    ...configKeys,
    "configRevision",
    "expectedHead",
    "indexDigest",
    "projection",
  ]);
  if (
    !r ||
    !positive(r.configRevision) ||
    !matches(r.expectedHead, GIT_OBJECT_ID) ||
    !matches(r.indexDigest, digest)
  )
    throw new Error("Invalid config commit");
  const claim = {
    ...configScope(r),
    configRevision: r.configRevision,
    expectedHead: r.expectedHead,
    indexDigest: r.indexDigest,
    projection: readProjectObject(r.projection),
  };
  if (
    claim.projection.objectId !== claim.operationId ||
    !claim.projection.byteLength ||
    claim.projection.byteLength > 1048576 ||
    claim.requestDigest !== configOperationDigest(claim)
  )
    throw new Error("Invalid config projection");
  return claim;
}
export function readConfigPush(input: unknown): ProjectConfigPush {
  const r = exactRecord(input, [
    ...configKeys,
    "commit",
    "expectedRemote",
    "ref",
    "destinationDigest",
    "decisionId",
  ]);
  if (
    !r ||
    !matches(r.commit, GIT_OBJECT_ID) ||
    !(r.expectedRemote === null || matches(r.expectedRemote, GIT_OBJECT_ID)) ||
    !matches(r.destinationDigest, digest) ||
    !matches(r.decisionId, id) ||
    typeof r.ref !== "string" ||
    !r.ref.startsWith("refs/heads/") ||
    !isWorkspaceSourceRef(r.ref)
  )
    throw new Error("Invalid config push");
  const claim = {
    ...configScope(r),
    commit: r.commit,
    expectedRemote: r.expectedRemote,
    destinationDigest: r.destinationDigest,
    decisionId: r.decisionId,
    ref: r.ref,
  };
  if (claim.requestDigest !== configOperationDigest(claim))
    throw new Error("Invalid config push digest");
  return claim;
}

export type ProjectSetup = ProjectLookup &
  Readonly<{
    authorityDigest: string;
    projectId: string;
    deadline: string;
    grantRevision: string;
    sourceRevision: string;
    installGeneration: number;
    trustRevision: number;
    materialKey: string;
    physicalKey: string;
    scriptDigest: string;
    packageId: string;
    memberId: string;
    memberRef: string;
    runnerDigest: string;
    projection: ProjectObject;
  }>;

export function setupResourceKey(projectId: string, memberRef: string): string {
  return workspaceEvidenceDigest([
    "capability-resource.v1",
    projectId,
    memberRef,
  ]);
}

export function setupMaterialKey(
  input: Omit<ProjectSetup, "requestDigest" | "materialKey">,
): string {
  return workspaceEvidenceDigest([
    "capability-setup.v1",
    input.projectId,
    input.hostId,
    input.storeId,
    input.physicalKey,
    input.grantRevision,
    input.sourceRevision,
    input.authorityDigest,
    input.installGeneration,
    input.trustRevision,
    input.packageId,
    input.memberId,
    input.memberRef,
    input.projection.sha256,
    input.scriptDigest,
    input.runnerDigest,
  ]);
}

export type ProjectSetupRequest = ProjectSetup & {
  isolationIntent?: IsolationIntent;
};

export function setupOperationDigest(
  input: Omit<ProjectSetupRequest, "requestDigest"> & { requestDigest?: string },
): string {
  const { requestDigest: _, isolationIntent, ...payload } = input;
  return workspaceEvidenceDigest(isolationIntent === undefined
    ? ["project-operation.v1", "dependency_setup", payload]
    : ["project-operation.v1", "protected_dependency_setup", payload, isolationIntent]);
}

export function readProjectSetupRequest(value: unknown): ProjectSetupRequest {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.hasOwn(value, "isolationIntent")
  )
    return readProjectSetup(value);

  const { isolationIntent, ...fields } = value as Record<string, unknown>;
  const intent = parseIsolationIntent(isolationIntent);
  const claim = { ...readProjectSetupFields(fields), isolationIntent: intent };
  if (
    intent.owner.kind !== "project_setup" ||
    intent.owner.operationId !== claim.operationId ||
    intent.owner.scope.projectId !== claim.projectId ||
    intent.target.storeId !== claim.storeId ||
    intent.target.workspace !== null ||
    intent.authorityDigest !== claim.authorityDigest ||
    intent.expiresAt !== claim.deadline
  )
    throw new Error("Protected dependency setup isolation intent does not match operation ownership");
  if (claim.requestDigest !== setupOperationDigest(claim))
    throw new Error("Invalid protected dependency setup digest");
  return claim;
}

export function readProjectSetup(input: unknown): ProjectSetup {
  const claim = readProjectSetupFields(input);
  if (claim.requestDigest !== setupOperationDigest(claim))
    throw new Error("Invalid dependency setup proof");
  return claim;
}

/**
 * Verified parser for compacted terminal protected dependency_setup rows whose
 * private `isolationIntent` was atomically stripped at receipt retirement.
 * Callers must pair this with stored row ownership, `retiredAt`, and digest
 * checks rather than using it for live/unretired delivery or receipt checks.
 */
export function readCompactedProjectSetup(input: unknown): ProjectSetup {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.hasOwn(input, "isolationIntent")
  )
    throw new Error("Compacted dependency setup must not retain isolationIntent");
  return readProjectSetupFields(input);
}

function readProjectSetupFields(input: unknown): ProjectSetup {
  const r = exactRecord(input, [
    ...lookupFields,
    "authorityDigest",
    "deadline",
    "projectId",
    "grantRevision",
    "sourceRevision",
    "installGeneration",
    "trustRevision",
    "materialKey",
    "scriptDigest",
    "physicalKey",
    "packageId",
    "memberId",
    "memberRef",
    "runnerDigest",
    "projection",
  ]);
  if (
    !r ||
    !matches(r.projectId, id) ||
    !matches(r.packageId, id) ||
    !matches(r.memberId, id) ||
    !matches(r.memberRef, id) ||
    !matches(r.authorityDigest, digest) ||
    !matches(r.materialKey, digest) ||
    !matches(r.scriptDigest, digest) ||
    !matches(r.physicalKey, digest) ||
    !matches(r.runnerDigest, digest) ||
    !positive(r.installGeneration) ||
    !positive(r.trustRevision) ||
    !isRuntimeEventWatermark(r.grantRevision) ||
    r.grantRevision === "0" ||
    !isRuntimeEventWatermark(r.sourceRevision) ||
    typeof r.deadline !== "string" ||
    !Number.isFinite(Date.parse(r.deadline)) ||
    new Date(r.deadline).toISOString() !== r.deadline
  )
    throw new Error("Invalid dependency setup scope");
  const command: ProjectSetup = {
    ...lookupFromFields(r),
    projectId: r.projectId,
    authorityDigest: r.authorityDigest,
    deadline: r.deadline,
    grantRevision: r.grantRevision,
    sourceRevision: r.sourceRevision,
    installGeneration: r.installGeneration,
    trustRevision: r.trustRevision,
    materialKey: r.materialKey,
    scriptDigest: r.scriptDigest,
    physicalKey: r.physicalKey,
    packageId: r.packageId,
    memberId: r.memberId,
    memberRef: r.memberRef,
    runnerDigest: r.runnerDigest,
    projection: readProjectObject(r.projection),
  };
  if (
    command.projection.objectId !== command.operationId ||
    !command.projection.byteLength ||
    command.physicalKey !==
      setupResourceKey(command.projectId, command.memberRef) ||
    command.materialKey !== setupMaterialKey(command)
  )
    throw new Error("Invalid dependency setup proof");
  return command;
}

export type ProjectMcpProbe = ProjectLookup &
  RunnerProbeScope &
  Readonly<{
    authorityDigest: string;
    deadline: string;
    bindingId: string;
    serverId: string;
    transport: "stdio" | "sse" | "http";
    projection: ProjectObject;
    requiredTools?: readonly string[];
    isolationIntent?: IsolationIntent;
  }>;

const MCP_REQUIRED_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;

export function projectMcpProbeDigest(
  input: Omit<ProjectMcpProbe, "requestDigest"> & { requestDigest?: string },
): string {
  const { requestDigest: _, isolationIntent, ...payload } = input;
  return workspaceEvidenceDigest(
    isolationIntent === undefined
      ? ["project-operation.v1", "mcp_probe", payload]
      : ["project-operation.v1", "protected_mcp_probe", payload, isolationIntent],
  );
}
export const projectMcpProbeRequestDigest = projectMcpProbeDigest;

export function readProjectMcpProbe(value: unknown): ProjectMcpProbe {
  const baseKeys = [
    ...lookupFields,
    "authorityDigest",
    "deadline",
    "projectId",
    "sourceRevision",
    "grantRevision",
    "runnerId",
    "runnerRevision",
    "approvedProfile",
    "bindingId",
    "serverId",
    "transport",
    "projection",
  ] as const;
  const isObject =
    value !== null && typeof value === "object" && !Array.isArray(value);
  const hasTools = isObject && Object.hasOwn(value, "requiredTools");
  const hasIsolationIntent = isObject && Object.hasOwn(value, "isolationIntent");
  const r = exactRecord(value, [
    ...baseKeys,
    ...(hasTools ? ["requiredTools"] : []),
    ...(hasIsolationIntent ? ["isolationIntent"] : []),
  ]);
  if (
    !r ||
    !matches(r.authorityDigest, digest) ||
    !matches(r.projectId, id) ||
    !matches(r.bindingId, id) ||
    !matches(r.serverId, id) ||
    !matches(r.runnerId, id) ||
    !matches(r.runnerRevision, digest) ||
    !matches(r.approvedProfile, digest) ||
    !isRuntimeEventWatermark(r.sourceRevision) ||
    !isRuntimeEventWatermark(r.grantRevision) ||
    r.grantRevision === "0" ||
    (r.transport !== "stdio" &&
      r.transport !== "sse" &&
      r.transport !== "http") ||
    typeof r.deadline !== "string" ||
    !Number.isFinite(Date.parse(r.deadline)) ||
    new Date(r.deadline).toISOString() !== r.deadline
  )
    throw new Error("Invalid project MCP probe");
  let requiredTools: readonly string[] | undefined;
  if (hasTools) {
    if (
      !Array.isArray(r.requiredTools) ||
      r.requiredTools.length === 0 ||
      r.requiredTools.length > 32 ||
      !r.requiredTools.every(
        (name): name is string =>
          typeof name === "string" && MCP_REQUIRED_TOOL_NAME.test(name),
      )
    )
      throw new Error("Invalid project MCP probe");
    requiredTools = r.requiredTools;
  }
  let isolationIntent: IsolationIntent | undefined;
  if (hasIsolationIntent) {
    isolationIntent = parseIsolationIntent(r.isolationIntent);
  }
  const command: ProjectMcpProbe = {
    ...lookupFromFields(r),
    authorityDigest: r.authorityDigest,
    deadline: r.deadline,
    projectId: r.projectId,
    grantRevision: r.grantRevision,
    sourceRevision: r.sourceRevision,
    runnerId: r.runnerId,
    runnerRevision: r.runnerRevision,
    approvedProfile: r.approvedProfile,
    bindingId: r.bindingId,
    serverId: r.serverId,
    transport: r.transport,
    projection: readProjectObject(r.projection),
    ...(requiredTools ? { requiredTools } : {}),
    ...(isolationIntent ? { isolationIntent } : {}),
  };
  if (
    isolationIntent &&
    (isolationIntent.owner.kind !== "mcp_probe" ||
      isolationIntent.owner.operationId !== command.operationId ||
      isolationIntent.owner.scope.kind !== "project" ||
      isolationIntent.owner.scope.projectId !== command.projectId ||
      isolationIntent.target.storeId !== command.storeId ||
      isolationIntent.target.workspace !== null ||
      isolationIntent.authorityDigest !== command.authorityDigest ||
      isolationIntent.expiresAt !== command.deadline)
  )
    throw new Error("Protected MCP probe isolation intent does not match operation ownership");
  if (
    command.projection.objectId !== command.operationId ||
    !command.projection.byteLength ||
    command.projection.byteLength > 65536 ||
    command.requestDigest !== projectMcpProbeDigest(command)
  )
    throw new Error("Invalid MCP probe material");
  return command;
}

const settlementPurposes = [
  "mcp_probe",
  "dependency_setup",
  "remote_mutation",
  "registration_inspect",
  "config_commit",
  "config_push",
  "checkout_disposal",
] as const;
export type ProjectSettlement = ProjectLookup &
  Readonly<{
    purpose: (typeof settlementPurposes)[number];
    ownerId: string;
    authorityDigest: string;
    setupRequest?: ProjectSetupRequest & Readonly<{ isolationIntent: IsolationIntent }>;
  }>;
export function readProjectSettlement(value: unknown): ProjectSettlement {
  const includesSetup = typeof value === "object" && value !== null && Object.hasOwn(value, "setupRequest");
  const row = exactRecord(value, [
    ...lookupFields,
    "purpose",
    "ownerId",
    "authorityDigest",
    ...(includesSetup ? ["setupRequest"] : []),
  ]);
  const purpose = settlementPurposes.find((item) => item === row?.purpose);
  if (
    !row ||
    !purpose ||
    !matches(row.ownerId, id) ||
    !matches(row.authorityDigest, digest)
  )
    throw new Error("Invalid project settlement identity");

  const settlement = {
    ...lookupFromFields(row),
    purpose,
    ownerId: row.ownerId,
    authorityDigest: row.authorityDigest,
  };
  if (!includesSetup) return settlement;

  const setupRequest = readProjectSetupRequest(row.setupRequest);
  const { isolationIntent } = setupRequest;
  if (
    purpose !== "dependency_setup" ||
    setupRequest.operationId !== settlement.operationId ||
    setupRequest.hostId !== settlement.hostId ||
    setupRequest.storeId !== settlement.storeId ||
    setupRequest.requestDigest !== settlement.requestDigest ||
    setupRequest.projectId !== settlement.ownerId ||
    setupRequest.authorityDigest !== settlement.authorityDigest ||
    !isolationIntent ||
    isolationIntent.owner.kind !== "project_setup" ||
    isolationIntent.owner.operationId !== setupRequest.operationId ||
    isolationIntent.owner.scope.projectId !== setupRequest.projectId ||
    isolationIntent.target.storeId !== setupRequest.storeId ||
    isolationIntent.target.workspace !== null ||
    isolationIntent.authorityDigest !== setupRequest.authorityDigest ||
    isolationIntent.expiresAt !== setupRequest.deadline
  )
    throw new Error("Protected setup settlement does not match its original authority");
  return { ...settlement, setupRequest: { ...setupRequest, isolationIntent } };
}

export const projectOperationNames = [
  "transferProjectWindow",
  "manageProjectRemotes",
  "disposeProjectCheckout",
  "observeProjectChecks",
  "probeProjectMcp",
  "runProjectSetup",
  "persistProjectConfig",
  "pushProjectConfig",
  "inspectRegistrationSource",
  "getProjectOperationReceipt",
  "settleProjectOperation",
  "retireProjectOperation",
] as const;
export type ProjectControl =
  | { operation: "inspectRegistrationSource"; arguments: [Discovery] }
  | { operation: "transferProjectWindow"; arguments: [TransferWindow] }
  | { operation: "observeProjectChecks"; arguments: [ProjectChecks] }
  | { operation: "probeProjectMcp"; arguments: [ProjectMcpProbe] }
  | { operation: "runProjectSetup"; arguments: [ProjectSetupRequest] }
  | { operation: "persistProjectConfig"; arguments: [ProjectConfigCommit] }
  | { operation: "pushProjectConfig"; arguments: [ProjectConfigPush] }
  | { operation: "disposeProjectCheckout"; arguments: [ProjectDisposal] }
  | { operation: "manageProjectRemotes"; arguments: [ProjectMutation] }
  | { operation: "getProjectOperationReceipt"; arguments: [ProjectLookup] }
  | { operation: "settleProjectOperation"; arguments: [ProjectSettlement] }
  | { operation: "retireProjectOperation"; arguments: [ProjectRetirement] };
export type ProjectOperationRelay = Readonly<{
  operation: ProjectControl["operation"];
  arguments: [operationId: string, requestDigest: string, claimToken: string];
}>;

export function isProjectControl(value: {
  operation: string;
}): value is ProjectControl {
  return projectOperationNames.some((method) => method === value.operation);
}

export function isProjectRelay(value: unknown): value is ProjectOperationRelay {
  const row = exactRecord(value, ["operation", "arguments"]);
  if (
    !row ||
    !projectOperationNames.some((method) => method === row.operation) ||
    !Array.isArray(row.arguments) ||
    row.arguments.length !== 3
  )
    return false;
  const [operationId, requestDigest, proof] = row.arguments;
  return (
    matches(operationId, uuid) &&
    (matches(requestDigest, digest) ||
      (row.operation === "observeProjectChecks" &&
        matches(requestDigest, /^pr:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u))) &&
    (row.operation === "observeProjectChecks"
      ? typeof proof === "string" &&
        proof.length === 24 &&
        Number.isFinite(Date.parse(proof)) &&
        new Date(proof).toISOString() === proof
      : matches(
          proof,
          row.operation === "retireProjectOperation" ? digest : uuid,
        ))
  );
}
