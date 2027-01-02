import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parse } from "yaml";

import { CommandEvidenceError, parseCommandEventPayloadV2, parseCommandReceiptV2, type CommandReceiptV2 } from "../command-evidence.ts";
import { CAPABILITY_PROFILE_V2 } from "../execution-host-address.ts";
import { isConversationIsolation } from "../conversation-session.ts";
import {
  effectiveExecutionHostOperations,
  parseWorkspaceWorkloadControlRequest,
  permitsExecutionHostControl,
  readWssCommand,
} from "../execution-host-control.ts";
import catalog from "../execution-host-operations.json" with { type: "json" };
import { connectorCapabilities, intersectOperations, workloadTokens } from "../execution-host-profile.ts";
import {
  projectLookup,
  projectMcpProbeDigest,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../execution-host-project-operation.ts";
import {
  isolationCapabilityDigest,
  parseIsolationApplied,
  parseIsolationCapability,
  parseIsolationIntent,
  parseIsolationRetirement,
  type IsolationApplied,
  type IsolationCapability,
  type IsolationIntent,
} from "../execution-isolation.ts";
import {
  EXECUTION_HOST_CAPABILITY_LIMITS,
  EXECUTION_HOST_DATA_PLANE_VERSION,
  parseExecutionHostCapabilities,
} from "../structured-ask-capability.ts";
import { WORKSPACE_RUN_OPERATION, workspaceCommandRequestDigest } from "../workspace-prepare.ts";

type Fixture = {
  "x-negotiation": { token: string; optionalMethods: string[] };
  "x-examples": {
    protectedCreate: {
      capability: IsolationCapability;
      wssCommand: Record<string, unknown>;
      request: {
        command: { issuedAt: string; id: string };
        fence: { hostKey: string; assignmentEpoch: number; assignmentId: string; runId: string };
        payload: { isolationIntent: IsolationIntent; executionWorkspaceId: string };
      };
      response: { body: { isolationApplied: IsolationApplied } };
      receipt: CommandReceiptV2;
    };
    legacyCreate: { request: unknown };
    stopConfirmed: { isolationRetirement: unknown };
    noStartConfirmed: { isolationRetirement: unknown };
  };
};
const profile: Fixture = parse(readFileSync(new URL("../../docs/api/execution-isolation.schema.yaml", import.meta.url), "utf8"));
const { protectedCreate, legacyCreate, stopConfirmed, noStartConfirmed } = profile["x-examples"];
const { capability, wssCommand, request } = protectedCreate;
const token = profile["x-negotiation"].token;
const base = {
  dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
  hostKey: capability.hostKey,
  bootId: capability.bootId,
  storeId: capability.storeId,
  eventStream: true,
  asyncPrompt: true,
  runtimeObjects: true,
  limits: EXECUTION_HOST_CAPABILITY_LIMITS,
};

test("conversation isolation permits only the bounded provider grant on the default slot", () => {
  const intent = request.payload.isolationIntent;
  const policy: IsolationIntent["policy"] = {
    ...intent.policy,
    workspace: "none", network: "allowlist", destinationIds: ["anthropic-api"],
    serviceIds: [], toolIds: [], mcpIds: [], readOnlyRootIds: [], writableRootIds: [], hardLimits: [],
    limits: { ...intent.policy.limits, timeoutMs: 300_000 },
  };
  const input = { ...intent, policy };
  assert.equal(isConversationIsolation(input), true);
  for (const overrides of [
    { network: "public" }, { workspace: "repo_read" }, { destinationIds: [] },
    { destinationIds: ["anthropic-api", "other"] }, { serviceIds: ["stand"] },
    { toolIds: ["Read"] }, { mcpIds: ["maister"] }, { readOnlyRootIds: ["root"] },
    { writableRootIds: ["root"] }, { hardLimits: ["cpuMillicores"] },
    { limits: { ...policy.limits, timeoutMs: 300_001 } },
    { limits: { ...policy.limits, cpuMillicores: 9 } },
  ] satisfies Partial<IsolationIntent["policy"]>[]) {
    assert.equal(isConversationIsolation({ ...input, policy: { ...policy, ...overrides } }), false, JSON.stringify(overrides));
  }
});

test("capability discovery accepts a closed isolation profile bound to the addressed host, store and boot", () => {
  const response = { ...base, isolation: capability };
  assert.deepEqual(parseExecutionHostCapabilities(response), { ok: true, value: response });
  assert.deepEqual(parseExecutionHostCapabilities(base), { ok: true, value: base });
  for (const extra of [
    { hostKey: "other-host" }, { bootId: capability.storeId }, { storeId: "other-store" },
    { driver: "linux_bwrap" }, { profiles: [] }, { profiles: [...capability.profiles, ...capability.profiles] },
    { profiles: [{ ...capability.profiles[0], unknown: true }] }, { path: "/private" },
  ]) {
    assert.equal(parseExecutionHostCapabilities({ ...base, isolation: { ...capability, ...extra } }).ok, false);
  }
});

test("WSS and polling refuse protected commands on legacy leases and preserve legacy create", () => {
  const protectedRequest = readWssCommand(wssCommand).payload;
  const legacy = readWssCommand({ ...wssCommand, payload: { operation: "createSession", arguments: [legacyCreate.request] } }).payload;
  for (const mode of ["wss", "httpsPoll"] as const) {
    const methods = ["capabilities", CAPABILITY_PROFILE_V2, "createSession", connectorCapabilities.ledger];
    const oldPeer = effectiveExecutionHostOperations(mode, methods);
    assert.equal(permitsExecutionHostControl(oldPeer, legacy), true);
    assert.equal(permitsExecutionHostControl(oldPeer, protectedRequest), false);
    const negotiated = effectiveExecutionHostOperations(mode, [...methods, token]);
    assert.ok(negotiated.includes(token));
    assert.equal(permitsExecutionHostControl(negotiated, protectedRequest), true);
    assert.equal(permitsExecutionHostControl(negotiated.filter(k => k !== CAPABILITY_PROFILE_V2), protectedRequest), false);
  }
  assert.ok(workloadTokens.includes(token));
  const variants = Object.values(catalog.additionalWorkloadVariants).filter(v => v.token === token);
  assert.deepEqual(variants.map(v => v.method).sort(), profile["x-negotiation"].optionalMethods.toSorted());
  assert.ok(variants.every(variant => !variant.required));
  assert.deepEqual(intersectOperations(["createSession", token], ["createSession"]), ["createSession"]);
  assert.deepEqual(intersectOperations(["steer", token], ["steer", token]), []);
});

test("wire readers retain policy, driver and retirement identities and refuse altered create authority", () => {
  const intent = parseIsolationIntent(request.payload.isolationIntent);
  const applied = parseIsolationApplied(protectedCreate.response.body.isolationApplied);
  assert.equal(isolationCapabilityDigest(capability), intent.target.capabilityDigest);
  assert.notEqual(isolationCapabilityDigest({ ...capability, driverVersion: "new" }), intent.target.capabilityDigest);
  assert.equal(parseIsolationRetirement(stopConfirmed.isolationRetirement).executionId, applied.executionId);
  const noStart = parseIsolationRetirement(noStartConfirmed.isolationRetirement);
  assert.throws(() => parseIsolationRetirement({ ...noStart, executionId: applied.executionId }));
  assert.throws(() => parseIsolationApplied({ ...applied, hostSessionId: undefined }));
  assert.throws(() => parseIsolationApplied({ ...applied, pid: 10 }));
  for (const isolationIntent of [
    null, { ...intent, policyDigest: "0".repeat(64) },
    { ...intent, target: { ...intent.target, workspace: null } },
    { ...intent, owner: { ...intent.owner, assignmentEpoch: 7 } },
    { ...intent, owner: { ...intent.owner, commandId: applied.executionId } },
  ]) {
    const command = { ...request, payload: { ...request.payload, isolationIntent } };
    assert.throws(() => readWssCommand({ ...wssCommand, payload: { operation: "createSession", arguments: [command] } }));
  }
});

test("project agent conversation creation is never relayed through outbound WSS or polling", () => {
  const command = {
    ...request,
    payload: { ...request.payload, purpose: "project_agent_conversation" },
  };
  assert.throws(() => readWssCommand({
    ...wssCommand, payload: { operation: "createSession", arguments: [command] },
  }));
});

test("protected receipt retirement preserves the result and binds proof to the original create", () => {
  const applied = protectedCreate.response.body.isolationApplied;
  const original = parseCommandReceiptV2(protectedCreate.receipt);

  assert.ok(original.terminal);
  assert.deepEqual(original.terminal.result, protectedCreate.response.body);
  const isolationRetirement = parseIsolationRetirement(stopConfirmed.isolationRetirement);
  const read = { ...original, isolationRetirement };

  assert.deepEqual(parseCommandReceiptV2(read), read);
  const proofAbsent = { ...original, phase: "accepted", httpStatus: 202, terminal: null };

  assert.deepEqual(parseCommandReceiptV2(proofAbsent), proofAbsent);
  for (const bad of [
    { ...isolationRetirement, executionId: request.command.id },
    { ...isolationRetirement, owner: { ...applied.owner, slot: "changed-slot" } },
    { ...isolationRetirement, target: { ...applied.target, storeId: "other-store" } },
    { ...isolationRetirement, target: { ...applied.target, workspace: null } },
    { ...isolationRetirement, pid: 42 },
    noStartConfirmed.isolationRetirement,
  ])
    assert.throws(() => parseCommandReceiptV2({ ...original, isolationRetirement: bad }));
  assert.throws(() => parseCommandReceiptV2({ ...read, kind: "session.delete" }));
  assert.throws(() => parseCommandReceiptV2({
    ...read, terminal: { ...original.terminal, result: { ...original.terminal.result, sessionId: request.command.id } },
  }));
  const compacted = { ...read, terminal: { ...original.terminal, result: { retired: true } } };
  const acceptedWithRetirement = { ...proofAbsent, isolationRetirement: noStartConfirmed.isolationRetirement };
  const rejectedNoStart = {
    ...original,
    phase: "rejected",
    httpStatus: 409,
    terminal: {
      outcomeVersion: 2,
      status: "failed",
      eventId: original.terminal.eventId,
      streamId: original.terminal.streamId,
      sequence: original.terminal.sequence,
      result: null,
      error: { code: "PRECONDITION", message: "Isolation unavailable" },
    },
    isolationRetirement: noStartConfirmed.isolationRetirement,
  };

  assert.deepEqual(parseCommandReceiptV2(compacted), compacted);
  assert.throws(
    () => parseCommandReceiptV2(acceptedWithRetirement),
    (err: unknown) => err instanceof CommandEvidenceError && err.reason === "retirement_phase",
  );
  assert.deepEqual(parseCommandReceiptV2(rejectedNoStart), rejectedNoStart);
});

test("a v2 command event can reject a protected create before a session exists", () => {
  const position = {
    eventId: "156ec0ed-e37d-5b68-acdb-34d8206cc873",
    streamId: "76103277-0889-49d7-87f1-f0fd2f5f5922",
    sequence: "42",
    hostSessionId: null,
  };
  const { hostSessionId, ...terminalPosition } = position;
  const rejection = {
    commandId: request.command.id,
    sourceCommandId: request.command.id,
    kind: "session.create",
    phase: "rejected",
    requestSchema: "maister.command.request.v2",
    requestSha256: "a".repeat(64),
    terminal: {
      ...terminalPosition,
      outcomeVersion: 2,
      status: "failed",
      result: null,
      error: { code: "PRECONDITION", message: "Create refused", details: { reason: "isolation_unavailable" } },
    },
  };

  assert.deepEqual(parseCommandEventPayloadV2(rejection, position), rejection);
  assert.throws(() => parseCommandEventPayloadV2(rejection, { ...position, hostSessionId: request.command.id }));
  assert.throws(() => parseCommandEventPayloadV2(rejection, { ...position, sequence: "43" }));
  for (const change of [
    { phase: "accepted", terminal: null },
    { phase: "completed", terminal: { ...rejection.terminal, status: "succeeded", result: {}, error: null } },
    { sourceCommandId: position.eventId },
    { sourceMonotonicId: 1 },
    { sessionName: "default" },
    { nodeAttemptId: position.eventId },
  ])
    assert.throws(() => parseCommandEventPayloadV2({ ...rejection, ...change }, position));
});

test("bound follow-ups and workspace commands compose with the existing per-method checks", () => {
  const { command, fence, payload } = request;
  const { executionId, policyDigest } = protectedCreate.response.body.isolationApplied;
  const isolationBinding = { version: 1, createCommandId: command.id, executionId, policyDigest };
  for (const [operation, kind, body] of [
    ["startPrompt", "session.prompt", { stepId: "plan", prompt: "hello" }],
    ["deliverInput", "session.input", { kind: "permission", action: "cancel", requestId: executionId }],
    ["steer", "session.steer", { parentCommandId: executionId, contentBlocks: [{ type: "text", text: "edit" }] }],
    ["checkpointSession", "session.checkpoint", {}],
  ] as const) {
    const bound = { command: { ...command, kind }, fence, payload: { ...body, isolationBinding } };
    const frame = { operation, arguments: ["session", bound] };
    const parsed = readWssCommand({ ...wssCommand, payload: frame }).payload;
    assert.deepEqual(parsed, frame);
    const old = [operation, "capabilities", CAPABILITY_PROFILE_V2, "session.steer.v1"];
    assert.equal(permitsExecutionHostControl(old, parsed), false);
    assert.equal(permitsExecutionHostControl([...old, token], parsed), true);
    if (operation === "steer")
      assert.equal(permitsExecutionHostControl([operation, "capabilities", CAPABILITY_PROFILE_V2, token], parsed), false);
  }
  const { hostKey, ...assignment } = fence;
  const workload = {
    workspaceProtocol: 1, owner: { ...assignment, hostKey, kind: "assignment" },
    command: { ...command, kind: "workspace.run" },
    payload: {
      workload: "cli", generation: 1, declarationId: "test", inputGeneration: 1, inputDigest: "a".repeat(64),
      isolationIntent: { ...payload.isolationIntent, owner: { ...assignment, kind: "workspace_command", commandId: command.id } },
    },
  };
  const frame = { operation: "sendWorkspaceWorkload", arguments: [payload.executionWorkspaceId, workload] };
  const parsed = readWssCommand({ ...wssCommand, payload: frame }).payload;
  assert.deepEqual(parsed, frame);
  const handle = payload.executionWorkspaceId;
  const direct = parseWorkspaceWorkloadControlRequest(workload, handle);
  assert.deepEqual(direct, workload);
  const binding = {
    operationId: WORKSPACE_RUN_OPERATION,
    target: { kind: "workspace", handle, generation: 1 },
  } as const;
  const { isolationIntent, ...unprotectedPayload } = direct.payload;
  assert.ok(isolationIntent);
  assert.notEqual(
    workspaceCommandRequestDigest(direct, binding),
    workspaceCommandRequestDigest({ ...direct, payload: unprotectedPayload }, binding),
  );
  assert.throws(() => parseWorkspaceWorkloadControlRequest(workload, "ws_" + "f".repeat(32)), /ownership/);
  assert.throws(() => parseWorkspaceWorkloadControlRequest({
    ...workload,
    owner: { ...workload.owner, assignmentEpoch: workload.owner.assignmentEpoch + 1 },
  }, handle), /ownership/);
  const old = [frame.operation, "capabilities", CAPABILITY_PROFILE_V2];
  assert.equal(permitsExecutionHostControl(old, parsed), false);
  assert.equal(permitsExecutionHostControl([...old, token], parsed), true);
  workload.payload.generation += 1;
  assert.throws(() => readWssCommand({ ...wssCommand, payload: frame }), /command ownership/);
});

test("applied and retirement evidence for assigned commands cannot lose the workspace", () => {
  const applied = parseIsolationApplied(protectedCreate.response.body.isolationApplied);
  const retirement = parseIsolationRetirement(stopConfirmed.isolationRetirement);
  const workspaceTarget = { ...applied.target, workspace: null };
  const setupOwner = {
    kind: "project_setup", operationId: applied.executionId,
    scope: { kind: "project", projectId: "project" },
  };
  const { hostSessionId, ...commandProof } = applied;
  const { hostKey, ...assignment } = request.fence;
  const workload = { kind: "workspace_command", ...assignment, commandId: request.command.id };
  assert.ok(hostSessionId);
  assert.equal(hostKey, applied.target.hostKey);
  assert.throws(() => parseIsolationApplied({ ...applied, target: workspaceTarget }));
  assert.throws(() => parseIsolationRetirement({ ...retirement, target: workspaceTarget }));
  assert.throws(() => parseIsolationApplied({ ...commandProof, owner: workload, target: workspaceTarget }));
  assert.throws(() => parseIsolationRetirement({ ...retirement, owner: workload, target: workspaceTarget }));
  assert.doesNotThrow(() => parseIsolationApplied({ ...commandProof, owner: setupOwner, target: workspaceTarget }));
  assert.doesNotThrow(() => parseIsolationRetirement({ ...retirement, owner: setupOwner, target: workspaceTarget }));
});

test("IsolationCapabilitySchema relaxes projectRunMcp for allowlist egress and company workspace none", () => {
  const withProfiles = (profiles: IsolationCapability["profiles"]) =>
    parseIsolationCapability({ ...capability, profiles });

  for (const valid of [
    { workloadClass: "acp_session", workspace: "worktree", network: "none", hardLimits: [], projectRunMcp: true },
    { workloadClass: "acp_session", workspace: "worktree", network: "allowlist", hardLimits: [], projectRunMcp: true },
    { workloadClass: "acp_session", workspace: "none", network: "none", hardLimits: [], projectRunMcp: true },
    { workloadClass: "acp_session", workspace: "none", network: "allowlist", hardLimits: [], projectRunMcp: true },
  ] as const) {
    assert.deepEqual(withProfiles([valid]).profiles, [valid]);
  }

  for (const invalid of [
    { workloadClass: "acp_session", workspace: "repo_read", network: "none", hardLimits: [], projectRunMcp: true },
    { workloadClass: "acp_session", workspace: "worktree", network: "public", hardLimits: [], projectRunMcp: true },
    { workloadClass: "workspace_command", workspace: "worktree", network: "none", hardLimits: [], projectRunMcp: true },
    { workloadClass: "project_setup", workspace: "none", network: "none", hardLimits: [], projectRunMcp: true },
    { workloadClass: "mcp_probe", workspace: "none", network: "none", hardLimits: [], projectRunMcp: true },
  ]) {
    assert.throws(() => parseIsolationCapability({ ...capability, profiles: [invalid] }));
  }
});

test("execution-isolation, command-evidence, and control envelopes enforce aligned runId and strict UTC-Z timestamps", () => {
  const intent = parseIsolationIntent(request.payload.isolationIntent);
  const applied = parseIsolationApplied(protectedCreate.response.body.isolationApplied);
  const retirement = parseIsolationRetirement(stopConfirmed.isolationRetirement);

  // Valid UTC-Z timestamps (with or without fractional seconds) and runId with dots/underscores/dashes
  assert.doesNotThrow(() => parseIsolationIntent({ ...intent, expiresAt: "2026-12-20T11:00:01Z" }));
  assert.doesNotThrow(() => parseIsolationApplied({ ...applied, appliedAt: "2026-12-20T11:00:01.123456Z" }));
  assert.doesNotThrow(() => parseIsolationRetirement({ ...retirement, observedAt: "2026-12-20T11:00:01Z" }));
  assert.doesNotThrow(() => parseIsolationIntent({ ...intent, owner: { ...intent.owner, runId: "run_abc.1-2" } }));

  // Reject timezone offsets, lowercase z, missing timezone, or invalid calendar dates
  for (const badTime of [
    "2026-12-20T11:00:01+00:00",
    "2026-12-20T11:00:01+02:00",
    "2026-12-20T11:00:01-05:00",
    "2026-12-20T11:00:01z",
    "2026-12-20T11:00:01",
    "2026-02-30T11:00:01Z",
  ]) {
    assert.throws(() => parseIsolationIntent({ ...intent, expiresAt: badTime }), badTime);
    assert.throws(() => parseIsolationApplied({ ...applied, appliedAt: badTime }), badTime);
    assert.throws(() => parseIsolationRetirement({ ...retirement, observedAt: badTime }), badTime);
  }

  // Reject invalid runId segments across isolation, command receipts, and WSS envelopes
  for (const badRunId of ["", ".", "..", "run/bad", "run:bad", "a".repeat(129)]) {
    assert.throws(() => parseIsolationIntent({ ...intent, owner: { ...intent.owner, runId: badRunId } }), badRunId);
    assert.throws(() => parseCommandReceiptV2({ ...protectedCreate.receipt, runId: badRunId }), badRunId);
    assert.throws(
      () =>
        readWssCommand({
          ...wssCommand,
          payload: {
            operation: "cancelPrompt",
            arguments: ["session-1", { ...request, command: { ...request.command, kind: "session.cancel" }, fence: { ...request.fence, runId: badRunId }, payload: {} }],
          },
        }),
      badRunId,
    );
  }

  // Accept dotted runId in WSS command fences
  assert.doesNotThrow(() =>
    readWssCommand({
      ...wssCommand,
      payload: {
        operation: "cancelPrompt",
        arguments: ["session-1", { ...request, command: { ...request.command, kind: "session.cancel" }, fence: { ...request.fence, runId: "run_abc.1-2" }, payload: {} }],
      },
    }),
  );
  // Reject non-ISO command.issuedAt
  assert.throws(() =>
    readWssCommand({
      ...wssCommand,
      payload: {
        operation: "cancelPrompt",
        arguments: ["session-1", { ...request, command: { ...request.command, kind: "session.cancel", issuedAt: "Dec 20 2026" }, payload: {} }],
      },
    }),
  );
});

test("settleProjectOperation and probeProjectMcp gate isolated variants on negotiatedExecutionIsolation", () => {
  const opId = "4c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";
  const deadline = "2026-12-20T11:00:01.000Z";
  const sha = "a".repeat(64);
  const setupBase = {
    operationId: opId,
    hostId: "host-1",
    storeId: capability.storeId,
    authorityDigest: sha,
    projectId: "proj-1",
    deadline,
    grantRevision: "1",
    sourceRevision: "2",
    installGeneration: 1,
    trustRevision: 1,
    physicalKey: setupResourceKey("proj-1", "cap"),
    scriptDigest: sha,
    packageId: "pkg-1",
    memberId: "mem-1",
    memberRef: "cap",
    runnerDigest: sha,
    projection: { objectId: opId, byteLength: 16, sha256: sha },
  };
  const setupMaterial = { ...setupBase, materialKey: setupMaterialKey(setupBase) };
  const intent = parseIsolationIntent({
    ...request.payload.isolationIntent,
    owner: { kind: "project_setup", operationId: opId, scope: { kind: "project", projectId: "proj-1" } },
    target: { ...request.payload.isolationIntent.target, workspace: null },
    expiresAt: deadline,
  });
  const setupRequest = {
    ...setupMaterial,
    isolationIntent: intent,
    requestDigest: setupOperationDigest({ ...setupMaterial, isolationIntent: intent }),
  };

  const legacySettlement = {
    operation: "settleProjectOperation" as const,
    arguments: [{
      ...projectLookup({ ...setupMaterial, requestDigest: setupOperationDigest(setupMaterial) }),
      purpose: "dependency_setup" as const,
      ownerId: "proj-1",
      authorityDigest: sha,
    }],
  };
  const protectedSettlement = {
    operation: "settleProjectOperation" as const,
    arguments: [{
      ...projectLookup(setupRequest),
      purpose: "dependency_setup" as const,
      ownerId: "proj-1",
      authorityDigest: sha,
      setupRequest,
    }],
  };

  const baseEffective = ["settleProjectOperation", "probeProjectMcp", connectorCapabilities.slots];
  const isolatedEffective = [...baseEffective, "capabilities", CAPABILITY_PROFILE_V2, token];

  assert.equal(permitsExecutionHostControl(baseEffective, legacySettlement), true);
  assert.equal(permitsExecutionHostControl(baseEffective, protectedSettlement), false);
  assert.equal(permitsExecutionHostControl(isolatedEffective, protectedSettlement), true);

  const probeBase = {
    operationId: opId,
    hostId: "host-1",
    storeId: capability.storeId,
    authorityDigest: sha,
    deadline,
    projectId: "proj-1",
    grantRevision: "1",
    sourceRevision: "2",
    runnerId: "runner-1",
    runnerRevision: sha,
    approvedProfile: sha,
    bindingId: "binding-1",
    serverId: "server-1",
    transport: "stdio" as const,
    projection: { objectId: opId, byteLength: 16, sha256: sha },
  };
  const legacyProbe = {
    operation: "probeProjectMcp" as const,
    arguments: [{ ...probeBase, requestDigest: projectMcpProbeDigest(probeBase) }],
  };
  const probeIntent = parseIsolationIntent({
    ...intent,
    owner: { kind: "mcp_probe", operationId: opId, scope: { kind: "project", projectId: "proj-1" } },
  });
  const protectedProbe = {
    operation: "probeProjectMcp" as const,
    arguments: [{
      ...probeBase,
      isolationIntent: probeIntent,
      requestDigest: projectMcpProbeDigest({ ...probeBase, isolationIntent: probeIntent }),
    }],
  };

  assert.equal(permitsExecutionHostControl(baseEffective, legacyProbe), true);
  assert.equal(permitsExecutionHostControl(baseEffective, protectedProbe), false);
  assert.equal(permitsExecutionHostControl(isolatedEffective, protectedProbe), true);

  // Catalog optional variants include isolationMcpProbe and isolationSettle
  const isolationMethods = Object.values(catalog.additionalWorkloadVariants)
    .filter((v) => v.token === token)
    .map((v) => v.method);
  assert.ok(isolationMethods.includes("probeProjectMcp"));
  assert.ok(isolationMethods.includes("settleProjectOperation"));
});
