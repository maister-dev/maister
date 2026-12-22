import { access, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { installNativeOperationalAgent } from "./operational-agent.mts";

import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import {
  agents,
  executionAssignments,
  executionCommands,
  executionIsolationBindings,
  hitlRequests,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  platformRuntimeSettings,
  runs,
} from "@/lib/db/schema";
import { readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { promoteNextPending } from "@/lib/scheduler";
import { stopRunForUser } from "@/lib/runs/stop";
import { git } from "@/test-support/git-fixture";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

for (const [label, workspace, instruction, integrity] of [
  ["repository-free completion with a clean baseline", "none", "", "clean"],
  ["repository-free Stop during an active prompt", "none", "hold-operational-prompt", null],
  ["exclusive worktree completion with a clean baseline", "worktree", "", "clean"],
  ["pinned read-only checkout with a clean baseline", "repo_read", "", "clean"],
  ["IT-EDGE-ISO-22 attributable worktree edit", "worktree", "leave-operational-edit", "changed"],
  ["IT-EDGE-ISO-22 bounded inspection", "worktree", "exceed-inspection-limit", "indeterminate"],
] as const) {
  const stopDuringPrompt = integrity === null;
  const diagnostic = integrity !== "clean";
  it(`native operational agent: ${label}`, async () => {
    await withNativeBoardHost(
      workspace === "worktree" ? "native_operational_worktree" :
        workspace === "repo_read" ? "native_operational_repo_read" :
        stopDuringPrompt ? "native_operational_stop" : "native_operational",
      seedTaskLaunchFixture,
      async ({ db, root, project, host }) => {
        if (workspace === "repo_read") {
          await writeFile(join(project.repo, host.offlineEditPath), "original\n", { flag: "wx" });
          await git(project.repo, "add", "--", host.offlineEditPath);
          await git(project.repo, "commit", "-qm", "Pinned read-only source fixture");
        }
        const source = await git(project.repo, "rev-parse", "HEAD");
        if (integrity === "indeterminate")
          await db.update(platformRuntimeSettings).set({ workspaceIntegrityMaxSizeMiB: 1 })
            .where(eq(platformRuntimeSettings.id, "singleton"));
        const agentId = await installNativeOperationalAgent(db, root, project, workspace, instruction);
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
        expect(await promoteNextPending({
          db, pool: "agent", startAgentRun: async () => {},
        })).toMatchObject({ promotedRunId: runId });
        const [assignment] = await db.select().from(executionAssignments)
          .where(eq(executionAssignments.runId, runId));
        expect(await readOfflineAdmission(db, assignment)).toMatchObject({
          source: { kind: "agent", operational: workspace },
          slot: { required: true, policy: { workspace } },
        });
        const driver = startAgentSession(runId, { db });

        if (stopDuringPrompt) {
          await vi.waitFor(async () => {
            const homes = await readdir(join(root, "homes"), { recursive: true });
            expect(homes.some((name) => name.endsWith("/operational-prompt.fixture"))).toBe(true);
          }, { timeout: 15_000, interval: 100 });
          expect(await stopRunForUser(project.userId, runId)).toMatchObject({
            ok: true, runStatus: "Abandoned", supervisorStopped: true,
          });
        }

        await driver;
        await vi.waitFor(async () => {
          const [run] = await db.select().from(runs).where(eq(runs.id, runId));
          expect(run).toMatchObject({
            status: stopDuringPrompt ? "Abandoned" : diagnostic ? "Failed" : "Done",
            agentWorkspace: workspace,
            operationalCleanup: {
              state: "released",
              evidenceIds: stopDuringPrompt ? [expect.any(String)] :
                diagnostic ? [expect.any(String), expect.any(String)] : [],
            },
            operationalIntegrityBaseline: {
              version: 3, generation: 1,
              ...(workspace === "none"
                ? { resourceKind: "plain_directory", branch: null, head: null, refs: {} }
                : workspace === "repo_read"
                  ? { resourceKind: "ephemeral_checkout", branch: "HEAD", head: source }
                  : { resourceKind: "worktree", branch: `maister-op/${runId}`,
                      head: source, refs: { [`refs/heads/maister-op/${runId}`]: source } }),
            },
            ...(!stopDuringPrompt && { operationalTerminal: { integrity } }),
            isolationDecisions: { slots: [expect.objectContaining({ required: true })] },
          });
        }, { timeout: 15_000, interval: 100 });

        const commands = await db.select().from(executionCommands).where(eq(executionCommands.runId, runId));
        expect(commands.map(({ kind }) => kind)).toEqual(expect.arrayContaining([
          "workspace.prepare", "workspace.integrity.capture", "workspace.materialize",
          "workspace.integrity.advance", "session.create", "session.prompt",
          "workspace.preserve", "workspace.release",
        ]));
        const preserve = commands.find(({ kind }) => kind === "workspace.preserve");
        const release = commands.find(({ kind }) => kind === "workspace.release");
        const disposition = diagnostic ? "diagnostic_archive" : workspace === "worktree" ? "archive" :
          workspace === "repo_read" ? "clean_verified" : "empty_verified";
        if (workspace === "repo_read") expect(commands.find(({ kind }) => kind === "workspace.prepare"))
          .toMatchObject({ payload: { mode: "readOnlyCheckout", commit: source } });
        expect(preserve).toMatchObject({ state: "succeeded", payload: { disposition } });
        if (diagnostic) {
          const [original] = await db.select({ cleanup: runs.operationalCleanup })
            .from(runs).where(eq(runs.id, runId));
          const ids = original.cleanup?.evidenceIds;
          expect(new Set(ids).size).toBe(stopDuringPrompt ? 1 : 2);
          expect(preserve?.result).toMatchObject({ evidenceObjectIds: expect.arrayContaining(ids ?? []) });
        }
        expect(release).toMatchObject({
          state: "succeeded",
          payload: { disposition, dispositionId: preserve?.id },
        });
        const observations = await db.select().from(operationalIntegrityObservations)
          .where(eq(operationalIntegrityObservations.runId, runId));
        expect(observations).toEqual(expect.arrayContaining([
          expect.objectContaining({ stage: "capture", generation: 0, verdict: "clean" }),
          expect.objectContaining({ stage: "advance", generation: 1, verdict: "clean" }),
          expect.objectContaining({ verifyPhase: "pre_create", verdict: "clean" }),
          expect.objectContaining({ verifyPhase: "pre_prompt", verdict: "clean" }),
        ]));
        if (!stopDuringPrompt)
          expect(observations).toEqual(expect.arrayContaining([
            expect.objectContaining({ verifyPhase: "terminal", verdict: integrity,
              ...(integrity === "indeterminate" && { reasonCodes: ["operational_integrity_limit"] }) }),
          ]));
        const [agent] = await db.select({ quarantinedAt: agents.quarantinedAt }).from(agents)
          .where(eq(agents.id, agentId));
        expect(agent.quarantinedAt).toEqual(integrity === "changed" ? expect.any(Date) : null);
        const [resource] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        expect(resource).toMatchObject({
          role: "primary",
          ...(workspace === "none"
            ? { resourceKind: "plain_directory", pinnedCommit: null, ownedBranchRef: null }
            : workspace === "repo_read"
              ? { resourceKind: "ephemeral_checkout", pinnedCommit: source, ownedBranchRef: null }
              : { resourceKind: "worktree", pinnedCommit: source,
                  ownedBranchRef: `refs/heads/maister-op/${runId}` }),
          executionWorkspaceId: expect.stringMatching(/^ws_[0-9a-f]{32}$/u),
          removedAt: expect.any(Date),
        });
        if (!resource?.executionWorkspaceId) throw new Error("Missing operational workspace handle");
        await expect(access(host.checkoutPath(resource.executionWorkspaceId))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await db.select().from(hitlRequests).where(eq(hitlRequests.runId, runId))).toEqual([]);
        expect(await git(project.repo, "rev-parse", "HEAD")).toBe(source);
        expect(await git(project.repo, "status", "--porcelain")).toBe("");
        expect(host.launches()).toBe(1);
        expect(host.processPhases(runId)).toEqual(["released"]);
        const [binding] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.runId, runId));
        expect(binding?.executionId).toEqual(expect.any(String));
        if (!binding?.executionId) throw new Error("Missing native isolation binding");
        expect(host.retirementKind(binding.executionId)).toBe("scope_empty");
        expect(binding).toMatchObject({
          state: "retired", retirementKind: "scope_empty", isolationIntent: { policy: { workspace } },
        });
      },
      workspace === "repo_read" ? { repoRead: true } : {},
    );
  }, 90_000);
}
