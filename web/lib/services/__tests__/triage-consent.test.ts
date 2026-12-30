import { describe, expect, it, vi } from "vitest";

const { emitDomainEventMock, recordTaskActivityMock } = vi.hoisted(() => ({
  emitDomainEventMock: vi.fn(async () => undefined),
  recordTaskActivityMock: vi.fn(async () => undefined),
}));

vi.mock("@/lib/domain-events/outbox", () => ({
  emitDomainEvent: emitDomainEventMock,
}));

vi.mock("@/lib/social/activity", () => ({
  recordTaskActivity: recordTaskActivityMock,
}));

import { sendTaskToTriageInTransaction } from "@/lib/services/triage";

function makeFakeTx(opts: {
  taskRow: {
    id: string;
    qualificationInputRevision: number;
    targetRevision: number;
    reassignmentConsent: Record<string, unknown> | null;
  };
  activityRows?: Array<{ actorId: string | null; payload: Record<string, unknown> }>;
}) {
  const updateSetMock = vi.fn(() => ({ where: async () => [] }));
  let selectCall = 0;

  return {
    tx: {
      select: () => ({
        from: () => {
          selectCall += 1;
          const rows =
            selectCall === 1 ? [opts.taskRow] : (opts.activityRows ?? []);
          const chain = {
            where: () => chain,
            for: async () => rows,
            limit: async () => rows,
          };

          return chain;
        },
      }),
      update: () => ({ set: updateSetMock }),
    } as never,
    updateSetMock,
  };
}

describe("sendTaskToTriageInTransaction reassignment consent binding (F15)", () => {
  it("requires expectedInputRevision, expectedTargetRevision, and idempotencyKey when allowReassignment is true", async () => {
    const base = {
      taskId: "task-1",
      projectId: "proj-1",
      taskRef: "PRJ-1",
      title: "Fix bug",
      actor: { type: "user" as const, id: "user-1" },
      allowReassignment: true,
    };

    const { tx: tx1 } = makeFakeTx({
      taskRow: {
        id: "task-1",
        qualificationInputRevision: 2,
        targetRevision: 1,
        reassignmentConsent: null,
      },
    });

    await expect(sendTaskToTriageInTransaction(tx1, base)).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "reassignment_consent_revision_required" },
    });

    const { tx: tx2 } = makeFakeTx({
      taskRow: {
        id: "task-1",
        qualificationInputRevision: 2,
        targetRevision: 1,
        reassignmentConsent: null,
      },
    });

    await expect(
      sendTaskToTriageInTransaction(tx2, {
        ...base,
        expectedInputRevision: 2,
        expectedTargetRevision: 1,
      }),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "reassignment_consent_idempotency_required" },
    });
  });

  it("honors identical idempotent replay without minting a second round or bumping inputRevision, and rejects conflicting reuse", async () => {
    emitDomainEventMock.mockClear();
    recordTaskActivityMock.mockClear();

    const existingConsent = {
      version: 1,
      actorUserId: "user-1",
      targetRevision: 1,
      inputRevision: 3,
      sourceInputRevision: 2,
      triageRound: "11111111-1111-4111-8111-111111111111",
      grantedAt: "2026-12-30T10:00:00.000Z",
      idempotencyKey: "idem-key-1",
    };
    const { tx: txReplay, updateSetMock } = makeFakeTx({
      taskRow: {
        id: "task-1",
        qualificationInputRevision: 3,
        targetRevision: 1,
        reassignmentConsent: existingConsent,
      },
    });

    await expect(
      sendTaskToTriageInTransaction(txReplay, {
        taskId: "task-1",
        projectId: "proj-1",
        taskRef: "PRJ-1",
        title: "Fix bug",
        actor: { type: "user", id: "user-1" },
        allowReassignment: true,
        expectedInputRevision: 2,
        expectedTargetRevision: 1,
        idempotencyKey: "idem-key-1",
      }),
    ).resolves.toBeUndefined();

    expect(updateSetMock).not.toHaveBeenCalled();
    expect(emitDomainEventMock).not.toHaveBeenCalled();

    const { tx: txConflict } = makeFakeTx({
      taskRow: {
        id: "task-1",
        qualificationInputRevision: 3,
        targetRevision: 1,
        reassignmentConsent: existingConsent,
      },
    });

    await expect(
      sendTaskToTriageInTransaction(txConflict, {
        taskId: "task-1",
        projectId: "proj-1",
        taskRef: "PRJ-1",
        title: "Fix bug",
        actor: { type: "user", id: "user-1" },
        allowReassignment: true,
        expectedInputRevision: 2,
        expectedTargetRevision: 2,
        idempotencyKey: "idem-key-1",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "reassignment_idempotency_conflict" },
    });
  });
});
