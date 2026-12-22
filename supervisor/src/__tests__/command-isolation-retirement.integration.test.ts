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
import { readWorkspaceIsolationRetirement } from "../command-isolation-retirement";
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
