import type { IsolationApplied } from "../../../runtime/execution-isolation";
import type { CommandReceiptRow } from "../host-state";
import type { RegistryEntry } from "../registry";
import type { DarwinOwnedScopeRegistration } from "../session-process-transport";
import type { SessionRecord } from "../types";

import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { expect, it } from "vitest";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import { SessionRegistry } from "../registry";
import { assertSessionIsolationEffect } from "../session-isolation-authority";

import { fixtureOwnedDarwinSession } from "./_fixtures/owned-darwin-session";

it.each(["darwin_seatbelt", "linux_bwrap"] as const)(
  "requires a current committed %s application before a protected ACP effect",
  checkCommittedEffect,
);

function checkCommittedEffect(driver: IsolationApplied["driver"]): void {
  const root = mkdtempSync(join(tmpdir(), "maister-session-isolation-"));
  const state = openHostState({ stateDir: root });
  const at = new Date().toISOString();
  const runId = "run-session-isolation";
  const assignmentId = randomUUID();
  const epoch = 1;
  const commandId = randomUUID();
  const executionId = randomUUID();
  const hostSessionId = randomUUID();
  const workspaceId = `ws_${"1".repeat(32)}`;
  const workspaceGeneration = 1;
  const policyDigest = "a".repeat(64);
  const authorityDigest = "b".repeat(64);
  const capabilityDigest = "c".repeat(64);
  const requestDigest = "d".repeat(64);
  const acpSessionId = "fixture-acp";
  const record: SessionRecord = {
    sessionId: hostSessionId,
    runId,
    assignmentId,
    assignmentEpoch: epoch,
    createdByCommandId: commandId,
    executionWorkspaceId: workspaceId,
    workspaceGeneration,
    ...(driver === "linux_bwrap"
      ? ({ adapter: "claude", purpose: "project_agent_conversation" } as const)
      : ({ adapter: "codex" } as const)),
    sessionName: "default",
    projectSlug: "fixture",
    stepId: "step",
    status: "live",
    pid: 42,
    startedAt: at,
    logPath: join(root, "session.log"),
    worktreePath: root,
    monotonicId: 0,
    acpSessionId,
    capabilities: { steering: { supported: true } },
  };
  const admission = { kind: "producer", outputBindingCount: 0 } as const;
  const receipt: CommandReceiptRow = {
    commandId,
    runId,
    assignmentId,
    epoch,
    kind: "session.create",
    hostKey: state.hostKey,
    requestDigest,
    hostSessionId: null,
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: { commandId, state: "accepted" },
    receivedAt: at,
    completedAt: null,
  };
  const proof = { executionId, capabilityDigest, policyDigest, requestDigest };
  const binding = {
    version: 1,
    createCommandId: commandId,
    executionId,
    policyDigest,
  };
  const application: IsolationApplied = {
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
      workspace: { id: workspaceId, generation: workspaceGeneration },
    },
    executionId,
    policyDigest,
    authorityDigest,
    hostSessionId,
    driver,
    class: "isolated",
    appliedAt: at,
  };
  const registered: DarwinOwnedScopeRegistration = {
    reservation: {
      ...proof,
      owner: { kind: "acp_session", commandId, runId, assignmentId, epoch },
      driver,
      authorityDigest,
      workspace: { handle: workspaceId, generation: workspaceGeneration },
      physical: {
        key: workspaceIsolationKey(root),
        generation: workspaceGeneration,
      },
      nextRetryAt: at,
    },
    registration: {
      ...proof,
      witness:
        driver === "linux_bwrap"
          ? {
              driver,
              scopeKey: "12345",
              namespaceId: "1234567",
            }
          : {
              driver: "darwin_seatbelt",
              scopeKey: "12345",
              monitorPid: 123,
            },
    },
    workerPid: 123,
  };

  try {
    state.setFence(runId, assignmentId, epoch);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: root,
      realPath: root,
      repoPath: null,
      runDir: root,
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    const logger = pino({ level: "silent" });
    const registry = new SessionRegistry(logger);

    registry.register(record, new ChildProcess(), new EventEmitter(), {
      acpSessionId,
    });
    const legacy = registry.get(hostSessionId);

    if (!legacy) throw new Error("Expected a live session fixture");
    const entry: RegistryEntry = {
      ...legacy,
      record: {
        ...record,
        isolationExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    const refusal = {
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable" },
    };
    let effects = 0;

    function effect(target: RegistryEntry, input: unknown): void {
      assertSessionIsolationEffect(state, target, input);
      effects += 1;
    }

    if (driver === "linux_bwrap")
      expect(() => effect(legacy, undefined)).toThrow(
        expect.objectContaining(refusal),
      );
    expect(() =>
      effect(
        { ...legacy, record: { ...legacy.record, purpose: undefined } },
        undefined,
      ),
    ).not.toThrow();
    expect(() => effect(legacy, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    state.putReceipt(receipt, admission, registered.reservation);
    expect(state.isolation.get(executionId)?.phase).toBe("pending");
    expect(() => effect(legacy, undefined)).toThrow(
      expect.objectContaining(refusal),
    );
    expect(() => effect(entry, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    state.registerSessionProcess({
      commandId,
      runId,
      assignmentId,
      epoch,
      hostSessionId,
      processGroup: registered.workerPid,
      isolation: registered.registration,
    });
    const child = fixtureOwnedDarwinSession(registered, hostSessionId, logger);
    const protectedEntry: RegistryEntry = { ...entry, child };
    const response = {
      sessionId: hostSessionId,
      acpSessionId,
      steeringSupported: true,
      isolationApplied: application,
    };
    const completed = {
      ...receipt,
      phase: "completed",
      httpStatus: 201,
      body: response,
      completedAt: at,
    } as const;
    const draft = {
      runId,
      assignmentId,
      assignmentEpoch: epoch,
      hostSessionId,
      occurredAt: at,
      eventType: "session.created",
      payload: {
        createdByCommandId: commandId,
        adapter: record.adapter,
        sessionName: record.sessionName,
        acpSessionId,
        steeringSupported: response.steeringSupported,
        isolationApplied: application,
      },
    } as const;
    const applicationCommit = {
      ...proof,
      appliedDigest: workspaceEvidenceDigest(application),
    };
    const before = state.nextRuntimeEventPosition();

    expect(() =>
      state.putReceiptWithRuntimeEvent(
        completed,
        {
          draft: { ...draft, hostSessionId: randomUUID() },
        },
        undefined,
        applicationCommit,
      ),
    ).toThrow(/exact applied isolation evidence/u);
    expect(state.nextRuntimeEventPosition()).toEqual(before);
    expect(state.isolation.get(executionId)?.phase).toBe("registered");
    expect(state.getReceipt(commandId)?.phase).toBe("accepted");
    expect(() => effect(protectedEntry, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    expect(effects).toBe(1);

    state.putReceiptWithRuntimeEvent(
      completed,
      { draft },
      undefined,
      applicationCommit,
    );
    expect(() =>
      effect(
        {
          ...protectedEntry,
          record: {
            ...entry.record,
            purpose:
              driver === "linux_bwrap"
                ? undefined
                : "project_agent_conversation",
          },
        },
        binding,
      ),
    ).toThrow(expect.objectContaining(refusal));
    expect(() => effect(protectedEntry, undefined)).toThrow(
      expect.objectContaining(refusal),
    );
    expect(() =>
      effect(protectedEntry, { ...binding, executionId: randomUUID() }),
    ).toThrow(expect.objectContaining(refusal));
    expect(() => effect({ ...legacy, child }, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    expect(() =>
      effect(
        { ...legacy, record: { ...record, createdByCommandId: randomUUID() } },
        undefined,
      ),
    ).toThrow(expect.objectContaining(refusal));
    expect(() =>
      effect(
        {
          ...protectedEntry,
          record: { ...entry.record, workspaceGeneration: 2 },
        },
        binding,
      ),
    ).toThrow(expect.objectContaining(refusal));
    expect(() =>
      effect(
        {
          ...protectedEntry,
          record: { ...entry.record, sessionName: "another" },
        },
        binding,
      ),
    ).toThrow(expect.objectContaining(refusal));
    expect(() =>
      effect(
        {
          ...protectedEntry,
          record: { ...entry.record, isolationExpiresAt: at },
        },
        binding,
      ),
    ).toThrow(expect.objectContaining(refusal));
    expect(() => effect(entry, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    expect(() => effect(protectedEntry, binding)).not.toThrow();
    const stoppedChild = fixtureOwnedDarwinSession(
      registered,
      hostSessionId,
      logger,
    );

    stoppedChild.requestStop();
    expect(state.isolation.get(executionId)?.phase).toBe("applied");
    expect(() =>
      effect({ ...protectedEntry, child: stoppedChild }, binding),
    ).toThrow(expect.objectContaining(refusal));

    state.isolation.requestRetirement(proof);
    expect(() => effect(protectedEntry, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    state.isolation.hold({
      ...proof,
      reason: "scope_unverified",
      nextRetryAt: at,
    });
    expect(() => effect(protectedEntry, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    state.isolation.retire({
      ...proof,
      kind: "scope_empty",
      nativeScopeKey: "12345",
      retirementDigest: "e".repeat(64),
    });
    expect(() => effect(protectedEntry, binding)).toThrow(
      expect.objectContaining(refusal),
    );
    state.setFence(runId, randomUUID(), epoch + 1);
    expect(() => effect(protectedEntry, binding)).toThrow(
      expect.objectContaining({
        code: "FENCED",
        details: { reason: "assignment_fenced", runId },
      }),
    );
    expect(state.isolation.get(executionId)?.phase).toBe("retired");
    expect(state.getReceipt(commandId)?.body).toEqual(response);
    expect(effects).toBe(2);
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
}
