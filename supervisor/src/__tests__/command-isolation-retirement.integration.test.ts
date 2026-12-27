import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_RUN_OPERATION,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { commandReceiptPayloadV2 } from "../command-event";
import {
  readCommandIsolationRetirement,
  readWorkspaceIsolationRetirement,
} from "../command-isolation-retirement";
import {
  openHostState,
  type CommandReceiptRow,
  type SettledReceiptRow,
} from "../host-state";
import {
  workspaceIsolationKey,
  type IsolationRetirement,
} from "../isolation-store";

it.each(["completed", "rejected", "indeterminate"] as const)(
  "projects only retirement proved for the original workspace receipt (%s)",
  (phase) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "workspace-retirement-")),
    );
    const stamp = "2026-12-21T12:00:00.000Z";
    const state = openHostState({ stateDir: root, now: () => new Date(stamp) });

    try {
      const commandId = randomUUID();
      const runId = "retirement-run";
      const assignmentId = randomUUID();
      const epoch = 3;
      const handle = "ws_" + "b".repeat(32);
      const generation = 1;
      const workspaceTarget = {
        kind: "workspace",
        handle,
        generation,
      } as const;
      const command: CommandReceiptRow = {
        commandId,
        runId,
        assignmentId,
        epoch,
        hostKey: state.hostKey,
        kind: "workspace.run",
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: WORKSPACE_COMMAND_SCHEMA,
        requestDigest: "a".repeat(64),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { workspaceTarget },
        receivedAt: stamp,
        completedAt: null,
      };
      const proof = {
        executionId: randomUUID(),
        requestDigest: "a".repeat(64),
        capabilityDigest: "b".repeat(64),
        policyDigest: "c".repeat(64),
      };
      const authorityDigest = "d".repeat(64);
      const driver = "darwin_seatbelt";
      const owner = {
        kind: "workspace_command",
        commandId,
        runId,
        assignmentId,
        assignmentEpoch: epoch,
      } as const;
      const target = {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: proof.capabilityDigest,
        workspace: { id: handle, generation },
      };

      state.setFence(runId, assignmentId, epoch);
      state.insertWorkspace({
        id: handle,
        runId,
        projectSlug: "example",
        kind: "directory",
        path: root,
        realPath: root,
        repoPath: null,
        runDir: root,
        adoptedAt: stamp,
        releasedAt: null,
        contextMounts: null,
      });
      state.putReceipt(
        command,
        { kind: "new_work" },
        {
          ...proof,
          authorityDigest,
          driver,
          owner: {
            kind: "workspace_command",
            commandId,
            runId,
            assignmentId,
            epoch,
          },
          workspace: { handle, generation },
          physical: { key: workspaceIsolationKey(root), generation },
          nextRetryAt: stamp,
        },
      );
      const reason = phase === "rejected" ? "no_start" : "scope_empty";
      const retirementDigest = "e".repeat(64);
      const nativeScopeKey = "12345";

      if (reason === "scope_empty")
        state.isolation.registerCommand({
          ...proof,
          witness: { driver, scopeKey: nativeScopeKey, monitorPid: 123 },
        });

      const isolationApplied = {
        version: 1,
        owner,
        target,
        executionId: proof.executionId,
        policyDigest: proof.policyDigest,
        driver,
        authorityDigest,
        class: "isolated",
        appliedAt: stamp,
      };
      const outcome =
        phase === "completed"
          ? { result: { isolationApplied, quiescence: "proved" } }
          : phase === "rejected"
            ? {
                refusal: {
                  code: "PRECONDITION",
                  message: "Refused",
                  details: { reason: "isolation_unavailable" },
                },
              }
            : { condition: "effect_unconfirmed" };
      const outcomeSha256 = workspaceEvidenceDigest(outcome);
      const body = {
        ...outcome,
        outcomeSha256,
        workspaceTarget,
        workspacePhase: phase,
      };
      const settled: SettledReceiptRow = {
        ...command,
        phase: phase === "completed" ? "completed" : "rejected",
        completedAt: stamp,
        body,
      };
      const application =
        phase === "completed"
          ? {
              ...proof,
              appliedDigest: workspaceEvidenceDigest(isolationApplied),
            }
          : undefined;
      const retirement: IsolationRetirement =
        reason === "no_start"
          ? { ...proof, kind: reason, retirementDigest }
          : { ...proof, kind: reason, nativeScopeKey, retirementDigest };
      const { eventId } = state.putReceiptWithRuntimeEvent(
        settled,
        {
          terminal: true,
          draft: {
            runId,
            assignmentId,
            assignmentEpoch: epoch,
            hostSessionId: null,
            eventType: "workspace.command.terminal",
            occurredAt: stamp,
            payload: {
              commandId,
              requestSha256: proof.requestDigest,
              phase,
              outcomeSha256,
              operationId: WORKSPACE_RUN_OPERATION,
              target: workspaceTarget,
              owner: {
                kind: "assignment",
                hostKey: state.hostKey,
                runId,
                assignmentId,
                assignmentEpoch: epoch,
              },
            },
          },
        },
        undefined,
        application,
        retirement,
      );
      const receipt = { ...settled, eventId };

      expect(readWorkspaceIsolationRetirement(state, receipt)).toEqual({
        version: 1,
        owner,
        target,
        reason,
        policyDigest: proof.policyDigest,
        ...(reason === "scope_empty" ? { executionId: proof.executionId } : {}),
        observedAt: stamp,
        evidenceDigest: retirementDigest,
      });
      expect(readWorkspaceIsolationRetirement(state, command)).toBeUndefined();
      expect(
        readWorkspaceIsolationRetirement(state, {
          ...receipt,
          epoch: epoch + 1,
        }),
      ).toBeUndefined();
      expect(
        readWorkspaceIsolationRetirement(state, {
          ...receipt,
          body: {
            ...body,
            workspaceTarget: { ...workspaceTarget, generation: generation + 1 },
          },
        }),
      ).toBeUndefined();
      expect(
        readWorkspaceIsolationRetirement(state, {
          ...receipt,
          body: { ...body, outcomeSha256: "f".repeat(64) },
        }),
      ).toBeUndefined();
    } finally {
      state.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("retains post-compaction isolationRetirement for linux_bwrap ACP scopes without protected_session_homes", () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "linux-bwrap-retirement-")),
  );
  const stamp = "2026-12-21T12:00:00.000Z";
  const state = openHostState({ stateDir: root, now: () => new Date(stamp) });

  try {
    const commandId = randomUUID();
    const hostSessionId = randomUUID();
    const executionId = randomUUID();
    const runId = "linux-bwrap-acp-run";
    const assignmentId = randomUUID();
    const epoch = 2;
    const handle = "ws_" + "c".repeat(32);
    const generation = 1;
    const slot = "planner";
    const proof = {
      executionId,
      requestDigest: "a".repeat(64),
      capabilityDigest: "b".repeat(64),
      policyDigest: "c".repeat(64),
    };
    const authorityDigest = "d".repeat(64);
    const retirementDigest = "e".repeat(64);
    const owner = {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch: epoch,
      slot,
    } as const;
    const target = {
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
      capabilityDigest: proof.capabilityDigest,
      workspace: { id: handle, generation },
    };

    state.setFence(runId, assignmentId, epoch);
    state.insertWorkspace({
      id: handle,
      runId,
      projectSlug: "example",
      kind: "directory",
      path: root,
      realPath: root,
      repoPath: null,
      runDir: root,
      adoptedAt: stamp,
      releasedAt: null,
      contextMounts: null,
    });

    const accepted: CommandReceiptRow = {
      commandId,
      runId,
      assignmentId,
      epoch,
      hostKey: state.hostKey,
      kind: "session.create",
      hostSessionId: null,
      requestVersion: 2,
      requestSchema: "maister.command.request.v2",
      requestDigest: proof.requestDigest,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: {},
      receivedAt: stamp,
      completedAt: null,
    };

    state.putReceipt(
      accepted,
      { kind: "producer", outputBindingCount: 0 },
      {
        ...proof,
        authorityDigest,
        driver: "linux_bwrap",
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          epoch,
          slot,
        },
        workspace: { handle, generation },
        physical: { key: workspaceIsolationKey(root), generation },
        nextRetryAt: stamp,
      },
    );
    expect(state.isolation.get(executionId)?.acp_slot).toBe(slot);

    state.registerSessionProcess({
      commandId,
      runId,
      assignmentId,
      epoch,
      hostSessionId,
      processGroup: 4321,
      isolation: {
        ...proof,
        witness: {
          driver: "linux_bwrap",
          scopeKey: "bwrap-scope-1",
          namespaceId: "mnt-4026531840",
        },
      },
    });

    const isolationApplied = {
      version: 1,
      executionId,
      driver: "linux_bwrap",
      class: "isolated",
      hostSessionId,
      authorityDigest,
      policyDigest: proof.policyDigest,
      appliedAt: stamp,
      owner,
      target,
    } as const;
    const completed: SettledReceiptRow = {
      ...accepted,
      phase: "completed",
      httpStatus: 201,
      completedAt: stamp,
      body: {
        sessionId: hostSessionId,
        acpSessionId: "acp-linux-1",
        steeringSupported: true,
        isolationApplied,
      },
    };
    const published = state.putReceiptWithRuntimeEvent(
      completed,
      {
        terminal: true,
        draft: {
          runId,
          assignmentId,
          assignmentEpoch: epoch,
          hostSessionId,
          occurredAt: stamp,
          eventType: "session.created",
          payload: {
            createdByCommandId: commandId,
            adapter: "codex",
            sessionName: slot,
            acpSessionId: "acp-linux-1",
            steeringSupported: true,
            isolationApplied,
          },
        },
      },
      undefined,
      {
        ...proof,
        appliedDigest: workspaceEvidenceDigest(isolationApplied),
      },
    );

    state.isolation.retire({
      ...proof,
      kind: "scope_empty",
      nativeScopeKey: "bwrap-scope-1",
      retirementDigest,
    });
    expect(state.protectedSessionHomes.readBinding(commandId)).toEqual({
      slot,
      hostSessionId: null,
    });

    state.ackRuntimeEvents(published.streamId, published.sequence);
    state.closeProducerWallet(commandId);

    const retired = state.retireReceipt(commandId, {
      expectedPhase: "completed",
      assignmentEpoch: epoch,
      expectedRequestSha256: proof.requestDigest,
    });

    expect(retired.outcome).toBe("retired");
    const compactedReceipt = state.getReceipt(commandId)!;

    expect(compactedReceipt.body).toEqual({ retired: true });
    expect(state.isolation.get(executionId)?.compacted_at).toEqual(
      expect.any(String),
    );
    expect(readCommandIsolationRetirement(state, compactedReceipt)).toEqual({
      version: 1,
      owner,
      target,
      policyDigest: proof.policyDigest,
      reason: "scope_empty",
      executionId,
      evidenceDigest: retirementDigest,
      observedAt: stamp,
    });

    // Also verify 256-char ':' acp_slot retention on a linux_bwrap no_start compacted receipt.
    const longSlot = `session:${"q".repeat(248)}`;
    const noStartCommandId = randomUUID();
    const noStartExecutionId = randomUUID();
    const noStartProof = {
      executionId: noStartExecutionId,
      requestDigest: "1".repeat(64),
      capabilityDigest: "2".repeat(64),
      policyDigest: "3".repeat(64),
    };
    const noStartAccepted: CommandReceiptRow = {
      commandId: noStartCommandId,
      runId,
      assignmentId,
      epoch,
      hostKey: state.hostKey,
      kind: "session.create",
      hostSessionId: null,
      requestVersion: 2,
      requestSchema: "maister.command.request.v2",
      requestDigest: noStartProof.requestDigest,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: {},
      receivedAt: stamp,
      completedAt: null,
    };

    expect(longSlot.length).toBe(256);
    state.putReceipt(
      noStartAccepted,
      { kind: "producer", outputBindingCount: 0 },
      {
        ...noStartProof,
        authorityDigest,
        driver: "linux_bwrap",
        owner: {
          kind: "acp_session",
          commandId: noStartCommandId,
          runId,
          assignmentId,
          epoch,
          slot: longSlot,
        },
        workspace: { handle, generation },
        physical: { key: workspaceIsolationKey(root), generation },
        nextRetryAt: stamp,
      },
    );
    expect(state.isolation.get(noStartExecutionId)?.acp_slot).toBe(longSlot);
    state.isolation.retire({
      ...noStartProof,
      kind: "no_start",
      retirementDigest,
    });
    const noStartRejected: SettledReceiptRow = {
      ...noStartAccepted,
      phase: "rejected",
      httpStatus: 503,
      completedAt: stamp,
      body: {
        code: "PRECONDITION",
        message: "Refused",
        details: {
          reason: "isolation_unavailable",
          sessionCreateQuiescence: { version: 1, process: "not_started" },
        },
      },
    };
    const noStartEvent = state.putReceiptWithRuntimeEvent(noStartRejected, {
      terminal: true,
      draft: {
        runId,
        assignmentId,
        assignmentEpoch: epoch,
        hostSessionId: null,
        occurredAt: stamp,
        eventType: "session.command",
        payload: commandReceiptPayloadV2(noStartRejected, state),
      },
    });

    state.ackRuntimeEvents(noStartEvent.streamId, noStartEvent.sequence);
    state.closeProducerWallet(noStartCommandId);
    expect(
      state.retireReceipt(noStartCommandId, {
        expectedPhase: "rejected",
        assignmentEpoch: epoch,
        expectedRequestSha256: noStartProof.requestDigest,
      }).outcome,
    ).toBe("retired");
    expect(
      readCommandIsolationRetirement(
        state,
        state.getReceipt(noStartCommandId)!,
      ),
    ).toEqual({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId: noStartCommandId,
        runId,
        assignmentId,
        assignmentEpoch: epoch,
        slot: longSlot,
      },
      target: {
        ...target,
        capabilityDigest: noStartProof.capabilityDigest,
      },
      policyDigest: noStartProof.policyDigest,
      reason: "no_start",
      evidenceDigest: retirementDigest,
      observedAt: stamp,
    });
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
});
