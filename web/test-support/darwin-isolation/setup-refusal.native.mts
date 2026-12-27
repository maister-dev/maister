import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import type { taskLaunchV2Preview } from "@/lib/tasks/launch-v2";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { bindPreparedCapability } from "@/lib/capabilities/import";
import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  capabilityImports,
  executionCommands,
  executionHosts,
  flowRevisions,
  flowRunnerRemaps,
  flows,
  projectDependencySetupReceipts,
  projectHostOperations,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { localDirectoryContentDigest } from "@/lib/flows";
import { manifestDigest } from "@/lib/flows/digest";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

import { withNativeBoardHost } from "./board-host.mts";

const execute = promisify(execFile);
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

it("IT-EDGE-ISO-17 refuses a required project setup on the protected Darwin board", async () => {
  await withNativeBoardHost(
    "darwin_setup_refusal",
    seedOfflineAgentProject,
    async ({ db, root, project, host, executionHostId }) => {
      const { projectId, taskId, selection, userId, repo } = project;

      session.userId = userId;
      const legacyBinary = join(root, "legacy-adapter");
      const legacyMarker = `${legacyBinary}.started`;

      // Catch a fallback launch or an unexpected readiness probe within the fixture.
      await writeFile(
        legacyBinary,
        '#!/bin/sh\nprintf attempted > "$0.started"\nexit 1\n',
        { mode: 0o700 },
      );
      vi.stubEnv("MAISTER_ADAPTER_BINARY_CODEX", legacyBinary);
      await writeFile(join(repo, host.offlineEditPath), "original\n", {
        flag: "wx",
      });
      await git(repo, "add", "--", host.offlineEditPath);
      await git(repo, "commit", "-qm", "offline fixture");
      const placement = { kind: "pinned", executionHostId } as const;
      const query = new URLSearchParams({
        taskId,
        ...selection,
        placement: placement.kind,
        executionHostId,
      });
      const url = "http://localhost/api/task-launch-intents";
      const preview = async (): Promise<TaskLaunchOptionsSnapshot> => {
        const response = await options(
          new Request(`${url}/options?${query}`, {
            headers: {
              Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json`,
            },
          }),
        );

        expect(response.status, await response.clone().text()).toBe(200);
        return response.json();
      };
      const hostReadiness = async () => {
        const [row] = await db
          .select({ capabilities: executionHosts.capabilities })
          .from(executionHosts)
          .where(eq(executionHosts.id, executionHostId));

        return row.capabilities.directProjectRunners;
      };
      const ready = await hostReadiness();
      const baseline = await preview();

      expect(ready).toMatchObject({
        revisions: { [project.runnerId]: expect.any(String) },
      });
      expect(baseline).toMatchObject({
        placementV2: placement,
        isolation: { slots: [{ class: "isolated", eligible: true }] },
      });

      const dependency = join(root, "dependency");
      const control = join(root, "setup-control");
      const setup = join(dependency, "setup.sh");
      const marker = "setup-started";

      await mkdir(dependency);
      await mkdir(control);
      await writeFile(setup, `#!/bin/sh\nprintf 'setup ran\\n' > ${marker}\n`, {
        mode: 0o700,
      });
      await execute("/bin/sh", [setup], { cwd: control });
      expect(await readFile(join(control, marker), "utf8")).toBe("setup ran\n");

      const contentWitness = await localDirectoryContentDigest(dependency);
      const dependencyImport = await bindPreparedCapability(
        { db, projectId, trustStatusOverride: "trusted" },
        {
          capabilityRefId: "offline-required-setup",
          source: dependency,
          version: "v1",
          resolvedRevision: contentWitness.slice(0, 40),
          installedPath: dependency,
          contentWitness,
          hasSetup: true,
        },
      );
      expect(dependencyImport.setupStatus).toBe("pending");
      expect(await projectNeedsDependencySetup(db, projectId)).toBe(true);
      const blocked = await preview();

      expect(blocked).toMatchObject({
        placementV2: placement,
        isolation: {
          slots: [
            {
              class: "isolated",
              eligible: false,
              reason: "launch_isolation_unavailable",
            },
          ],
        },
      });
      const refused = await launch(
        new Request(url, {
          method: "POST",
          headers: {
            Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
            "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
            Origin: "http://localhost",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({
            taskId,
            ...selection,
            placement,
            expectedTaskRevision: blocked.taskRevision,
            expectedSettingsToken: blocked.settingsToken,
          }),
        }),
      );

      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        details: { reason: "launch_isolation_unavailable" },
      });
      await reconcilePendingTaskLaunchSources(db);

      expect(
        await db
          .select()
          .from(taskLaunchRequests)
          .where(eq(taskLaunchRequests.taskId, taskId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.taskId, taskId)),
      ).toEqual([]);
      expect(
        await db.select().from(runs).where(eq(runs.taskId, taskId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.projectId, projectId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(projectHostOperations)
          .where(eq(projectHostOperations.projectId, projectId)),
      ).toEqual([]);
      expect(await db.select().from(executionCommands)).toEqual([]);
      expect(await db.select().from(projectDependencySetupReceipts)).toEqual(
        [],
      );
      expect(
        await db
          .select({ setupStatus: capabilityImports.setupStatus })
          .from(capabilityImports)
          .where(eq(capabilityImports.id, dependencyImport.importRowId)),
      ).toEqual([{ setupStatus: "pending" }]);
      expect(await hostReadiness()).toEqual(ready);
      expect(await defaultTransport().health()).toMatchObject({
        kind: "ready",
        sessions: { live: 0, exited: 0, crashed: 0 },
      });
      expect(host.launches()).toBe(0);
      const markers = (await readdir(root, { recursive: true })).filter(
        (file) => basename(file) === marker,
      );

      expect(markers).toEqual([join("setup-control", marker)]);
      await expect(stat(legacyMarker)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
    { runnerEvidence: "fixed" },
  );
}, 180_000);

it("IT-EDGE-ISO-17 refuses unqualified Flow helpers, commands and probes on the protected Darwin board", async () => {
  await withNativeBoardHost(
    "darwin_flow_companion_refusal",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      const { flowId, projectId, runnerId, userId } = project;
      session.userId = userId;
      const legacyBinary = join(root, "legacy-adapter");
      const legacyMarker = legacyBinary + ".started";
      await writeFile(legacyBinary, '#!/bin/sh\nprintf attempted > "$0.started"\nexit 1\n', {
        mode: 0o700,
      });
      vi.stubEnv("MAISTER_ADAPTER_BINARY_CODEX", legacyBinary);
      const placement = { kind: "pinned", executionHostId } as const;
      const url = "http://localhost/api/task-launch-intents";
      const author = {
        id: "author",
        type: "ai_coding",
        session: "default",
        settings: { workspaceAccess: "write", mcps: [] },
        action: { prompt: "Create " + host.offlineEditPath },
        transitions: { success: "done" },
      } as const;
      const marker = "companion-started";
      const script = `#!/bin/sh\nprintf 'companion ran\n' > ${marker}\n`;
      const control = join(root, "companion-control");
      const controlScript = join(control, "setup.sh");
      await mkdir(control);
      await writeFile(controlScript, script, { mode: 0o700 });
      await execute("/bin/sh", [controlScript], { cwd: control });
      expect(await readFile(join(control, marker), "utf8")).toBe("companion ran\n");

      // Commands that consume executable package assets are outside the offline profile.
      const invokeHelper = 'bash "$MAISTER_FLOW_DIR/helper.sh"';
      const companions = [
        { name: "baseline", definition: { nodes: [author] } },
        { name: "helper", definition: { nodes: [author], setup: "setup.sh" } },
        {
          name: "command",
          definition: {
            nodes: [{
              id: "generate",
              type: "cli",
              action: { command: invokeHelper },
              transitions: { success: author.id },
            }, author],
          },
        },
        {
          name: "gate",
          definition: {
            nodes: [{
              id: "generate",
              type: "cli",
              action: { command: "true" },
              pre_finish: { gates: [{ id: "verify", kind: "command_check", command: invokeHelper }] },
              transitions: { success: author.id },
            }, author],
          },
        },
        {
          name: "probe",
          definition: {
            nodes: [author],
            requirements: [{ name: "Package probe", probe: invokeHelper }],
          },
        },
      ] as const;

      for (const [index, { name, definition }] of companions.entries()) {
        const revisionId = randomUUID();
        const taskId = randomUUID();
        const installedPath = join(root, `flow-${name}`);
        const manifest = flowYamlV1Schema.parse({
          schemaVersion: 1,
          name: "Offline Flow " + name,
          compat: { engine_min: "3.18.0" },
          ambient_memory_enabled: false,
          sessions: { default: { runner: { capability_agent: "codex" } } },
          ...definition,
        });
        const digest = manifestDigest(manifest);
        await mkdir(installedPath);
        await writeFile(join(installedPath, "flow.yaml"), JSON.stringify(manifest));
        const fileName = name === "helper" ? "setup.sh" : "helper.sh";
        await writeFile(join(installedPath, fileName), script, { mode: 0o700 });
        await db.insert(flowRevisions).values({
          id: revisionId,
          flowRefId: flowId,
          source: "local",
          installedPath,
          manifest,
          schemaVersion: 1,
          versionLabel: "v1",
          resolvedRevision: digest,
          manifestDigest: digest,
          engineMin: "3.18.0",
          setupStatus: name === "helper" ? "pending" : "not_required",
          packageStatus: "Installed",
          execTrust: "trusted",
        });
        await db.update(flows).set({
          installedPath,
          manifest,
          revision: digest,
          enabledRevisionId: revisionId,
        }).where(eq(flows.id, flowId));
        await db.insert(flowRunnerRemaps).values({
          id: randomUUID(),
          projectId,
          flowRevisionId: revisionId,
          slotKey: "session:default",
          mappedRunnerId: runnerId,
          status: "Mapped",
        });
        await db.insert(tasks).values({
          id: taskId,
          projectId,
          number: index + 1,
          title: "Offline Flow " + name,
          prompt: "Create " + host.offlineEditPath,
          flowId,
          runnerId,
        });
        const query = new URLSearchParams({ taskId, placement: placement.kind, executionHostId });
        const preview = await options(new Request(url + "/options?" + query, {
          headers: { Accept: TASK_LAUNCH_V2_MEDIA_TYPE },
        }));
        expect(preview.status, name).toBe(200);
        const selection: Awaited<ReturnType<typeof taskLaunchV2Preview>> = await preview.json();
        expect(selection, name).toMatchObject({
          placement,
          isolation: {
            slots: [{
              slotKey: "default",
              class: "isolated",
              eligible: name === "baseline",
              reason: name === "baseline" ? null : "launch_isolation_unavailable",
            }],
          },
        });
        if (name === "baseline") continue;

        const refused = await launch(new Request(url, {
          method: "POST",
          headers: {
            Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
            "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
            Origin: "http://localhost",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({
            taskId,
            placement,
            expectedTaskRevision: selection.taskRevision,
            expectedSettingsToken: selection.settingsToken,
          }),
        }));
        expect(refused.status, name).toBe(409);
        expect(await refused.json(), name).toMatchObject({
          details: { reason: "launch_isolation_unavailable" },
        });
      }

      await reconcilePendingTaskLaunchSources(db);
      expect(await db.select().from(taskLaunchRequests)).toEqual([]);
      expect(await db.select().from(taskLaunchIntents)).toEqual([]);
      expect(await db.select().from(runs)).toEqual([]);
      expect(await db.select().from(workspaces)).toEqual([]);
      expect(await db.select().from(projectHostOperations)).toEqual([]);
      expect(await db.select().from(executionCommands)).toEqual([]);
      expect(await defaultTransport().health()).toMatchObject({
        kind: "ready",
        sessions: { live: 0, exited: 0, crashed: 0 },
      });
      expect(host.launches()).toBe(0);
      const markers = (await readdir(root, { recursive: true })).filter(
        (file) => basename(file) === marker,
      );
      expect(markers).toEqual([join("companion-control", marker)]);
      await expect(stat(legacyMarker)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}, 180_000);
