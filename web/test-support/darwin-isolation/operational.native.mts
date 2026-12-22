import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";

import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { registerPackageAgents } from "@/lib/agents/registry";
import {
  agentProjectLinks,
  executionCommands,
  executionIsolationBindings,
  hitlRequests,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  packageInstalls,
  projectPackageAttachments,
  runs,
} from "@/lib/db/schema";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { promoteNextPending } from "@/lib/scheduler";
import { stopRunForUser } from "@/lib/runs/stop";
import { git } from "@/test-support/git-fixture";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

async function installAgent(
  db: Db,
  root: string,
  project: { projectId: string; runnerId: string },
  workspace: "none" | "worktree",
  stopDuringPrompt: boolean,
): Promise<string> {
  const id = randomUUID();
  const name = `native-operational-${id.slice(0, 8)}`;
  const installedPath = join(root, name);
  const definition = `---
name: inspect
description: Verify a repository-free workspace
kind: operational
mode: session
risk_tier: ${workspace === "none" ? "read_only" : "standard"}
workspace: ${workspace}
memory: none
platform_mcp: false
completion:
  contract: operational_v1
triggers:
  - manual
---
${workspace === "none" ? "verify-repository-free" : "verify-operational-worktree"}${stopDuringPrompt ? " hold-operational-prompt" : ""}
`;

  await mkdir(join(installedPath, "maister-agents"), { recursive: true });
  await writeFile(join(installedPath, "maister-agents", "inspect.md"), definition);
  await db.insert(packageInstalls).values({
    id,
    sourceUrl: `github.com/maister-dev/${name}`,
    name,
    versionLabel: "v1.0.0",
    resolvedRevision: "fixture",
    manifest: { spec: { compat: { engine_min: "3.10.0" } } },
    manifestDigest: createHash("sha256").update(definition).digest("hex"),
    installedPath,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: project.projectId,
    packageInstallId: id,
    packageName: name,
  });
  await registerPackageAgents(id, db);
  const agentId = `${name}:inspect`;

  await db.insert(agentProjectLinks).values({
    id: randomUUID(),
    agentId,
    projectId: project.projectId,
    enabled: true,
    runnerOverrideId: project.runnerId,
    memoryEnabled: false,
  });
  return agentId;
}

for (const [label, workspace, stopDuringPrompt] of [
  ["repository-free completion with a clean baseline", "none", false],
  ["repository-free Stop during an active prompt", "none", true],
  ["exclusive worktree completion with a clean baseline", "worktree", false],
] as const) {
  it(`native operational agent: ${label}`, async () => {
    await withNativeBoardHost(
      workspace === "worktree" ? "native_operational_worktree" :
        stopDuringPrompt ? "native_operational_stop" : "native_operational",
      seedTaskLaunchFixture,
      async ({ db, root, project, host }) => {
        const source = await git(project.repo, "rev-parse", "HEAD");
        const agentId = await installAgent(db, root, project, workspace, stopDuringPrompt);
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
            status: stopDuringPrompt ? "Abandoned" : "Done",
            agentWorkspace: workspace,
            operationalCleanup: {
              state: "released",
              evidenceIds: stopDuringPrompt ? [expect.any(String)] : [],
            },
            operationalIntegrityBaseline: {
              version: 3, generation: 1,
              ...(workspace === "none"
                ? { resourceKind: "plain_directory", branch: null, head: null, refs: {} }
                : { resourceKind: "worktree", branch: `maister-op/${runId}`,
                    head: source, refs: { [`refs/heads/maister-op/${runId}`]: source } }),
            },
            ...(!stopDuringPrompt && { operationalTerminal: { integrity: "clean" } }),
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
        const disposition = workspace === "worktree" ? "archive" :
          stopDuringPrompt ? "diagnostic_archive" : "empty_verified";
        expect(preserve).toMatchObject({ state: "succeeded", payload: { disposition } });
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
            expect.objectContaining({ verifyPhase: "terminal", verdict: "clean" }),
          ]));
        const [resource] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        expect(resource).toMatchObject({
          role: "primary",
          ...(workspace === "none"
            ? { resourceKind: "plain_directory", pinnedCommit: null, ownedBranchRef: null }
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
        expect(binding).toMatchObject({ state: "retired", retirementKind: "scope_empty" });
      },
    );
  }, 90_000);
}
