import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { loadRunnerIsolationSettings } from "../isolation-settings";

import {
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
} from "@/lib/db/schema";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";

it("loads only the selected revisioned settings through the admission transaction", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "runner_isolation_settings",
  });

  try {
    await declareCurrentTestDatabaseWriter(database);
    const project = await seedProjectRow(database.db);
    const runnerId = "fixture-codex-isolation";

    await database.db.transaction(async (tx) => {
      const settings = await loadRunnerIsolationSettings(
        { projectId: null, runnerIds: [] },
        tx,
      );

      expect(settings).toEqual({
        admissionState: "prepare",
        platform: { revision: 0, policy: null },
        project: null,
        runners: new Map(),
      });
      const { rows } = await database.pool.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('maister.isolation.settings.singleton', 0)) AS acquired",
      );

      expect(rows).toEqual([{ acquired: false }]);
    });

    await database.db.transaction(async (tx) => {
      await tx.insert(platformRuntimeSettings).values({ id: "singleton" });
      await tx
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));
      await tx
        .update(projects)
        .set({
          isolationRevision: 1n,
          isolationPolicy: { required: true, network: "none" },
        })
        .where(eq(projects.id, project.id));
      await tx.insert(platformAcpRunners).values({
        id: runnerId,
        adapter: "codex",
        capabilityAgent: "codex",
        model: "fixture",
        provider: { kind: "openai_compatible", apiKey: "env:FIXTURE_PROVIDER" },
      });
      await tx
        .update(platformAcpRunners)
        .set({ isolationRevision: 1n, isolationPolicy: { toolIds: [] } })
        .where(eq(platformAcpRunners.id, runnerId));

      const settings = await loadRunnerIsolationSettings(
        { projectId: project.id, runnerIds: [runnerId] },
        tx,
      );

      expect(settings).toEqual({
        admissionState: "active",
        platform: { revision: 0, policy: null },
        project: {
          id: project.id,
          revision: 1,
          policy: { required: true, network: "none" },
        },
        runners: new Map([
          [runnerId, { id: runnerId, revision: 1, policy: { toolIds: [] } }],
        ]),
      });
    });

    const projectless = await loadRunnerIsolationSettings(
      { projectId: null, runnerIds: [runnerId] },
      database.db,
    );

    expect(projectless.project).toBeNull();
    expect(projectless.runners.get(runnerId)?.revision).toBe(1);
  } finally {
    await database.stop();
  }
}, 180_000);
