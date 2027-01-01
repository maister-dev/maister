import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import {
  executionAssignments,
  executionCommands,
  projectAgentConversationTurns,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { reserveConversationWorkspace } from "@/lib/execution-host/workspace-preparation";
import { resolveWorkspaceReceiptPeer } from "@/lib/execution-host/workspace-prepare-receipts";
import * as retained from "@/lib/execution-host/workspace-retained-operation";
import { claimLifecycleOperation } from "@/lib/workbench-lifecycle/claims";
import { seedConversationAdmission } from "@/test-support/conversation-admission";
import { raceBehindLock } from "@/test-support/fault-barriers";
import { completeConversationWorkspace } from "@/test-support/project-agent-conversation-host";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import { completeCommand } from "@/test-support/private-workspace-retirement";
import { previewConversation, sendConversation } from "../intake";
import { disposeConversationWorkspace } from "../disposal";

it("IT-EDGE-PAC-03 retires only a settled private Run’s original empty workspace and replays both custody receipts after worker death", async () => {
  await withSelectedHostCase(
    "conversation_disposal",
    async ({ database, root, resources }) => {
      const { actor, host, fake } = await seedConversationAdmission(database, root);
      const db: Db = database.db;
      const intent = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        question: "Explain a convention.",
        references: [],
      };
      const create = async () => {
        const { proof } = await previewConversation(db, actor, intent);
        const { receipt } = await sendConversation(db, actor, randomUUID(), {
          intent,
          proof,
        });

        return receipt.turnId;
      };
      const settle = async (runId: string) => {
        await db.transaction(async (tx) => {
          await tx
            .update(runs)
            .set({ status: "Abandoned", endedAt: new Date() })
            .where(eq(runs.id, runId));
          await tx
            .update(projectAgentConversationTurns)
            .set({ disposition: "cancelled", settledAt: new Date() })
            .where(eq(projectAgentConversationTurns.runId, runId));
          await releaseAssignmentForRun(tx, runId, "run_terminal");
        });
      };
      const reserve = async (runId: string) => {
        const [assignment] = await db
          .select()
          .from(executionAssignments)
          .where(eq(executionAssignments.runId, runId));

        return db.transaction((tx) =>
          reserveConversationWorkspace(
            tx,
            { assignment, host },
            actor.projectId,
          ),
        );
      };
      const unallocated = await create();

      expect(await disposeConversationWorkspace(db, unallocated)).toBe(false);
      await settle(unallocated);
      expect(await disposeConversationWorkspace(db, unallocated)).toBe(true);

      const runId = await create();
      const workspaceId = await reserve(runId);
      const handle = await completeConversationWorkspace(database, runId);
      const inspect = async () =>
        (
          await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
        )[0];
      const dispose = () => disposeConversationWorkspace(db, runId);

      expect(await dispose()).toBe(false);
      await settle(runId);
      await expect(
        claimLifecycleOperation({
          database: db,
          runId,
          workspaceId,
          operation: "retention_gc",
          expectedRunStatus: "Abandoned",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });

      const receipts = vi.spyOn(retained, "settleRetainedWorkspaceCommand");

      resources.defer(() => {
        receipts.mockRestore();
      });
      receipts.mockImplementation(async (client, command) => {
        const terminal = await completeCommand(client, command);

        if (command.state !== "succeeded")
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Interrupted after host receipt",
          );

        return terminal;
      });

      expect(await dispose()).toBe(false);
      const claim = (await inspect()).lifecycleOperationAttemptId;

      expect(claim).toBeTruthy();
      expect(await dispose()).toBe(false);
      expect(await inspect()).toMatchObject({
        removedAt: null,
        lifecycleOperationAttemptId: claim,
      });
      receipts.mockImplementation(async (client, command) => {
        const terminal = await completeCommand(client, command);

        return command.kind === "workspace.release"
          ? {
              ...terminal,
              result: { ...terminal.result, quiescenceId: randomUUID() },
            }
          : terminal;
      });
      expect(await dispose()).toBe(false);
      expect(await inspect()).toMatchObject({
        removedAt: null,
        lifecycleOperationAttemptId: claim,
      });
      // Withdrawing launch isolation must not strand the original private handle.
      await database.pool.query(
        "UPDATE execution_hosts SET capabilities=(capabilities - 'workspaceProtocol' - 'isolation') || '{\"conversationWorkspace\":1}' WHERE id=$1",
        [host.id],
      );
      receipts.mockImplementation(async (client, command) => {
        await resolveWorkspaceReceiptPeer(client, command, fake.transport);
        return completeCommand(client, command);
      });
      const settledDisposals = await raceBehindLock(
        database.pool,
        "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE",
        [workspaceId],
        [dispose, dispose],
      );

      expect(settledDisposals.every((r) => r.status === "fulfilled")).toBe(
        true,
      );
      const raced = settledDisposals.map((r) => {
        if (r.status !== "fulfilled") throw r.reason;
        return r.value;
      });

      expect(raced).toContain(true);
      await database.pool.query("UPDATE execution_hosts SET capabilities=$1 WHERE id=$2", [host.capabilities, host.id]);
      receipts.mockImplementation(completeCommand);
      expect(await dispose()).toBe(true);
      const commands = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, runId));
      const preserve = commands.filter((c) => c.kind === "workspace.preserve");
      const release = commands.filter((c) => c.kind === "workspace.release");
      const payload = {
        claimId: claim,
        quiescenceId: claim,
        disposition: "empty_verified",
        generation: 1,
        fence: 1,
      };

      expect(preserve).toMatchObject([
        { targetSessionId: handle, state: "succeeded", payload },
      ]);
      expect(release).toMatchObject([
        {
          targetSessionId: handle,
          state: "succeeded",
          payload: {
            ...payload,
            dispositionId: preserve[0].id,
            proof: preserve[0].result?.proof,
          },
        },
      ]);
      expect(await inspect()).toMatchObject({
        removedAt: expect.any(Date),
        archivedCommit: null,
        archivedBranch: null,
        removalKind: "retention_gc",
        preservationOutcome: "not_needed",
      });
      const [outcome] = await db
        .select({
          status: runs.status,
          released: projectAgentConversationTurns.releasedAt,
        })
        .from(runs)
        .innerJoin(
          projectAgentConversationTurns,
          eq(projectAgentConversationTurns.runId, runs.id),
        )
        .where(eq(runs.id, runId));

      expect(outcome).toEqual({ status: "Abandoned", released: null });

      const ambiguous = await create();

      await reserve(ambiguous);
      await settle(ambiguous);
      expect(await disposeConversationWorkspace(db, ambiguous)).toBe(false);
      const dirty = await create();

      await reserve(dirty);
      await completeConversationWorkspace(database, dirty);
      await settle(dirty);
      receipts.mockImplementation(async (client, command) => {
        const [failed] = await client
          .update(executionCommands)
          .set({ state: "failed", completedAt: new Date() })
          .where(eq(executionCommands.id, command.id))
          .returning();

        return failed;
      });
      expect(await disposeConversationWorkspace(db, dirty)).toBe(false);
      expect(await disposeConversationWorkspace(db, dirty)).toBe(false);
      const dirtyCommands = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, dirty));

      expect(
        dirtyCommands.filter((c) =>
          ["workspace.preserve", "workspace.release"].includes(c.kind),
        ),
      ).toMatchObject([
        {
          kind: "workspace.preserve",
          state: "failed",
          payload: { disposition: "empty_verified" },
        },
      ]);

      // Fenced (unsent) workspace.prepare without an executionWorkspaceId
      // retires cleanly without stranding the settled private turn.
      const fencedTurn = await create();
      await reserve(fencedTurn);
      await db
        .update(executionCommands)
        .set({
          state: "fenced",
          transportState: "not_sent",
          completedAt: new Date(),
        })
        .where(eq(executionCommands.runId, fencedTurn));
      await settle(fencedTurn);
      expect(await disposeConversationWorkspace(db, fencedTurn)).toBe(true);

      // Host-rejected workspace.prepare (terminal 4xx receipt, no workspace handle)
      // also proves no host workspace exists and retires cleanly.
      const rejectedTurn = await create();
      await reserve(rejectedTurn);
      const [rejectedCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, rejectedTurn));
      await db
        .update(executionCommands)
        .set({
          state: "failed",
          transportState: "acknowledged",
          completedAt: new Date(),
          receiptEvidence: {
            commandId: rejectedCmd.id,
            runId: rejectedTurn,
            assignmentEpoch: rejectedCmd.assignmentEpoch,
            kind: "workspace.prepare",
            phase: "rejected",
            inflight: false,
            httpStatus: 422,
            body: { reason: "workspace_rejected" },
            receivedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            eventId: null,
          },
        })
        .where(eq(executionCommands.id, rejectedCmd.id));
      await settle(rejectedTurn);
      expect(await disposeConversationWorkspace(db, rejectedTurn)).toBe(true);
    },
  );
}, 120_000);
