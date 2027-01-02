import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

import { permitsExecutionHostControl } from "../../../../runtime/execution-host-control";
import { WORKSPACE_RETAINED_BRANCH_UPDATE } from "../../../../runtime/execution-host-profile";
import {
  isWorkspaceRetainedRequest,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../../../runtime/workspace-prepare";
import { executionAssignments, type ExecutionCommand } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertCommandReceipt } from "@/lib/execution-host/command-receipt";
import { retainedExecutionRisk } from "@/lib/execution-host/host-capacity-evidence";
import { validateRunnerReply } from "@/lib/execution-host/project-runner-probes";
import { repositoryUnavailable } from "@/lib/execution-host/project-repository-view";
import {
  checkRepositoryReply,
  parseRepositoryPage,
  parseRepositoryRange,
} from "@/lib/execution-host/repository-read-authority";
import { projectPathExists } from "@/lib/execution-host/repository-read";
import {
  matchesStoredFollowUpPayload,
  storedFollowUpPayload,
} from "@/lib/execution-host/follow-up-isolation";
import { classifyCommandRetirement } from "@/lib/execution-host/retirement";
import { redactPayload } from "@/lib/execution-host/redact";
import {
  assertWorkspaceReceipt,
  retainedWorkspaceOperationRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";
import { WorkspaceCommandReceiptSchema } from "@/lib/execution-host/workspace-prepare-schema";
import { hasPendingStopBlockingCommands } from "@/lib/execution-host/workspace-stop";
import type { CommandReceipt } from "@/lib/execution-host/contracts";

function baseCommand(
  overrides: Partial<ExecutionCommand> = {},
): ExecutionCommand {
  const now = new Date();
  return {
    id: randomUUID(),
    runId: randomUUID(),
    executionAssignmentId: randomUUID(),
    executionHostId: randomUUID(),
    assignmentEpoch: 1,
    kind: "session.prompt",
    targetSessionId: "sess-1",
    payload: {},
    createIntent: null,
    requestSchema: null,
    requestSha256: null,
    state: "delivering",
    transportState: "dispatching",
    attempts: 1,
    maxAttempts: 3,
    driverless: false,
    ownerKind: null,
    ownerRef: null,
    logicalOperationKey: null,
    requestCanonicalJson: null,
    coordinatorChildLaunchContext: null,
    receiptEvidence: null,
    terminalEventId: null,
    terminalEvidenceSha256: null,
    settledFrom: null,
    hostSpanVerdict: null,
    applicationState: "pending",
    applicationClaimOwner: null,
    applicationClaimExpiresAt: null,
    applicationAttempts: 0,
    applicationNextRetryAt: null,
    completionAppliedAt: null,
    acceptedAt: null,
    completedAt: null,
    deliveringSince: now,
    nextAttemptAt: null,
    retiredAt: null,
    result: null,
    lastError: null,
    applicationError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("XRB existing-branch publication evidence", () => {
  const host = "fixture_host";
  const target = { kind: "workspace", handle: "ws_" + "b".repeat(32), generation: 3 } as const;
  const expected = {
    head: "a".repeat(40), remoteId: randomUUID(), targetRef: "refs/heads/topic", priorTarget: "c".repeat(40),
  };
  const push = { generation: 3, publication: "push", claimId: randomUUID(), fence: 7, expected };
  const identity = { number: 27, url: "https://github.com/team/repo/pull/27" };
  const pullRequest = { ...identity, baseRef: "refs/heads/main" };
  const update = { mode: "existing_only", predecessorRunId: randomUUID(), expectedPriorHead: expected.priorTarget };
  const correction = { ...push, updateExisting: { ...update, pullRequest } };
  const result = {
    publication: "push",
    git: { generation: 3, head: expected.head, priorTarget: expected.priorTarget, observedTarget: expected.head },
  };
  const confirmed = { ...result, pullRequest: { ...identity, reused: true } };

  function stored(payload: Record<string, unknown>): ExecutionCommand {
    return baseCommand({ kind: "workspace.publish", targetSessionId: target.handle, payload });
  }

  function verify(payload: Record<string, unknown>, observation: Record<string, unknown>): void {
    const command = stored(payload);
    const request = retainedWorkspaceOperationRequest(command, host);
    const binding = { operationId: "stageCPublish", target } as const;
    const receipt = WorkspaceCommandReceiptSchema.parse({
      ...binding, phase: "completed", commandId: command.id, owner: request.owner,
      requestSha256: workspaceCommandRequestDigest(request, binding),
      streamId: randomUUID(), eventId: randomUUID(),
      outcomeSha256: workspaceEvidenceDigest({ result: observation }), result: observation,
    });

    assertWorkspaceReceipt(command, host, receipt);
  }

  it("retains only the existing-branch witness and requires the negotiated update capability after replay", () => {
    for (const input of [correction, { ...push, updateExisting: update }]) {
      const payload = redactPayload("workspace.publish", { ...input, token: "private" });
      const request = retainedWorkspaceOperationRequest(stored(payload), host);
      const permission = (tokens: string[]) => permitsExecutionHostControl(tokens, {
        operation: "sendRetainedWorkspaceCommand", arguments: [request],
      });
      const legacy = ["sendRetainedWorkspaceCommand", "workspace.retained.v1"];

      expect(payload).toEqual(input);
      expect(request.payload).toHaveProperty("updateExisting", input.updateExisting);
      expect(isWorkspaceRetainedRequest(request)).toBe(true);
      expect(permission(legacy)).toBe(false);
      expect(permission([...legacy, WORKSPACE_RETAINED_BRANCH_UPDATE])).toBe(true);
    }
  });

  it("refuses invalid witnesses without storing secrets or downgrading to a plain push", () => {
    const request = retainedWorkspaceOperationRequest(stored(correction), host);

    for (const pr of [
      { ...pullRequest, token: "private" },
      { ...pullRequest, url: identity.url + "?token=private" },
      { ...pullRequest, url: identity.url.replace("https://", "https://user:private@") },
      { ...pullRequest, number: 28 },
    ]) {
      const updateExisting = { ...update, pullRequest: pr };

      expect(isWorkspaceRetainedRequest({ ...request, payload: { ...request.payload, updateExisting } })).toBe(false);
      expect(() => redactPayload("workspace.publish", { ...push, updateExisting })).toThrow(MaisterError);
    }
  });

  it("accepts the exact reused PR only for its stored update and preserves legacy push and promotion boundaries", () => {
    const opening = {
      ...push,
      publication: "openPullRequest",
      pullRequest: { baseRef: pullRequest.baseRef, baseCommit: expected.priorTarget, title: "Review", body: "", draft: false },
    };

    verify(correction, confirmed);
    verify(push, result);
    verify({ ...push, updateExisting: update }, result);
    verify(opening, { ...result, publication: opening.publication, pullRequest: { ...identity, reused: false } });
    expect(() => verify(opening, { ...result, publication: opening.publication })).toThrow();
    for (const observation of [
      result,
      { ...confirmed, pullRequest: { ...identity, reused: false } },
      { ...confirmed, pullRequest: { ...confirmed.pullRequest, number: 28, url: "https://github.com/team/repo/pull/28" } },
      { ...confirmed, pullRequest: { ...confirmed.pullRequest, url: "https://github.com/other/repo/pull/27" } },
      { ...confirmed, git: { ...confirmed.git, observedTarget: expected.priorTarget } },
    ]) expect(() => verify(correction, observation)).toThrow();
    expect(() => verify(push, confirmed)).toThrow(MaisterError);
    expect(() => verify({ ...push, updateExisting: update }, confirmed)).toThrow(MaisterError);
    expect(() => verify({ ...push, publication: "promote" }, { ...confirmed, publication: "promote" })).toThrow();
  });
});

describe("execution-host review regressions (T27-T32)", () => {
  it("T27-1/T28-1: retainedExecutionRisk excludes acknowledged and proven-unsent fenced commands", () => {
    const dialect = new PgDialect();
    const { sql } = dialect.sqlToQuery(
      retainedExecutionRisk(executionAssignments.id),
    );
    expect(sql).toContain("c.state IN ('queued','delivering','accepted')");
    expect(sql).toContain(
      "c.state = 'fenced' AND c.transport_state NOT IN ('acknowledged','not_sent')",
    );
    expect(sql).toContain(
      "c.state='fenced' AND c.transport_state IN ('acknowledged','not_sent')",
    );
    expect(sql).toContain("NOT (c.payload ? 'isolationIntent') AND EXISTS (SELECT 1 FROM execution_commands stop");
    expect(sql).toContain("execution_isolation_bindings b");
  });

  it("T27-5: assertCommandReceipt accepts legacy v1 session.prompt receipts without evidenceV2 and rejects mismatched v2 hostSessionId", () => {
    const command = baseCommand({
      kind: "session.prompt",
      targetSessionId: "host-sess-1",
      requestSha256: null,
    });
    const legacyReceipt: CommandReceipt = {
      commandId: command.id,
      kind: "session.prompt",
      runId: command.runId,
      assignmentEpoch: command.assignmentEpoch,
      phase: "accepted",
      httpStatus: 202,
      body: {},
      eventId: null,
      receivedAt: new Date().toISOString(),
      completedAt: null,
      inflight: true,
    };
    expect(() =>
      assertCommandReceipt(command, "host-key-1", legacyReceipt),
    ).not.toThrow();

    const mismatchedV2: CommandReceipt = {
      ...legacyReceipt,
      evidenceV2: {
        receiptVersion: 2,
        commandId: command.id,
        kind: "session.prompt",
        runId: command.runId,
        assignmentId: command.executionAssignmentId,
        assignmentEpoch: command.assignmentEpoch,
        hostKey: "host-key-1",
        hostSessionId: "wrong-session",
        requestSchema: "maister.command.request.v2",
        requestSha256: "a".repeat(64),
        phase: "accepted",
        httpStatus: 202,
        receivedAt: new Date().toISOString(),
        terminal: null,
      },
    };
    expect(() =>
      assertCommandReceipt(command, "host-key-1", mismatchedV2),
    ).toThrow(/different request or owner/u);
  });

  it("T29-8: repositoryUnavailable does not classify generic UNAUTHORIZED revocations as unavailable", () => {
    expect(
      repositoryUnavailable(
        new MaisterError("UNAUTHORIZED", "revoked", {
          details: { reason: "source_access_revoked" },
        }),
      ),
    ).toBe(false);
    expect(
      repositoryUnavailable(
        new MaisterError("UNAUTHORIZED", "binding required", {
          details: { reason: "project_binding_required" },
        }),
      ),
    ).toBe(true);
    expect(
      repositoryUnavailable(
        new MaisterError("EXECUTOR_UNAVAILABLE", "offline", {
          details: { reason: "source_unavailable" },
        }),
      ),
    ).toBe(true);
    expect(
      repositoryUnavailable(new MaisterError("ACP_PROTOCOL", "malformed")),
    ).toBe(true);
  });

  it("T30-4/T31-4: malformed repository and runner probe replies raise MaisterError(ACP_PROTOCOL)", () => {
    expect(() => parseRepositoryPage({ broken: true })).toThrowError(
      expect.objectContaining({ name: "MaisterError", code: "ACP_PROTOCOL" }),
    );
    expect(() => parseRepositoryRange({ broken: true })).toThrowError(
      expect.objectContaining({ name: "MaisterError", code: "ACP_PROTOCOL" }),
    );
    const repoRequest = {
      operation: "listRepositoryTree" as const,
      arguments: [
        "actor-1",
        {
          hostId: "host-1",
          projectId: "proj-1",
          ref: "refs/heads/main",
          commit: "a".repeat(40),
          storeId: "store-1",
          grantRevision: "1",
          sourceRevision: "1",
        },
      ] as [
        string,
        {
          hostId: string;
          projectId: string;
          ref: string;
          commit: string;
          storeId: string;
          grantRevision: string;
          sourceRevision: string;
        },
      ],
    };
    expect(() =>
      checkRepositoryReply(repoRequest, { status: 200, body: { invalid: 1 } }),
    ).toThrowError(
      expect.objectContaining({ name: "MaisterError", code: "ACP_PROTOCOL" }),
    );

    const runnerProbe = {
      operation: "probeProjectEnvRefs" as const,
      arguments: [
        "proj-1",
        {
          hostId: "host-1",
          storeId: "store-1",
          projectId: "proj-1",
          grantRevision: "1",
          sourceRevision: "1",
          runnerId: "runner-1",
          runnerRevision: "b".repeat(64),
          approvedProfile: "c".repeat(64),
          envRefNames: ["OPENAI_API_KEY"],
        },
      ] as [
        string,
        {
          hostId: string;
          storeId: string;
          projectId: string;
          grantRevision: string;
          sourceRevision: string;
          runnerId: string;
          runnerRevision: string;
          approvedProfile: string;
          envRefNames: string[];
        },
      ],
    };
    expect(() =>
      validateRunnerReply(runnerProbe, { status: 200, body: { bad: true } }),
    ).toThrowError(
      expect.objectContaining({ name: "MaisterError", code: "ACP_PROTOCOL" }),
    );
  });

  it("T30-5: projectPathExists rejects invalid repository paths with MaisterError(CONFIG)", async () => {
    await expect(
      projectPathExists({} as never, {
        actorId: "actor-1",
        hostId: "host-1",
        projectId: "proj-1",
        ref: "refs/heads/main",
        commit: "a".repeat(40),
        path: "../escape",
      }),
    ).rejects.toMatchObject({
      name: "MaisterError",
      code: "CONFIG",
    });
  });

  it("T32-1: hasPendingStopBlockingCommands treats workspace.run in reconciliation_required/unknown as proved once workspace.cancel proves quiescence", () => {
    for (const transportState of [
      "reconciliation_required",
      "unknown",
    ] as const) {
      const runCommand = baseCommand({
        kind: "workspace.run",
        state: "delivering",
        transportState,
        attempts: 1,
      });
      expect(hasPendingStopBlockingCommands([runCommand])).toBe(true);

      const cancelCommand = baseCommand({
        kind: "workspace.cancel",
        state: "succeeded",
        transportState: "acknowledged",
        payload: { targetCommandId: runCommand.id },
        result: { targetCommandId: runCommand.id, quiescence: "proved" },
      });
      expect(
        hasPendingStopBlockingCommands([runCommand, cancelCommand]),
      ).toBe(false);
    }
  });

  it("R4-04: matchesStoredFollowUpPayload ignores valid isolationRequestDigest and rejects malformed digests", () => {
    const clean = {
      kind: "permission",
      action: "select",
      requestId: "req-1",
      optionId: "opt-allow",
    };
    const digest = "a".repeat(64);

    expect(storedFollowUpPayload({ ...clean, isolationRequestDigest: digest })).toEqual(clean);
    expect(matchesStoredFollowUpPayload({ ...clean, isolationRequestDigest: digest }, clean)).toBe(true);
    expect(matchesStoredFollowUpPayload({ ...clean, isolationRequestDigest: "not-a-sha256" }, clean)).toBe(false);
    expect(matchesStoredFollowUpPayload({ ...clean, optionId: "opt-deny", isolationRequestDigest: digest }, clean)).toBe(false);
  });

  it("R4-10: classifyCommandRetirement keeps unprotected workspace commands protected while requiring retirement proof on protected workspace.run", () => {
    const completedAt = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-02-01T00:00:00.000Z");
    const baseCandidate = {
      id: "cmd-ws-1",
      runId: "run-1",
      executionHostId: "host-1",
      executionAssignmentId: "assign-1",
      kind: "workspace.run" as const,
      targetSessionId: "ws_1234",
      payload: {},
      createIntent: null,
      createdAt: completedAt,
      isolation: null,
      ownerKind: null,
      assignmentEpoch: 1,
      state: "succeeded" as const,
      attempts: 1,
      transportState: "acknowledged" as const,
      acceptedAt: completedAt,
      lastError: null,
      applicationState: "applied",
      requestSha256: null,
      terminalEvidenceSha256: null,
      receiptReceivedAt: null,
      completedAt,
      terminalEventId: null,
      terminalHostSequence: null,
      ackConfirmedSequence: null,
      runStatus: "Done",
      runKind: "flow",
    };

    expect(
      classifyCommandRetirement(baseCandidate, {
        now,
        graceMs: 7 * 24 * 60 * 60 * 1000,
      }),
    ).toBe("workspace_lifecycle_evidence");
    expect(
      classifyCommandRetirement(
        {
          ...baseCandidate,
          payload: { isolationIntent: { version: 1 } },
        },
        { now, graceMs: 7 * 24 * 60 * 60 * 1000 },
      ),
    ).toBe("isolation_retirement_unconfirmed");
  });
});
