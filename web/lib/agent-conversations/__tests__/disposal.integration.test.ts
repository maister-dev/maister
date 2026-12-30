import type { Db } from "@/lib/execution-host/db";
import type { ExecutionCommand } from "@/lib/db/schema";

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
import * as retained from "@/lib/execution-host/workspace-retained-operation";
import { claimLifecycleOperation } from "@/lib/workbench-lifecycle/claims";
import { seedConversationAdmission } from "@/test-support/conversation-admission";
import { completeConversationWorkspace } from "@/test-support/project-agent-conversation-host";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { previewConversation, sendConversation } from "../intake";
import { disposeConversationWorkspace } from "../disposal";

async function completeCommand(db: Db, command: ExecutionCommand) {
  if (command.state === "succeeded") return command;
  const identity = {
    ...command.payload,
    handle: command.targetSessionId,
  };
  const evidence = { ...identity, dispositionId: command.id, empty: true };
  const result =
    command.kind === "workspace.preserve"
      ? { ...evidence, proof: workspaceEvidenceDigest(evidence) }
      : { ...identity, removed: true, gitRegistration: "never_registered" };
  const [terminal] = await db
    .update(executionCommands)
    .set({
      state: "succeeded",
      completedAt: new Date(),
      result: {
        ...result,
        eventId: randomUUID(),
        outcomeSha256: "a".repeat(64),
      },
    })
    .where(eq(executionCommands.id, command.id))
    .returning();

  return terminal;
}

it("IT-EDGE-PAC-03 retires only a settled private Run’s original empty workspace and replays both custody receipts after worker death", async () => {
  await withSelectedHostCase(
    "conversation_disposal",
    async ({ database, root, resources }) => {
      const { actor, host } = await seedConversationAdmission(database, root);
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
      receipts.mockImplementation(completeCommand);
      const raced = await Promise.all([dispose(), dispose()]);

      expect(raced).toContain(true);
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
    },
  );
}, 120_000);
