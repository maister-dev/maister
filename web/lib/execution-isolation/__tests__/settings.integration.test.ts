import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { eq } from "drizzle-orm";

import {
  executionIsolationSettingEdits,
  platformRuntimeSettings,
} from "@/lib/db/schema";
import {
  readSettingsBody,
  writePlatformIsolation,
} from "@/lib/execution-isolation/settings";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const origin = "http://localhost:3999";
const actorId = "isolation-settings-admin";
let database: StartedPostgresTestDb;

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  database = await startMainPostgresTestDb({
    databaseName: "execution_isolation_settings",
    poolMax: 4,
  });
  await declareCurrentTestDatabaseWriter(database);
  await database.pool.query(
    "INSERT INTO users (id, email, role, account_status) VALUES ($1, 'settings-admin@example.test', 'admin', 'active')",
    [actorId],
  );
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

describe("execution-isolation/settings hardening & precedence", () => {
  it("checks origin/auth headers before reading the body and enforces bounded JSON parsing in readSettingsBody", async () => {
    const schema = z.strictObject({ ok: z.boolean() });

    const foreign = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });

    await expect(readSettingsBody(foreign, schema)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(foreign.bodyUsed).toBe(false);

    const bearer = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: {
        origin,
        authorization: "Bearer token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });

    await expect(readSettingsBody(bearer, schema)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(bearer.bodyUsed).toBe(false);

    const oversized = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ padding: "a".repeat(70_000) }),
    });

    await expect(readSettingsBody(oversized, schema)).rejects.toMatchObject({
      code: "CONFIG",
    });

    const malformed = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: { origin, "content-type": "application/json" },
      body: "{bad",
    });

    await expect(readSettingsBody(malformed, schema)).rejects.toMatchObject({
      code: "CONFIG",
    });

    const validWithoutContentType = new Request(
      `${origin}/api/admin/settings`,
      {
        method: "PATCH",
        headers: { origin },
        body: JSON.stringify({ ok: true }),
      },
    );

    await expect(
      readSettingsBody(validWithoutContentType, schema),
    ).resolves.toEqual({ ok: true });
  });

  it("checks current DB revision before rejecting required platform policy so stale revision + required:true returns isolation_settings_revision_changed", async () => {
    const first = await database.db.transaction((tx) =>
      writePlatformIsolation(tx as unknown as ExecutionDbTransaction, actorId, {
        expectedRevision: 0,
        value: { workspace: "worktree" },
      }),
    );

    expect(first.revision).toBe(1);

    await expect(
      database.db.transaction((tx) =>
        writePlatformIsolation(
          tx as unknown as ExecutionDbTransaction,
          actorId,
          {
            expectedRevision: 0,
            value: { required: true, workspace: "worktree" },
          },
        ),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "isolation_settings_revision_changed" },
    });

    await expect(
      database.db.transaction((tx) =>
        writePlatformIsolation(
          tx as unknown as ExecutionDbTransaction,
          actorId,
          {
            expectedRevision: 1,
            value: { required: true, workspace: "worktree" },
          },
        ),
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
