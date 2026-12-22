import type { CommandReceiptV2 } from "../../../runtime/command-evidence";

import { lstat } from "node:fs/promises";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { parseCommandReceiptV2 } from "../../../runtime/command-evidence";
import { withNativeBoardHost } from "./board-host.mts";
import { installNativeOperationalAgent } from "./operational-agent.mts";

import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import {
  executionAssignments,
  executionCommands,
  executionIsolationBindings,
  operationalWorkspaceResources,
  runResults,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { promoteNextPending } from "@/lib/scheduler";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it("IT-EDGE-ISO-22 retains the original operational resource until the late native retirement receipt", async () => {
  await withNativeBoardHost(
    "native_operational_late_retirement",
    seedTaskLaunchFixture,
    async ({ db, root, project, host }) => {
      const agentId = await installNativeOperationalAgent(db, root, project, "none", "");
      const fetchOriginal = globalThis.fetch;
      let withheld: CommandReceiptV2 | undefined;
      let delivered: CommandReceiptV2 | undefined;
      let allowProof = false;
      const receiptFault = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const response = await fetchOriginal(input, init);
        const url = new URL(input instanceof Request ? input.url : input);
        if (
          url.origin !== new URL(host.url).origin ||
          !/^\/commands\/[^/]+$/u.test(url.pathname) ||
          !response.ok
        )
          return response;
        const body: unknown = await response.clone().json();
        if (!body || typeof body !== "object" ||
            !("isolationRetirement" in body) || !body.isolationRetirement)
          return response;
        const receipt = parseCommandReceiptV2(body);
        if (receipt.kind !== "session.create") return response;
        if (allowProof) {
          delivered = receipt;
          return response;
        }

        withheld = receipt;
        const { isolationRetirement: _delayed, ...originalReceipt } = receipt;
        return Response.json(originalReceipt, { status: response.status });
      });

      try {
        const launched = await launchAgentRun({
          agentId,
          projectId: project.projectId,
          userId: project.userId,
          trigger: { source: "manual" },
          db,
        });
        if (!("runId" in launched)) throw new Error("Missing operational Run ID");
        const { runId } = launched;

        await vi.waitFor(async () => {
          await recoverExecutionCommands({ db, graceMs: 0 });
          const [state] = await db.select({
            ready: workspacePreparationReadySql(sql`${runs.id}`),
          }).from(runs).where(eq(runs.id, runId));
          expect(state?.ready).toBe(true);
        }, { timeout: 15_000, interval: 150 });

        const [prepared] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        if (!prepared?.executionWorkspaceId) throw new Error("Missing prepared workspace handle");
        const checkout = host.checkoutPath(prepared.executionWorkspaceId);
        const original = await lstat(checkout, { bigint: true });
        expect(original.isDirectory()).toBe(true);

        expect(await promoteNextPending({
          db, pool: "agent", startAgentRun: async () => {},
        })).toMatchObject({ promotedRunId: runId });
        await startAgentSession(runId, { db });

        const before = await vi.waitUntil(async () => {
          const [run] = await db.select().from(runs).where(eq(runs.id, runId));
          return run?.operationalCleanup?.state === "retry" ? run : false;
        }, { timeout: 10_000, interval: 100 });
        expect(before).toMatchObject({
          status: "Done",
          operationalTerminal: { integrity: "clean", validation: "valid" },
          operationalCleanup: {
            errorCode: "operational_isolation_retirement_pending",
            removedAt: null,
          },
        });
        const accepted = await db.select().from(runResults).where(eq(runResults.runId, runId));
        expect(accepted).toHaveLength(1);
        const dueAt = before.operationalCleanup?.dueAt;
        const retirement = withheld?.isolationRetirement;
        if (!dueAt || !retirement?.executionId)
          throw new Error("Missing the retry deadline or the genuine native receipt");
        expect(withheld).toMatchObject({ runId, phase: "completed" });
        expect(retirement.reason).toBe("scope_empty");
        expect(host.retirementKind(retirement.executionId)).toBe("scope_empty");
        expect(host.processPhases(runId)).toEqual(["released"]);

        const [binding] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.runId, runId));
        expect(binding).toMatchObject({
          commandId: withheld?.commandId,
          executionId: retirement.executionId,
          retirementDigest: null,
          physicalRetiredAt: null,
        });
        expect(binding.state).not.toBe("retired");
        const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
        const [resource] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        expect(resource).toMatchObject({
          id: prepared.id,
          role: "primary",
          executionWorkspaceId: prepared.executionWorkspaceId,
          removedAt: null,
        });
        expect(workspace).toMatchObject({
          executionWorkspaceId: resource.executionWorkspaceId,
          removedAt: null,
        });
        expect(await lstat(checkout, { bigint: true })).toMatchObject({
          dev: original.dev,
          ino: original.ino,
          birthtimeNs: original.birthtimeNs,
        });
        const beforeCommands = await db.select({ kind: executionCommands.kind })
          .from(executionCommands).where(eq(executionCommands.runId, runId));
        expect(beforeCommands.map(({ kind }) => kind)).not.toContain("workspace.preserve");
        expect(beforeCommands.map(({ kind }) => kind)).not.toContain("workspace.release");

        allowProof = true;
        expect(await disposeOperationalRun(runId, { db, now: new Date(dueAt) })).toBe("released");
        expect(delivered).toEqual(withheld);

        const [after] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(after.status).toBe(before.status);
        expect(after.endedAt).toEqual(before.endedAt);
        expect(after.operationalTerminal).toEqual(before.operationalTerminal);
        expect(await db.select().from(runResults).where(eq(runResults.runId, runId)))
          .toEqual(accepted);
        expect(after.operationalCleanup).toMatchObject({ state: "released", errorCode: null });
        const [retired] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, binding.id));
        expect(retired).toMatchObject({
          state: "retired",
          executionId: retirement.executionId,
          retirementKind: retirement.reason,
          retirementDigest: retirement.evidenceDigest,
          physicalRetiredAt: new Date(retirement.observedAt),
        });
        const [removed] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.id, resource.id));
        expect(removed).toMatchObject({
          executionWorkspaceId: workspace.executionWorkspaceId,
          removedAt: expect.any(Date),
        });
        const [removedWorkspace] = await db.select().from(workspaces)
          .where(eq(workspaces.id, workspace.id));
        expect(removedWorkspace).toMatchObject({
          executionWorkspaceId: workspace.executionWorkspaceId,
          removedAt: expect.any(Date),
        });
        const commands = await db.select().from(executionCommands).where(eq(executionCommands.runId, runId));
        const preserves = commands.filter(({ kind }) => kind === "workspace.preserve");
        const releases = commands.filter(({ kind }) => kind === "workspace.release");
        expect(preserves).toHaveLength(1);
        expect(preserves[0]).toMatchObject({ state: "succeeded", targetSessionId: workspace.executionWorkspaceId });
        expect(releases).toHaveLength(1);
        expect(releases[0]).toMatchObject({
          state: "succeeded",
          targetSessionId: workspace.executionWorkspaceId,
          payload: { dispositionId: preserves[0].id },
        });
        expect(commands.filter(({ kind }) => kind === "session.create")).toHaveLength(1);
        expect(await db.select().from(executionAssignments).where(eq(executionAssignments.runId, runId)))
          .toHaveLength(1);
        await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        receiptFault.mockRestore();
      }
    },
  );
}, 90_000);
