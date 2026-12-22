// ADR-166 (T6.2) — the execution-host contract end-to-end through the real UI +
// HTTP stack against the e2e test supervisor (global-setup):
//   U1 launching the task from the board PLACES the run: one registered local
//      host, `runs.execution_assignment_id` set, epoch 1 `launch`, and the
//      adopt → create → prompt commands on the ledger;
//   U2 the keep-alive sweeper checkpoints the permission-parked run (epoch 1
//      released `checkpointed`), the operator's answer resumes it under epoch
//      2 `resume` on the SAME adopted handle (no second adopt), and the run
//      finishes with every generation released.
//
// The test supervisor answers the fixture project's first prompt with a
// permission request, exits with reason "checkpoint" when the sweeper
// checkpoints it, and re-issues the request on the resumed session.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { test, expect } from "@playwright/test";

import { retireFixtureRuns, singleValue, withE2EDb } from "./_seed/db";
import { withSystemSweep } from "./_seed/system-sweep";
import { loadExecutionProject } from "./_seed/fixtures";
import {
  readTaskLaunchReceipt,
  waitForTaskLaunchRun,
} from "./_seed/task-launch";
import { STUB_HOST_KEY } from "./_seed/stub-supervisor";
import { pressBoardActionDuringCheckout } from "./helpers/board-checkout";

const CRON_HEADER = "X-Maister-Cron-Token";
const CRON_TOKEN = process.env.MAISTER_CRON_TOKEN ?? "e2e-cron-token-change-me";

type AssignmentRow = [epoch: number, state: string, reason: string];

type CanonicalEventRow = {
  eventType: string;
  runSequence: string;
  payload: Record<string, unknown>;
};

type RuntimeObjectRow = {
  id: string;
  logicalName: string;
  mimeType: string;
  state: string;
  sha256: string;
};

async function runStatus(runId: string): Promise<string | null> {
  return singleValue<string>(`SELECT status AS value FROM runs WHERE id = $1`, [
    runId,
  ]);
}

async function assignments(runId: string): Promise<AssignmentRow[]> {
  const rows = await singleValue<AssignmentRow[]>(
    `SELECT COALESCE(json_agg(json_build_array(epoch, state, placement_reason)
                              ORDER BY epoch), '[]'::json) AS value
       FROM execution_assignments WHERE run_id = $1`,
    [runId],
  );

  return rows ?? [];
}

async function commandRows(runId: string): Promise<
  Array<{
    kind: string;
    epoch: number;
    state: string;
    payload: Record<string, unknown>;
  }>
> {
  const rows = await singleValue<
    Array<{
      kind: string;
      epoch: number;
      state: string;
      payload: Record<string, unknown>;
    }>
  >(
    `SELECT COALESCE(json_agg(json_build_object(
              'kind', kind, 'epoch', assignment_epoch, 'state', state, 'payload', payload)
              ORDER BY created_at), '[]'::json) AS value
       FROM execution_commands WHERE run_id = $1`,
    [runId],
  );

  return rows ?? [];
}

async function canonicalEvents(runId: string): Promise<CanonicalEventRow[]> {
  const rows = await singleValue<CanonicalEventRow[]>(
    `SELECT COALESCE(json_agg(json_build_object(
              'eventType', event_type,
              'runSequence', run_sequence::text,
              'payload', payload)
              ORDER BY run_sequence), '[]'::json) AS value
       FROM execution_events
      WHERE run_id = $1 AND ingest_disposition = 'accepted'`,
    [runId],
  );

  return rows ?? [];
}

test("execution-host contract: board launch places the run; checkpoint + resume mint the next epoch on the same handle", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const fx = loadExecutionProject();

  // ---- U1: launch from the board. -------------------------------------
  const launchControl = page
    .getByRole("region", { name: "Task board", exact: true })
    .getByText("Execution host contract")
    .locator("xpath=ancestor::article")
    .getByRole("button", { name: "Launch", exact: true });

  await pressBoardActionDuringCheckout(launchControl, fx.projectSlug);

  const dialog = page.getByTestId("task-launch-dialog");

  await expect(dialog).toBeVisible();

  const launchResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-launch-intents" &&
      response.request().method() === "POST",
  );

  const createRun = dialog.getByRole("button", {
    name: "Launch",
    exact: true,
  });

  await expect(createRun).toBeEnabled();
  await createRun.click();

  const response = await launchResponse;

  expect(response.status()).toBe(202);
  const receipt = await readTaskLaunchReceipt(response);
  const runId = await waitForTaskLaunchRun(receipt);

  expect(runId).toBeTruthy();

  // The first prompt parks on the test supervisor's permission request.
  await expect
    .poll(() => runStatus(runId), { timeout: 60_000 })
    .toBe("NeedsInput");

  // Stage B: prompt admission is asynchronous. The command remains accepted
  // while HITL is pending, and the manager has already persisted the ordered
  // host stream as its canonical event source.
  await expect
    .poll(
      () =>
        canonicalEvents(runId).then((events) =>
          events.map((event) => event.eventType),
        ),
      { timeout: 30_000 },
    )
    .toEqual(
      expect.arrayContaining([
        "session.created",
        "session.command",
        "session.permission_request",
      ]),
    );
  const persistedEvents = await canonicalEvents(runId);
  const acceptedPrompt = persistedEvents.find(
    (event) =>
      event.eventType === "session.command" &&
      event.payload.kind === "session.prompt" &&
      event.payload.phase === "accepted",
  );

  expect(acceptedPrompt).toBeTruthy();
  expect(persistedEvents.map((event) => BigInt(event.runSequence))).toEqual(
    persistedEvents.map((_, index) => BigInt(index)),
  );
  expect(
    (await commandRows(runId)).find((row) => row.kind === "session.prompt")
      ?.state,
  ).toBe("accepted");

  // Browser replay exposes only the canonical, manager-owned event spine. It
  // deliberately omits host payloads and every filesystem locator.
  const browserEvent = await page.evaluate(
    ({ canonicalRunId }) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const source = new EventSource(
          `/api/runs/${canonicalRunId}/stream?lastEventId=0`,
        );
        const timer = window.setTimeout(() => {
          source.close();
          reject(new Error("canonical run stream did not replay an event"));
        }, 10_000);

        source.onmessage = (event) => {
          window.clearTimeout(timer);
          source.close();
          resolve(JSON.parse(event.data) as Record<string, unknown>);
        };
        source.onerror = () => {
          window.clearTimeout(timer);
          source.close();
          reject(new Error("canonical run stream failed"));
        };
      }),
    { canonicalRunId: runId },
  );

  expect(browserEvent.type).toBeTruthy();
  expect(browserEvent.runSequence).toBeTruthy();
  expect(browserEvent).not.toHaveProperty("payload");
  expect(JSON.stringify(browserEvent)).not.toMatch(
    /[\\/]runtime[\\/]|run\.events\.jsonl/,
  );

  // The manager catalog owns metadata; bytes remain behind an opaque,
  // authenticated run/object route and carry an end-to-end digest.
  const profileObject = await singleValue<RuntimeObjectRow>(
    `SELECT json_build_object(
              'id', id,
              'logicalName', logical_name,
              'mimeType', mime_type,
              'state', state,
              'sha256', sha256) AS value
       FROM execution_runtime_objects
      WHERE run_id = $1 AND kind = 'capability_profile'
      ORDER BY created_at DESC LIMIT 1`,
    [runId],
  );

  expect(profileObject).toMatchObject({
    state: "available",
    mimeType: "application/json",
  });
  expect(profileObject?.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(profileObject?.sha256).toMatch(/^[a-f0-9]{64}$/);
  const profileContent = await request.get(
    `/api/runs/${runId}/runtime-objects/${profileObject?.id}/content`,
  );

  expect(profileContent.status()).toBe(200);
  expect(profileContent.headers()["content-digest"]).toMatch(/^sha-256=:/);
  expect(profileContent.headers()).not.toHaveProperty("x-runtime-path");
  const hitlRequestId = await singleValue<string>(
    `SELECT id AS value FROM hitl_requests
      WHERE run_id = $1 AND kind = 'permission' AND responded_at IS NULL`,
    [runId],
  );

  expect(hitlRequestId).toBeTruthy();

  // Placed on the ONE registered local host, under epoch 1 `launch`.
  const hosts = await singleValue<{ n: number; host_key: string }>(
    `SELECT json_build_object('n', count(*)::int, 'host_key', min(host_key)) AS value
       FROM execution_hosts WHERE kind = 'local_direct' AND retired_at IS NULL`,
    [],
  );

  expect(hosts).toEqual({ n: 1, host_key: STUB_HOST_KEY });
  expect(await assignments(runId)).toEqual([[1, "active", "launch"]]);
  const assignmentId = await singleValue<string>(
    `SELECT execution_assignment_id AS value FROM runs WHERE id = $1`,
    [runId],
  );

  expect(assignmentId).toBeTruthy();
  const workspaceHandle = await singleValue<string>(
    `SELECT execution_workspace_id AS value FROM execution_assignments
      WHERE id = $1`,
    [assignmentId],
  );

  expect(workspaceHandle).toMatch(/^ws_[0-9a-f]{32}$/);

  const launched = await commandRows(runId);

  expect(launched.map((c) => c.kind)).toEqual(
    expect.arrayContaining([
      "workspace.adopt",
      "session.create",
      "session.prompt",
    ]),
  );
  expect(launched.every((c) => c.epoch === 1)).toBe(true);

  await withSystemSweep(async () => {
    // ---- U2: keep-alive expiry → sweeper checkpoint → idle. --------------
    await withE2EDb((pool) =>
      pool.query(
        `UPDATE runs SET keepalive_until = now() - interval '1 second' WHERE id = $1`,
        [runId],
      ),
    );
    // The system sweep (which hosts the keep-alive sweeper) is a scheduler job
    // on a 60 s cadence; make it due and tick it through the real cron route.
    await withE2EDb((pool) =>
      pool.query(
        `UPDATE scheduler_jobs SET next_run_at = now(), lease_expires_at = NULL
        WHERE job_kind = 'system_sweep'`,
      ),
    );
    const tick = await request.post("/api/cron/tick?jobKind=system_sweep", {
      headers: { [CRON_HEADER]: CRON_TOKEN },
    });

    expect([200, 207]).toContain(tick.status());
  });

  await expect
    .poll(() => runStatus(runId), { timeout: 60_000 })
    .toBe("NeedsInputIdle");
  expect(await assignments(runId)).toEqual([[1, "released", "launch"]]);
  expect(
    (await commandRows(runId)).filter((c) => c.kind === "session.checkpoint"),
  ).toHaveLength(1);

  // The operator's answer on the idle run resumes it: epoch 2 `resume`, the
  // adopted handle copied forward (no second adopt), a create that resumes the
  // prior ACP session.
  const respond = await request.post(
    `/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
    { data: { optionId: "allow" } },
  );

  expect(respond.status()).toBe(202);

  await expect
    .poll(() => assignments(runId).then((rows) => rows.map((r) => r[0])), {
      timeout: 60_000,
    })
    .toEqual([1, 2]);
  const resumed = await assignments(runId);

  expect(resumed[1].slice(0, 1)).toEqual([2]);
  expect(resumed[1][2]).toBe("resume");
  expect(
    await singleValue<string>(
      `SELECT execution_workspace_id AS value FROM execution_assignments
        WHERE run_id = $1 AND epoch = 2`,
      [runId],
    ),
  ).toBe(workspaceHandle);

  // Poll for the epoch-2 create rather than reading the ledger once. The
  // assignment's epoch is minted inside the placement CAS, and the command row
  // is only persisted `queued` on the way to the wire call — so the epoch-2
  // assignment the poll above waits for is visible strictly BEFORE its create
  // command is, and a single read lands in that window.
  await expect
    .poll(
      () =>
        commandRows(runId).then((rows) =>
          rows
            .filter((row) => row.kind === "session.create")
            .map((row) => row.epoch),
        ),
      { timeout: 60_000 },
    )
    .toEqual([1, 2]);

  const commands = await commandRows(runId);
  const creates = commands.filter((c) => c.kind === "session.create");

  expect(commands.filter((c) => c.kind === "workspace.adopt")).toHaveLength(1);
  expect(creates[1].payload.resumeSessionId).toBeTruthy();

  // The resumed driver auto-delivers the stored answer and the graph finishes;
  // every generation is released at the end.
  await expect
    .poll(() => runStatus(runId), { timeout: 90_000 })
    .toMatch(/^(Review|Done)$/);
  await expect
    .poll(
      () =>
        commandRows(runId).then(
          (rows) => rows.find((row) => row.kind === "session.prompt")?.state,
        ),
      { timeout: 30_000 },
    )
    .toBe("succeeded");
  await expect
    .poll(
      () =>
        canonicalEvents(runId).then((events) =>
          events.some(
            (event) =>
              event.eventType === "session.command" &&
              event.payload.kind === "session.prompt" &&
              event.payload.phase === "completed",
          ),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect
    .poll(() => assignments(runId).then((rows) => rows.map((r) => r[1])), {
      timeout: 30_000,
    })
    .toEqual(["released", "released"]);
});

test("E2E-ISO-11 Run inspector reloads and refreshes retained isolation evidence", async ({
  page,
  browser,
  baseURL,
}) => {
  const fixture = loadFixtures();
  const runId = randomUUID();
  const memberGrantId = randomUUID();
  const member = fixture.users.memberCandidate;
  const observerId = randomUUID();
  const observerEmail = `${observerId}@example.test`;
  const secretSession = "/private/test-isolation-host-session";
  const runPath = `/runs/${runId}?inspector=open`;
  const evidencePath = `/api/runs/${runId}/isolation`;

  try {
    await withE2EDb(async (pool) => {
      const created = await pool.query(
        `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id,
                           flow_version, started_at, ended_at)
         SELECT $1, task_id, project_id, flow_id, 'Done', current_step_id,
                flow_version, now(), now() FROM runs WHERE id = $2`,
        [runId, fixture.runId],
      );

      expect(created.rowCount).toBe(1);
      await pool.query(
        `INSERT INTO run_sessions (id, run_id, session_name, host_session_id)
         VALUES ($1, $2, 'default', $3)`,
        [randomUUID(), runId, secretSession],
      );
    });

    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
    const initial = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === evidencePath && response.ok(),
    );

    await page.goto(runPath);
    const evidence = page.getByRole("region", { name: "Execution isolation" });

    await expect(
      evidence.getByText("Legacy execution · Unverified"),
    ).toHaveCount(1);
    const response = await initial;

    expect(await response.text()).not.toContain(secretSession);
    await expect(evidence.getByText("Applied and verified")).toHaveCount(0);
    const inspectorToggle = page.getByTestId("run-header-inspector-toggle");
    await inspectorToggle.focus();
    await expect(inspectorToggle).toBeFocused();

    const retainSession = (name: string) =>
      withE2EDb(async (pool) => {
        await pool.query(
          `INSERT INTO run_sessions (id, run_id, session_name) VALUES ($1, $2, $3)`,
          [randomUUID(), runId, name],
        );
        await pool.query(
          `SELECT pg_notify('maister_run_inspector',
             jsonb_build_object('kind', 'isolation', 'runId', $1::text, 'sharedRoot', NULL)::text)`,
          [runId],
        );
      });
    await retainSession("second-retained-session");
    await expect(
      evidence.getByText("Legacy execution · Unverified"),
    ).toHaveCount(2);
    await expect(evidence).not.toContainText("second-retained-session");
    await expect(inspectorToggle).toBeFocused();

    const isIsolationStream = (url: string) => {
      const stream = new URL(url);

      return (
        stream.pathname === `/api/runs/${runId}/peek/stream` &&
        stream.searchParams.get("isolation") === "1"
      );
    };
    const network = await page.context().newCDPSession(page);
    const disconnected = page.waitForEvent("requestfailed", (request) =>
      isIsolationStream(request.url()),
    );
    const reconnected = page.waitForResponse(
      (response) => isIsolationStream(response.url()) && response.ok(),
    );
    await page.context().setOffline(true);
    try {
      // Offline mode blocks new requests but leaves established SSE sockets open.
      await network.send("Page.stopLoading");
      await disconnected;
      await retainSession("retained-during-disconnect");
      expect(
        await evidence.getByText("Legacy execution · Unverified").count(),
      ).toBeLessThan(3);
    } finally {
      await network.detach();
      await page.context().setOffline(false);
    }
    expect((await reconnected).headers()["content-type"]).toContain(
      "text/event-stream",
    );
    await expect(
      evidence.getByText("Legacy execution · Unverified"),
    ).toHaveCount(3);
    await expect(evidence).not.toContainText("retained-during-disconnect");

    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: baseURL! }]);
    await page.reload();
    await expect(
      page
        .getByRole("region", { name: "Изоляция выполнения" })
        .getByText("Выполнение в прежнем режиме · Не подтверждена"),
    ).toHaveCount(3);

    await withE2EDb(async (pool) => {
      await pool.query(
        `INSERT INTO run_sessions (id, run_id, session_name)
         SELECT $1 || n::text, $2, 'private-overflow-slot-' || n::text
         FROM generate_series(1, 70) n`,
        [randomUUID(), runId],
      );
      const user = await pool.query(
        `INSERT INTO users (id, email, name, password_hash, role, account_status, must_change_password)
         SELECT $1, $2, 'Isolation evidence viewer', password_hash, 'member', 'active', false
         FROM users WHERE id = $3`,
        [observerId, observerEmail, member.id],
      );
      expect(user.rowCount).toBe(1);
      const grant = await pool.query(
        `INSERT INTO project_members (id, project_id, user_id, role)
         SELECT $1, project_id, $2, 'member' FROM runs WHERE id = $3`,
        [memberGrantId, observerId, runId],
      );
      expect(grant.rowCount).toBe(1);
    });

    const bounded = await page.request.get(evidencePath);
    expect(bounded.ok(), await bounded.text()).toBe(true);
    const boundedBody = await bounded.text();
    const { isolation: projection } = JSON.parse(boundedBody);
    expect(projection.slots).toHaveLength(64);
    expect(
      new Set(
        projection.slots.map(({ slotKey }: { slotKey: string }) => slotKey),
      ).size,
    ).toBe(64);
    expect(Buffer.byteLength(boundedBody)).toBeLessThan(24_000);
    expect(boundedBody).not.toContain("private-overflow-slot");
    expect(boundedBody).not.toContain(secretSession);

    const observer = await browser.newContext({
      storageState: { cookies: [], origins: [] },
    });
    try {
      const viewer = await observer.newPage();
      await viewer.goto("/login");
      await viewer.locator('input[name="email"]').fill(observerEmail);
      await viewer.locator('input[name="password"]').fill(member.password);
      await viewer.locator('form button[type="submit"]').click();
      await viewer.waitForURL((url) => !url.pathname.startsWith("/login"));
      const authorized = await observer.request.get(evidencePath);

      expect(authorized.status(), await authorized.text()).toBe(200);
      expect(await authorized.json()).toEqual({ isolation: projection });
      await viewer.goto(runPath);
      const observerEvidence = viewer.getByRole("region", {
        name: "Execution isolation",
      });
      await expect(observerEvidence).toBeVisible();
      await withE2EDb((pool) =>
        pool.query("DELETE FROM project_members WHERE id = $1", [
          memberGrantId,
        ]),
      );

      const revoked = await observer.request.get(evidencePath);
      expect(revoked.status()).toBe(404);
      expect(await revoked.text()).not.toContain("slots");
      await viewer.reload();
      await expect(observerEvidence).toHaveCount(0);
    } finally {
      await observer.close();
    }

    const anonymous = await browser.newContext({
      storageState: { cookies: [], origins: [] },
    });

    try {
      const rejected = await anonymous.request.get(evidencePath);

      expect(rejected.status()).toBe(401);
      expect(await rejected.text()).not.toContain("slots");
    } finally {
      await anonymous.close();
    }
  } finally {
    await page.close();
    await withE2EDb((pool) =>
      pool.query("DELETE FROM users WHERE id = $1", [observerId]),
    );
    await retireFixtureRuns([runId], (description) =>
      test.info().annotations.push({
        type: "retry",
        description,
      }),
    );
  }
});

if (process.env.MAISTER_E2E_PROTECTED_HISTORY === "1") {
  test("E2E-ISO-11 protected history isolated invocation", async ({
    page,
    baseURL,
  }, testInfo) => {
    expect(process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID).toBeTruthy();
    const grep = testInfo.config.argv.indexOf("-g");
    expect(grep).toBeGreaterThan(-1);
    expect(testInfo.config.argv[grep + 1]).toBe(
      "E2E-ISO-11 protected history isolated invocation",
    );
    const fixture = loadFixtures();
    const projectId = await singleValue<string>(
      "SELECT project_id AS value FROM runs WHERE id = $1",
      [fixture.runId],
    );
    expect(projectId).toBeTruthy();
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "e2e/_seed/protected-run-inspector.ts",
      projectId!,
      fixture.users.admin.id,
    ]);
    const prefix = "protected-inspector-cases=";
    const result = stdout.split("\n").find((line) => line.startsWith(prefix));
    if (!result) throw new Error("Protected inspector fixture returned no cases");
    const cases = JSON.parse(result.slice(prefix.length)) as readonly {
      status: "requested" | "verified" | "unavailable";
      runId: string;
    }[];
    expect(cases).toHaveLength(3);
    const expected = {
      requested: [
        "Requested",
        "Запрошена",
        "Scope retirement pending",
        "Ожидается завершение изолированной среды",
      ],
      verified: [
        "Applied and verified",
        "Применена и подтверждена",
        "Scope held pending proof",
        "Среда удерживается до получения подтверждения",
      ],
      unavailable: [
        "Protection unavailable",
        "Защита недоступна",
        "Scope retirement verified",
        "Завершение изолированной среды подтверждено",
      ],
    } as const;

    for (const { status, runId } of cases) {
      const [appliedEn, appliedRu, retirementEn, retirementRu] =
        expected[status];
      const url = `/runs/${runId}?inspector=open`;
      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
      await page.goto(url);
      const english = page.getByRole("region", { name: "Execution isolation" });
      await expect(
        english.getByText(`Protected execution · ${appliedEn}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        english.getByText(retirementEn, { exact: true }),
      ).toBeVisible();

      const response = await page.request.get(`/api/runs/${runId}/isolation`);
      expect(response.status(), await response.text()).toBe(200);
      const { isolation } = await response.json();
      expect(isolation.slots).toHaveLength(1);
      expect(isolation.slots[0]).toMatchObject({ class: "isolated", status });
      expect(await response.text()).not.toContain(
        "fixture-private-acp-session",
      );

      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: baseURL! }]);
      await page.reload();
      const russian = page.getByRole("region", { name: "Изоляция выполнения" });
      await expect(
        russian.getByText(`Защищённое выполнение · ${appliedRu}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        russian.getByText(retirementRu, { exact: true }),
      ).toBeVisible();
      expect(
        await (await page.request.get(`/api/runs/${runId}/isolation`)).json(),
      ).toEqual({ isolation });
    }
  });
}
