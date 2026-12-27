import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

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
