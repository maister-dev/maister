import { describe, expect, it } from "vitest";

import type { Db } from "../db";
import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";

import { isolationPolicyDigest, parseEffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";
import { workspaceCommandRequestDigest, workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { assertWorkspaceIsolationReceiptPeer, assertWorkspaceReceipt, dispatchableWorkspaceWorkloadRequest, retainedWorkspaceWorkloadRequest } from "../workspace-prepare-delivery";
import { hasPendingStopBlockingCommands } from "../workspace-stop";
import { WorkspaceCommandReceiptSchema } from "../workspace-prepare-schema";

const id = "7ee0d0c7-a834-4991-82f8-f33c217c1d88";
const assignmentId = "a963182a-2f6c-4ec4-8413-8057f28246c2";
const eventId = "57b886f8-0ad6-4d9d-a648-5c846dcb7eec";
const streamId = "6511eeb0-db47-4b3a-9b8d-b60c6885d5a0";
const issuedAt = "2026-01-01T00:00:00.000Z";
const owner = { kind: "assignment", hostKey: "fixture_host", runId: "run", assignmentId, assignmentEpoch: 1 } as const;
const target = { kind: "workspace", handle: `ws_${"f".repeat(32)}`, generation: 1 } as const;
const policy = parseEffectiveIsolationPolicy({
  version: 1, workspace: "worktree", network: "none", hardLimits: [],
  limits: { timeoutMs: 1_000, memoryBytes: 1_000_000, processes: 4, cpuMillicores: 1_000 },
  destinationIds: [], serviceIds: [], toolIds: [], mcpIds: [], readOnlyRootIds: [], writableRootIds: [],
});
const proof = {
  version: 1,
  owner: { kind: "workspace_command", commandId: id, runId: owner.runId, assignmentId, assignmentEpoch: 1 },
  target: { hostKey: owner.hostKey, storeId: "fixture_host", bootId: streamId, capabilityDigest: "b".repeat(64), workspace: { id: target.handle, generation: 1 } },
  policyDigest: isolationPolicyDigest(policy),
  authorityDigest: "c".repeat(64),
} as const;
const intent = { ...proof, policy, expiresAt: "2026-01-01T00:01:00.000Z" };
const applied = { ...proof, executionId: streamId, driver: "darwin_seatbelt", class: "isolated", appliedAt: issuedAt } as const;
const retirement = {
  version: 1, owner: proof.owner, target: proof.target, policyDigest: proof.policyDigest,
  executionId: applied.executionId, evidenceDigest: "d".repeat(64),
  observedAt: "2026-01-01T00:00:01.000Z", reason: "scope_empty",
} as const;
const payload = { generation: 1, workload: "cli", declarationId: "test", inputGeneration: 1, inputDigest: "a".repeat(64) } as const;
const binding = { operationId: "stageCRunWorkload", target } as const;
const identity = { id, kind: "workspace.run", issuedAt } as const;
const legacyResult = {
  generation: 1, processOutcome: "exited", exitCode: 0, signal: null, checkValidity: "notRequested",
  outputState: "sealed", objects: [], quiescence: "proved",
} as const;

function fixture(commandPayload: Record<string, unknown>, result: Record<string, unknown>) {
  const command = {
    id, kind: identity.kind, createdAt: new Date(issuedAt), runId: owner.runId, targetSessionId: target.handle,
    executionAssignmentId: assignmentId, assignmentEpoch: owner.assignmentEpoch, payload: commandPayload,
  } as ExecutionCommand;
  const requestSha256 = workspaceCommandRequestDigest(
    { workspaceProtocol: 1, owner, command: identity, payload: { ...payload, ...commandPayload } }, binding,
  );
  const receipt = {
    ...binding, phase: "completed", commandId: id, owner, requestSha256,
    streamId, eventId, outcomeSha256: workspaceEvidenceDigest({ result }), result,
  };

  return { command, receipt };
}

describe("workspace workload receipt isolation", () => {
  it("authenticates fresh Flow setup results without exporting private setup outputs", () => {
    const setup = { ...payload, workload: "setup", declarationId: "flow:setup", isolationIntent: intent };
    const success = { ...legacyResult, isolationApplied: applied };
    const verify = (request: Record<string, unknown>, result: Record<string, unknown>) => {
      const { command, receipt } = fixture(request, result);
      assertWorkspaceReceipt(command, owner.hostKey,
        WorkspaceCommandReceiptSchema.parse({ ...receipt, isolationRetirement: retirement }));
    };
    verify(setup, success);
    verify(setup, { ...success, exitCode: 2, checkValidity: "unavailable", outputState: "unavailable" });
    verify(setup, { ...success, processOutcome: "signalled", exitCode: null, signal: "SIGTERM",
      checkValidity: "unavailable", outputState: "truncated" });
    expect(() => verify(setup, { ...success, checkValidity: "unavailable", outputState: "unavailable" })).toThrow(/isolation/i);
    expect(() => verify(setup, { ...success, setupReused: true })).toThrow(/isolation/i);
    expect(() => verify(setup, { ...success, exitCode: 2 })).toThrow(/isolation/i);
    expect(() => verify({ ...setup, declarationId: "probe:0" }, success)).toThrow(/isolation/i);
    expect(() => verify({ ...setup, artifactKeys: ["a".repeat(64)] }, success)).toThrow(/Invalid execution-host workspace workload/);
  });

  it("round-trips strict public evidence and authenticates it against retained request data", () => {
    const { command, receipt } = fixture({ ...payload, isolationIntent: intent }, { ...legacyResult, isolationApplied: applied });

    expect(retainedWorkspaceWorkloadRequest(command, owner.hostKey).payload.isolationIntent).toEqual(intent);
    expect(() => dispatchableWorkspaceWorkloadRequest(command, owner.hostKey)).toThrow(/protected/i);
    const receiptWithRetirement = { ...receipt, isolationRetirement: retirement };
    const parsed = WorkspaceCommandReceiptSchema.parse(receiptWithRetirement);
    expect(parsed).toEqual(receiptWithRetirement);
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, parsed)).not.toThrow();
    const altered = WorkspaceCommandReceiptSchema.parse({ ...receiptWithRetirement, requestSha256: "0".repeat(64) });
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, altered)).toThrow(/original command/);
    expect(WorkspaceCommandReceiptSchema.safeParse({
      ...receipt, result: { ...receipt.result, isolationApplied: { ...applied, pid: 5 } },
    }).success).toBe(false);
  });

  it("holds protected refusal until matching no-start or retirement evidence is present", () => {
    const { command, receipt } = fixture({ ...payload, isolationIntent: intent }, legacyResult);
    const { result: _result, ...base } = receipt;
    const refusal = { code: "PRECONDITION", message: "Workload refused", details: { reason: "isolation_unavailable" } };
    const rejected = { ...base, phase: "rejected", refusal, outcomeSha256: workspaceEvidenceDigest({ refusal }) };
    const unsigned = WorkspaceCommandReceiptSchema.parse(rejected);
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, unsigned)).toThrow(/isolation/i);
    const proved = WorkspaceCommandReceiptSchema.parse({ ...rejected, isolationRetirement: retirement });
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, proved)).not.toThrow();
    const { executionId: _executionId, ...retirementWithoutExecution } = retirement;
    const noStart = WorkspaceCommandReceiptSchema.parse({
      ...rejected, isolationRetirement: { ...retirementWithoutExecution, reason: "no_start" },
    });
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, noStart)).not.toThrow();
    const mismatched = WorkspaceCommandReceiptSchema.parse({
      ...rejected, isolationRetirement: { ...retirement, policyDigest: "e".repeat(64) },
    });
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, mismatched)).toThrow(/isolation/i);
  });

  it("still accepts a legacy receipt for a legacy request", () => {
    const { command, receipt } = fixture(payload, legacyResult);
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, WorkspaceCommandReceiptSchema.parse(receipt))).not.toThrow();
  });

  it.each([
    ["unexpected application", undefined, applied, undefined],
    ["unexpected retirement", undefined, undefined, retirement],
    ["missing application", intent, undefined, retirement],
    ["missing retirement", intent, applied, undefined],
    ["boot change in place of scope emptiness", intent, applied, { ...retirement, reason: "boot_changed" }],
    ["different retired execution", intent, applied, { ...retirement, executionId: eventId }],
    ["different applied authority", intent, { ...applied, authorityDigest: "d".repeat(64) }, retirement],
    ["different host boot", intent, { ...applied, target: { ...applied.target, bootId: eventId } }, retirement],
  ] as const)("rejects %s", (_reason, isolationIntent, isolationApplied, isolationRetirement) => {
    const { command, receipt } = fixture(
      isolationIntent ? { ...payload, isolationIntent } : payload,
      isolationApplied ? { ...legacyResult, isolationApplied } : legacyResult,
    );
    const parsed = WorkspaceCommandReceiptSchema.parse({ ...receipt, isolationRetirement });
    expect(() => assertWorkspaceReceipt(command, owner.hostKey, parsed)).toThrow(/isolation/i);
  });
});

it("holds protected Stop for legacy cancellation or completion and releases on the original proof", () => {
  const { command } = fixture({ ...payload, isolationIntent: intent }, legacyResult);
  const finished = { ...command, state: "succeeded", transportState: "acknowledged", attempts: 1, result: legacyResult } as const;
  const cancellation = {
    ...finished, kind: "workspace.cancel", payload: { targetCommandId: command.id },
    result: { targetCommandId: command.id, quiescence: "proved" },
  } as const;
  expect(hasPendingStopBlockingCommands([finished, cancellation])).toBe(true);
  expect(hasPendingStopBlockingCommands([{
    ...finished, result: { ...legacyResult, isolationApplied: applied, isolationRetirement: retirement, eventId },
  }])).toBe(false);
  expect(hasPendingStopBlockingCommands([{
    ...finished, state: "failed", result: null, lastError: { eventId, isolationRetirement: retirement },
  }])).toBe(false);
  const unsent = {
    ...finished, state: "failed", result: null, transportState: "not_sent",
    lastError: { details: { transport: "not_sent" } },
  } as const;
  expect(hasPendingStopBlockingCommands([unsent])).toBe(true);
  const { executionId: _executionId, ...retirementWithoutExecution } = retirement;
  expect(hasPendingStopBlockingCommands([{
    ...unsent,
    lastError: {
      ...unsent.lastError,
      isolationRetirement: { ...retirementWithoutExecution, reason: "no_start" },
    },
  }])).toBe(false);
});

it("reads historical proof only from a qualified direct peer with the original store", async () => {
  const { command } = fixture({ ...payload, isolationIntent: intent }, legacyResult);
  const host = (storeId: string, isolationEnabled = true): ExecutionHost => ({
    kind: "local_direct", id, hostKey: owner.hostKey, lastBootId: eventId,
    displayName: "Fixture host", transport: { kind: "local_direct" },
    readiness: "ready", readinessReason: null, retiredAt: null,
    lastSeenAt: new Date(issuedAt), registeredAt: new Date(issuedAt), updatedAt: new Date(issuedAt),
    capabilities: {
      capabilityEvidence: { evidenceVersion: 1, sourceMode: "direct", bootId: eventId, storeId, observedAt: issuedAt },
      ...(isolationEnabled && { isolation: {
        version: 1, hostKey: owner.hostKey, storeId, bootId: eventId, build: "fixture-build",
        os: "darwin", osVersion: "26.0", arch: "arm64", driver: "darwin_seatbelt", driverVersion: "1",
        profiles: [{ workloadClass: "workspace_command", workspace: "worktree", network: "none", hardLimits: [] }],
      } }),
    },
  });
  const db = {} as Db;

  await expect(assertWorkspaceIsolationReceiptPeer(db, command, host(proof.target.storeId))).resolves.toBeUndefined();
  await expect(assertWorkspaceIsolationReceiptPeer(db, command, host("replacement-store"))).rejects.toThrow(/peer/);
  await expect(assertWorkspaceIsolationReceiptPeer(db, command, host(proof.target.storeId, false))).rejects.toThrow(/peer/);
});
