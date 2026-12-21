import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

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
import {
  capabilityImports,
  executionCommands,
  executionHosts,
  projectDependencySetupReceipts,
  projectHostOperations,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  workspaces,
} from "@/lib/db/schema";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { localDirectoryContentDigest } from "@/lib/flows";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";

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
  );
}, 180_000);
