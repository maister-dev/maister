import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  executionIsolationSettingEdits,
  platformRuntimeSettings,
} from "@/lib/db/schema";
import { writePlatformIsolation } from "@/lib/execution-isolation/settings";
import { insertActivePrincipal } from "@/test-support/active-principal";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";

describe("execution-isolation/settings hardening & precedence", () => {
  it("checks current DB revision before rejecting required platform policy so stale revision + required:true returns isolation_settings_revision_changed", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "execution_isolation_settings",
      poolMax: 4,
    });

    onTestFinished(() => database.stop());
    await declareCurrentTestDatabaseWriter(database);
    const db: Db = database.db;
    const { id: actorId } = await insertActivePrincipal(database.db, {
      role: "admin",
    });
    const first = await db.transaction((tx) =>
      writePlatformIsolation(tx, actorId, {
        expectedRevision: 0,
        value: { workspace: "worktree" },
      }),
    );

    expect(first.revision).toBe(1);

    await expect(
      db.transaction((tx) =>
        writePlatformIsolation(tx, actorId, {
          expectedRevision: 0,
          value: { required: true, workspace: "worktree" },
        }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "isolation_settings_revision_changed" },
    });

    await expect(
      db.transaction((tx) =>
        writePlatformIsolation(tx, actorId, {
          expectedRevision: 1,
          value: { required: true, workspace: "worktree" },
        }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "isolation_settings_unavailable" },
    });

    const [row] = await database.db
      .select({ revision: platformRuntimeSettings.isolationRevision })
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const edits = await database.db
      .select()
      .from(executionIsolationSettingEdits)
      .where(eq(executionIsolationSettingEdits.ownerId, "singleton"));

    expect(Number(row?.revision)).toBe(1);
    expect(edits).toHaveLength(1);
  }, 60_000);
});
