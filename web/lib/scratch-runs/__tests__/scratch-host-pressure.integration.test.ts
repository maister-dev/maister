// ADR-183 T4.5 — RED D3-scratch: a scratch dialog whose turn the execution
// host parks under outbox pressure is left retryable (`WaitingForUser`) with
// the cause recorded, so the conversation can say the HOST paused it rather
// than show a bare failure. Against a real supervisor (the resumable mock
// adapter floods and holds its first turn) behind the fault proxy, which
// holds every runtime-event frame — the manager is behind.
//
// The send-time `session/resume` of the checkpointed session is A4's residual
// (owner decision Q2); this suite pins only the classification.
import type { RealSupervisor } from "@/test-support/real-supervisor";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";
import type { SupervisorFaultProxy } from "@/test-support/supervisor-fault-proxy";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import {
  bindScratchSupervisor,
  scratchRepository,
  launchOwnedScratch,
  seedScratchOperator,
} from "@/test-support/scratch-operator";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { startRealSupervisor } from "@/test-support/real-supervisor";

const resources = new AsyncDisposableStack();
const USER_ID = "scratch-host-pressure-user";

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: USER_ID } }),
}));

type Service = typeof import("@/lib/scratch-runs/service");

let service: Service;
let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let supervisor: RealSupervisor;
let proxy: SupervisorFaultProxy;
let projectId: string;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "adr183_scratch_host_pressure",
  });
  resources.defer(() => testDatabase.stop());
  db = testDatabase.db;
  const journalDir = await ownedTempDirectory(
    resources,
    "adr183-scratch-journal-",
  );

  supervisor = await startRealSupervisor({
    fixture: "mock-acp-adapter-resumable.mjs",
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "info",
      MAISTER_TEST_PRODUCER_PAUSE_MAX_MS: "2000",
      MAISTER_KILL_GRACE_MS: "3000",
      MAISTER_EVENT_OUTBOX_LOW_ROWS: "4",
      MAISTER_EVENT_OUTBOX_SOFT_ROWS: "24",
      MAISTER_EVENT_OUTBOX_HARD_ROWS: "4000",
      MOCK_ACP_STATE_DIR: journalDir,
      MOCK_ACP_FLOOD_FRAMES: "30",
      MOCK_ACP_FLOOD_BYTES: "1024",
      MOCK_ACP_HOLD_AFTER_FLOOD: "1",
    },
  });
  resources.defer(() => supervisor.kill());
  proxy = await bindScratchSupervisor(resources, testDatabase, supervisor);
  service = await import("@/lib/scratch-runs/service");
  const repo = await scratchRepository(supervisor);

  projectId = await seedScratchOperator(db, {
    userId: USER_ID,
    repoPath: repo,
    slugPrefix: "scratch",
    name: "Scratch host pressure",
    taskKey: "SHP",
  });
}, 240_000);

afterAll(() => resources.disposeAsync());

async function hostPressured(): Promise<boolean> {
  const health = (await (
    await fetch(`${supervisor.url}/health?includeStream=true`)
  ).json()) as { stream?: { pressured: boolean } };

  return health.stream?.pressured === true;
}

describe("ADR-183 D3-scratch — a host-parked dialog is classified", () => {
  it("leaves the dialog WaitingForUser with cause host_pressure, and the notice key resolves in both locales", async () => {
    const body: ScratchLaunchInput = {
      projectId,
      baseBranch: "main",
      prompt: "Remember ALBATROSS-42",
      reasoningEffort: "high",
      attachments: [],
    };
    const held = proxy.arm(
      {
        caseId: "adr183-scratch-behind",
        method: "GET",
        path: /^\/runtime-events$/,
      },
      "hold-events",
    );
    let launch: Awaited<ReturnType<typeof launchOwnedScratch>>;

    try {
      launch = await launchOwnedScratch(
        service.launchScratchRun,
        body,
        USER_ID,
        30_000,
      );
      await expect
        .poll(hostPressured, { timeout: 30_000, interval: 100 })
        .toBe(true);
      await expect
        .poll(
          async () =>
            (await supervisor.logTail(4_000_000)).includes(
              "checkpoint complete",
            ),
          { timeout: 30_000, interval: 100 },
        )
        .toBe(true);
    } finally {
      if (held.observations.length) held.release();
    }
    expect(held.observations.length).toBeGreaterThan(0);
    await expect(launch.done).rejects.toMatchObject({
      code: "ACP_PROTOCOL",
      details: { reason: "session_checkpointed", cause: "outbox_pressure" },
    });
    const run = { id: launch.runId };
    const readDialog = async () =>
      (
        await db
          .select()
          .from(schema.scratchRuns)
          .where(eq(schema.scratchRuns.runId, run.id))
      )[0];

    await expect
      .poll(async () => (await readDialog())?.dialogStatus, {
        timeout: 60_000,
        interval: 100,
      })
      .toBe("WaitingForUser");
    const dialog = await readDialog();

    expect(dialog.errorMetadata).toEqual({ cause: "host_pressure" });
    expect(dialog.errorCode).not.toBeNull();
    expect(en.scratch.hostPaused).toBeTruthy();
    expect(ru.scratch.hostPaused).toBeTruthy();
  }, 180_000);
});
