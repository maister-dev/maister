import type {
  IsolationApplied,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { HostState } from "../host-state";
import type { StartSessionRequest } from "../types";

import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import {
  resolveProtectedSessionHome,
  retainProtectedSessionHome,
} from "../protected-session-home";
import { prepareProtectedCodexEnvironment } from "../workspace-adapter-environment";
import { assertCanonicalDirectoryNoFollow } from "../workspace-file-root";

const runId = "offline-resume";
const assignmentId = randomUUID();
const handle = `ws_${"1".repeat(32)}`;
const epoch = 1;
const capabilityDigest = "b".repeat(64);
const authorityDigest = "a".repeat(64);
const unavailable = { details: { reason: "isolation_unavailable" } };
const request: StartSessionRequest = {
  stepId: "step",
  sessionName: "default",
  executionWorkspaceId: handle,
  executor: { agent: "codex", model: "offline-fixture" },
  runner: {
    version: 1,
    runnerId: "fixture",
    adapter: "codex",
    capabilityAgent: "codex",
    model: "offline-fixture",
    provider: { kind: "openai" },
    permissionPolicy: "default",
  },
};

function newIntent(
  state: HostState,
  commandId = randomUUID(),
): IsolationIntent {
  const decision = resolveIsolationPolicy({
    platform: { required: true, workspace: "worktree", network: "none" },
    restrictions: [],
    assignedGrants: {},
    demand: { required: true, workspace: "worktree", network: "none" },
  });

  if (!decision.allowed) throw new Error("Fixture isolation policy refused");

  return parseIsolationIntent({
    version: 1,
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch: epoch,
      slot: "default",
    },
    target: {
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
      capabilityDigest,
      workspace: { id: handle, generation: 1 },
    },
    policy: decision.policy,
    policyDigest: decision.policyDigest,
    authorityDigest,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
}

function admit(state: HostState, checkout: string, intent: IsolationIntent) {
  if (intent.owner.kind !== "acp_session")
    throw new Error("Expected an ACP owner");
  const { commandId } = intent.owner;
  const hostSessionId = randomUUID();
  const acquiredAt = new Date().toISOString();
  const proof = {
    executionId: randomUUID(),
    capabilityDigest,
    policyDigest: intent.policyDigest,
    requestDigest: workspaceEvidenceDigest({ commandId, accepted: true }),
  };
  const accepted = {
    commandId,
    runId,
    assignmentId,
    epoch,
    kind: "session.create",
    requestDigest: proof.requestDigest,
    hostKey: state.hostKey,
    hostSessionId: null,
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: {},
    receivedAt: acquiredAt,
    completedAt: null,
  } as const;

  state.putReceipt(
    accepted,
    { kind: "producer", outputBindingCount: 0 },
    {
      ...proof,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        epoch,
        slot: intent.owner.slot,
      },
      physical: { generation: 1, key: workspaceIsolationKey(checkout) },
      workspace: { handle, generation: 1 },
      driver: "darwin_seatbelt",
      authorityDigest: intent.authorityDigest,
      nextRetryAt: acquiredAt,
    },
  );
  state.bindProducerSession(commandId, hostSessionId);

  return { accepted, proof, hostSessionId, commandId, intent };
}

function applySession(
  state: HostState,
  admitted: ReturnType<typeof admit>,
  acpSessionId: string,
  scopeKey = "98765",
) {
  const { accepted, proof, hostSessionId, commandId, intent } = admitted;
  const at = new Date().toISOString();

  state.registerSessionProcess({
    commandId,
    runId,
    assignmentId,
    epoch,
    hostSessionId,
    processGroup: 1234,
    isolation: {
      ...proof,
      witness: { driver: "darwin_seatbelt", scopeKey, monitorPid: 1235 },
    },
  });
  const isolationApplied: IsolationApplied = {
    version: 1,
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: at,
    executionId: proof.executionId,
    hostSessionId,
    owner: intent.owner,
    target: intent.target,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
  };

  state.putReceiptWithRuntimeEvent(
    {
      ...accepted,
      phase: "completed",
      httpStatus: 201,
      completedAt: at,
      body: {
        sessionId: hostSessionId,
        acpSessionId,
        steeringSupported: false,
        isolationApplied,
      },
    },
    {
      draft: {
        runId,
        assignmentId,
        assignmentEpoch: epoch,
        hostSessionId,
        occurredAt: at,
        eventType: "session.created",
        payload: {
          createdByCommandId: commandId,
          adapter: "codex",
          sessionName: "default",
          acpSessionId,
          steeringSupported: false,
          isolationApplied,
        },
      },
    },
    undefined,
    { ...proof, appliedDigest: workspaceEvidenceDigest(isolationApplied) },
  );
}

function terminal(
  state: HostState,
  first: ReturnType<typeof admit>,
  acpSessionId: string,
  reason?: "checkpoint",
) {
  return state.appendRuntimeEvent({
    draft: {
      runId,
      assignmentId,
      assignmentEpoch: epoch,
      hostSessionId: first.hostSessionId,
      occurredAt: new Date().toISOString(),
      eventType: "session.exited",
      payload: {
        createdByCommandId: first.commandId,
        acpSessionId,
        exitCode: 0,
        sessionName: "default",
        ...(reason ? { reason } : {}),
      },
    },
    funding: { partition: "control", walletId: first.commandId },
  });
}

it("resumes only the same verified checkpoint and private HOME after reopening the durable store", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-session-home-")),
  );
  const checkout = join(root, "workspace");
  const homes = join(root, "homes");
  const stateDir = join(root, "state");
  let state = openHostState({ stateDir });

  try {
    await mkdir(homes, { mode: 0o700 });
    await mkdir(checkout, { mode: 0o700 });
    const homeParent = await assertCanonicalDirectoryNoFollow(homes);
    const approvedAdapterEnvironment = {};

    state.setFence(runId, assignmentId, epoch);
    state.insertWorkspace({
      id: handle,
      runId,
      kind: "git_worktree",
      projectSlug: "fixture",
      path: checkout,
      realPath: checkout,
      repoPath: checkout,
      runDir: root,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });
    state.recordWorkspaceInput(handle, 1, "c".repeat(64), "ownWorktree");
    state.recordWorkspaceMaterialization(handle, 1, "d".repeat(64));
    const first = admit(state, checkout, newIntent(state));
    const home = await resolveProtectedSessionHome(state, {
      intent: first.intent,
      request,
      homeParent,
      approvedAdapterEnvironment,
    });

    expect(home.kind).toBe("fresh");
    if (home.kind !== "fresh")
      throw new Error("Expected the first private HOME");
    const prepared = await prepareProtectedCodexEnvironment(
      home.owner,
      approvedAdapterEnvironment,
    );
    const marker = join(prepared.environment.CODEX_HOME, "persisted-marker");

    await writeFile(marker, "continuing-state");
    await retainProtectedSessionHome(state, {
      intent: first.intent,
      launch: { request, home: prepared, childEnv: prepared.environment },
      selection: home,
    });
    applySession(state, first, "verified-acp");
    const checkResume = (
      intent: IsolationIntent,
      requested: StartSessionRequest,
    ) =>
      resolveProtectedSessionHome(state, {
        intent,
        request: requested,
        homeParent,
        approvedAdapterEnvironment,
      });
    const resume = { ...request, resumeSessionId: "verified-acp" };

    await expect(checkResume(newIntent(state), resume)).rejects.toMatchObject(
      unavailable,
    );
    const beforeCheckpoint = state.nextRuntimeEventPosition();

    expect(() => terminal(state, first, "verified-acp", "checkpoint")).toThrow(
      /retired checkpoint event/u,
    );
    expect(state.nextRuntimeEventPosition()).toEqual(beforeCheckpoint);
    state.isolation.retire({
      ...first.proof,
      kind: "scope_empty",
      nativeScopeKey: "98765",
      retirementDigest: "e".repeat(64),
    });
    await expect(checkResume(newIntent(state), resume)).rejects.toMatchObject(
      unavailable,
    );
    expect(() =>
      terminal(state, first, "substituted-acp", "checkpoint"),
    ).toThrow(/retired checkpoint event/u);
    expect(state.nextRuntimeEventPosition()).toEqual(beforeCheckpoint);
    const saved = terminal(state, first, "verified-acp", "checkpoint");

    state.ackRuntimeEvents(saved.streamId, saved.sequence);
    expect(state.pruneAcknowledgedRuntimeEvents(new Date(), {
      mode: "retained_pressure",
    })).toBe(2);
    expect(
      state.retireReceipt(first.commandId, {
        expectedPhase: "completed",
        expectedRequestSha256: first.proof.requestDigest,
        assignmentEpoch: epoch,
      }).outcome,
    ).toBe("retired");
    expect(state.getReceipt(first.commandId)?.body).toEqual({ retired: true });
    expect(state.protectedSessionHomes.readBinding(first.commandId)).toEqual({
      slot: "default",
      hostSessionId: first.hostSessionId,
    });
    const firstBoot = state.bootId;

    state.close();
    state = openHostState({ stateDir });
    expect(state.bootId).not.toBe(firstBoot);
    const secondIntent = newIntent(state);

    await expect(
      checkResume(secondIntent, { ...resume, resumeSessionId: "guessed-acp" }),
    ).rejects.toMatchObject(unavailable);
    await expect(
      checkResume(
        parseIsolationIntent({
          ...secondIntent,
          authorityDigest: "f".repeat(64),
        }),
        resume,
      ),
    ).rejects.toMatchObject(unavailable);
    await expect(
      checkResume(secondIntent, {
        ...resume,
        executor: { ...resume.executor, model: "changed-model" },
      }),
    ).rejects.toMatchObject(unavailable);
    await expect(checkResume(first.intent, resume)).rejects.toMatchObject(unavailable);
    await expect(
      checkResume(parseIsolationIntent({
        ...secondIntent,
        target: { ...secondIntent.target, workspace: { id: handle, generation: 2 } },
      }), resume),
    ).rejects.toMatchObject(unavailable);
    const reopened = await checkResume(secondIntent, resume);

    if (reopened.kind !== "resume")
      throw new Error("Expected a verified checkpoint");
    expect(reopened.acpSessionId).toBe("verified-acp");
    expect(reopened.prepared.environment.HOME).toBe(prepared.environment.HOME);
    expect(await readFile(marker, "utf8")).toBe("continuing-state");

    const fresh = await checkResume(newIntent(state), request);

    if (fresh.kind !== "fresh") throw new Error("Expected a fresh session");
    const freshHome = await prepareProtectedCodexEnvironment(
      fresh.owner,
      approvedAdapterEnvironment,
    );

    expect(freshHome.environment.HOME).not.toBe(prepared.environment.HOME);
    const second = admit(state, checkout, secondIntent);
    // Two callers can select the same checkpoint, but only one can hold the
    // checkout. The failed admission must also roll back its command receipt.
    const contenderIntent = newIntent(state);
    const contenderHome = await checkResume(contenderIntent, resume);

    expect(() => admit(state, checkout, contenderIntent)).toThrow(
      /already holds this physical workspace/u,
    );
    if (contenderIntent.owner.kind !== "acp_session")
      throw new Error("Expected an ACP owner");
    expect(state.getReceipt(contenderIntent.owner.commandId)).toBeNull();

    if (contenderHome.kind !== "resume")
      throw new Error("Expected the shared checkpoint candidate");
    await retainProtectedSessionHome(state, {
      intent: second.intent,
      launch: {
        request: resume,
        home: reopened.prepared,
        childEnv: reopened.prepared.environment,
      },
      selection: reopened,
    });
    await expect(checkResume(newIntent(state), resume)).rejects.toMatchObject(
      unavailable,
    );
    expect(() =>
      applySession(state, second, "substituted-acp", "98766"),
    ).toThrow(/actual ACP receipt/u);
    expect(state.getReceipt(second.commandId)?.phase).toBe("accepted");
    expect(state.isolation.get(second.proof.executionId)?.phase).toBe(
      "registered",
    );
    applySession(state, second, "verified-acp", "98766");
    state.isolation.retire({
      ...second.proof,
      kind: "scope_empty",
      nativeScopeKey: "98766",
      retirementDigest: "e".repeat(64),
    });
    terminal(state, second, "verified-acp", "checkpoint");
    // After retirement the reservation can proceed. Its earlier selection
    // must still be refused even though the ACP identifier has not changed.
    const contender = admit(state, checkout, contenderIntent);

    await expect(
      retainProtectedSessionHome(state, {
        intent: contender.intent,
        launch: {
          request: resume,
          home: contenderHome.prepared,
          childEnv: contenderHome.prepared.environment,
        },
        selection: contenderHome,
      }),
    ).rejects.toMatchObject(unavailable);
    expect(state.isolation.get(contender.proof.executionId)?.phase).toBe(
      "pending",
    );
    state.isolation.retire({
      ...contender.proof,
      kind: "no_start",
      retirementDigest: "e".repeat(64),
    });
    const another = await checkResume(newIntent(state), resume);

    if (another.kind !== "resume")
      throw new Error("Expected the newest verified checkpoint");
    expect(another.checkpointCommandId).toBe(second.commandId);
    expect(another.prepared.environment.HOME).toBe(prepared.environment.HOME);
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});
