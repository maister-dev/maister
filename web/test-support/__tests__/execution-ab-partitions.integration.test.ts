import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { readLaunchResult } from "@/e2e/_seed/launch-stream";
import { readAdapterInvocations } from "@/test-support/adapter-invocations";
import { poll } from "@/test-support/durable-workers-ledger";
import { type DatabaseFaultBarrier } from "@/test-support/fault-barriers";
import {
  retryIdempotentPostgresOperation,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { type RealSupervisor } from "@/test-support/real-supervisor";
import { buildProductionWeb, type RealWeb } from "@/test-support/real-web";
import {
  type FaultBarrier,
  type SupervisorFaultProxy,
} from "@/test-support/supervisor-fault-proxy";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  startProductionFaultSuite,
  type ProductionFaultSuite,
  type ProductionFaultFixture,
} from "@/test-support/production-fault-fixture";

let fixture: ProductionFaultFixture | undefined;
let suite: ProductionFaultSuite;

type CommandRow = {
  id: string;
  run_id: string;
  state: string;
  transport_state: string;
  application_state: string;
  completion_applied_at: Date | null;
  request_sha256: string;
  terminal_evidence_sha256: string | null;
  attempts: number;
};

let database: StartedPostgresTestDb | undefined;
let supervisor: RealSupervisor | undefined;
let web: RealWeb | undefined;
let proxy: SupervisorFaultProxy | undefined;
let dbBarrier: DatabaseFaultBarrier | undefined;
let projectId = "";
let cookie = "";
let adapterLog = "";

function hostHighWater(): bigint {
  const state = new DatabaseSync(
    path.join(supervisor!.stateDir, "state.sqlite"),
    { readOnly: true },
  );

  try {
    const row = state
      .prepare(
        "SELECT next_sequence FROM runtime_event_streams ORDER BY created_at DESC LIMIT 1",
      )
      .get();

    if (!row || typeof row.next_sequence !== "string")
      throw new Error("host stream high-water is unavailable");

    return BigInt(row.next_sequence) - 1n;
  } finally {
    state.close();
  }
}

async function api(route: string, init: RequestInit = {}): Promise<Response> {
  if (!web) throw new Error("production web has not started");
  const headers = new Headers(init.headers);

  if (!headers.has("origin")) headers.set("origin", new URL(web.url).origin);
  headers.set("cookie", cookie);

  return fetch(`${web.url}${route}`, { ...init, headers });
}

async function launch(upload?: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();

  form.append(
    "payload",
    JSON.stringify({
      projectId,
      baseBranch: "main",
      name: `partition-${randomUUID()}`,
      prompt: 'fixture-output:{"bytes":0,"text":"partition result"}',
      reasoningEffort: "high",
      attachments: [],
    }),
  );
  if (upload)
    form.append("files", new Blob(["sealed partition bytes\n"]), upload);
  const response = await api("/api/scratch-runs", {
    method: "POST",
    body: form,
    signal,
  });

  if (response.status !== 200)
    throw new Error(`launch ${response.status}: ${await response.text()}`);

  return (await readLaunchResult(response)).runId;
}

async function whileLaunching<T>(
  witness: Promise<T>,
  launched: Promise<string>,
): Promise<T> {
  // Successful launch is not a fault witness; a failed launch must not hide
  // behind an unrelated proxy or catalogue timeout.
  return Promise.race([
    witness,
    launched.then(() => new Promise<never>(() => {})),
  ]);
}

async function command(id: string): Promise<CommandRow> {
  const result = await retryIdempotentPostgresOperation(
    () => database!.pool.query<CommandRow>(
      "SELECT * FROM execution_commands WHERE id = $1",
      [id],
    ),
    { operation: "observe partition command", commandId: id },
  );

  if (!result.rows[0]) throw new Error(`missing command ${id}`);

  return result.rows[0];
}

async function applied(id: string): Promise<CommandRow> {
  return poll(
    async () => {
      const row = await command(id);

      return row.completion_applied_at ? row : null;
    },
    180_000,
    "one production owner application",
    100,
  );
}

async function assertOneApplication(id: string): Promise<void> {
  const row = await applied(id);

  expect(row.state).toBe("succeeded");
  expect(row.terminal_evidence_sha256).toMatch(/^[a-f0-9]{64}$/);
  const audit = await retryIdempotentPostgresOperation(
    () =>
      database!.pool.query<{
        owner: string;
        old_applied: Date | null;
      }>(
        "SELECT owner, old_applied FROM s52_application_audit WHERE command_id = $1",
        [id],
      ),
    { operation: "observe partition application audit", commandId: id },
  );

  expect(audit.rows).toHaveLength(1);
  expect(audit.rows[0]?.owner).toBeTruthy();
  expect(audit.rows[0]?.old_applied).toBeNull();
  const duplicate = await retryIdempotentPostgresOperation(
    () =>
      database!.pool.query<{ count: string }>(
        "SELECT count(*) FROM execution_commands WHERE run_id = $1 AND kind = 'session.prompt'",
        [row.run_id],
      ),
    { operation: "observe partition duplicate prompts", commandId: id },
  );

  expect(duplicate.rows[0]?.count).toBe("1");
  const invocations = await readAdapterInvocations(adapterLog);

  expect(
    invocations.filter((row) => row.method === "session/new"),
  ).toHaveLength(1);
  expect(
    invocations.filter((row) => row.method === "session/prompt"),
  ).toHaveLength(1);
  const detailResponse = await api(`/api/scratch-runs/${row.run_id}`);

  expect(detailResponse.status).toBe(200);
  expect(await detailResponse.json()).toMatchObject({
    scratch: { dialogStatus: "WaitingForUser" },
  });
  const messages = await poll(
    async () => {
      const result = await database!.pool.query<{ content: string }>(
        "SELECT content FROM run_messages WHERE run_id = $1 AND role = 'assistant'",
        [row.run_id],
      );

      return result.rows.length ? result.rows : null;
    },
    30_000,
    "canonical transcript result",
  );

  expect(messages).toEqual([{ content: "partition result" }]);
}

// Record committed token changes in the disposable P1 database. An aborted
// application rolls back its audit row along with the domain effect.
async function trackPromptClaims(): Promise<void> {
  await database!.pool.query(`
    CREATE TABLE s52_p1_claims (
      seq bigint GENERATED ALWAYS AS IDENTITY, command_id text,
      previous text, owner text, state text, reason text,
      expired boolean, retry_due boolean
    );
    CREATE FUNCTION s52_p1_claim_change() RETURNS trigger LANGUAGE plpgsql AS $audit$
    BEGIN
      INSERT INTO s52_p1_claims(command_id, previous, owner, state, reason, expired, retry_due)
      VALUES (NEW.id, OLD.application_claim_owner, NEW.application_claim_owner,
        NEW.application_state, NEW.application_error->>'reason',
        OLD.application_claim_expires_at <= clock_timestamp(),
        OLD.application_next_retry_at <= clock_timestamp());
      RETURN NEW;
    END $audit$;
    CREATE TRIGGER s52_p1_claim_change AFTER UPDATE ON execution_commands
      FOR EACH ROW WHEN (OLD.kind = 'session.prompt' AND
        OLD.application_claim_owner IS DISTINCT FROM NEW.application_claim_owner)
      EXECUTE FUNCTION s52_p1_claim_change()`);
}

async function assertApplicationWriter(
  id: string,
  blockedOwner: string,
): Promise<void> {
  const { rows } = await database!.pool.query<{
    previous: string | null;
    owner: string | null;
    state: string;
    reason: string | null;
    expired: boolean | null;
    retry_due: boolean | null;
  }>("SELECT * FROM s52_p1_claims WHERE command_id = $1 ORDER BY seq", [id]);
  const start = rows.findIndex((row) => row.owner === blockedOwner);

  expect(start, JSON.stringify(rows)).toBeGreaterThanOrEqual(0);
  let owner: string | null = blockedOwner;

  // The claim token identifies one attempt. Require an unbroken chain from
  // the blocked writer to the sole commit, including proof of any handoff.
  for (const change of rows.slice(start + 1, -1)) {
    expect(change.previous).toBe(owner);
    if (change.owner === null) {
      expect(change).toMatchObject({
        state: "pending",
        reason: "prompt_owner_service_retry",
      });
    } else {
      expect(change.state).toBe("applying");
      expect(owner === null ? change.retry_due : change.expired).toBe(true);
    }
    owner = change.owner;
  }
  expect(owner).toBeTruthy();
  expect(rows.at(-1)).toMatchObject({
    previous: owner,
    owner: null,
    state: "applied",
  });
  const writer = await database!.pool.query<{ owner: string }>(
    "SELECT owner FROM s52_application_audit WHERE command_id = $1",
    [id],
  );

  expect(writer.rows).toEqual([{ owner }]);
}

beforeAll(async () => {
  const logs =
    process.env.MAISTER_TEST_EVIDENCE_DIR ??
    (await mkdtempReal("s52-partition-build-"));

  await buildProductionWeb(path.join(logs, "partition-next-build.log"));
  suite = await startProductionFaultSuite();
}, 600_000);

afterAll(async () => {
  await suite?.stop();
}, 90_000);

describe("S5.2 production-boot fault partitions", () => {
  beforeEach(async () => {
    fixture = await suite.startFixture();
    ({ database, supervisor, proxy, web, projectId, adapterLog, cookie } =
      fixture);
  }, 120_000);

  afterEach(async (context) => {
    let loggedFailure = false;

    try {
      if (context.task.result?.state === "fail") {
        loggedFailure = true;
        // eslint-disable-next-line no-console
        console.error(await fixture?.tails());
      }
    } finally {
      try {
        await fixture?.close();
      } catch (error) {
        if (!loggedFailure && fixture) {
          try {
            // eslint-disable-next-line no-console
            console.error(await fixture.tails());
          } catch {
            // Keep the original cleanup failure primary.
          }
        }
        throw error;
      } finally {
        fixture = undefined;
        dbBarrier = undefined;
      }
    }
  }, 90_000);

  it("B4: sealed host object remains pending until the scoped catalogue barrier releases", async () => {
    const upload = proxy!.arm(
      {
        caseId: "B4-HTTP-upload",
        method: "PUT",
        path: /^\/runtime-objects\/[^/]+\/content$/,
      },
      "hold-request",
    );
    const controller = new AbortController();
    const launched = launch("barrier-upload.txt", controller.signal);
    void launched.catch(() => undefined);

    try {
      const request = await whileLaunching(upload.awaitReached(), launched);
      const objectId = request.path.split("/")[2]!;
      // The host can ACK its upload while the seal event is still in flight.
      const seal = proxy!.arm(
        {
          caseId: "B4-HTTP-seal",
          method: "GET",
          path: /^\/runtime-events$/,
          eventType: "runtime_object.available",
          objectId,
        },
        "hold-events",
      );

      upload.release();
      await whileLaunching(seal.awaitReached(), launched);
      const delivered = await whileLaunching(
        poll(
          async () => {
            const result = await database!.pool.query<{ state: string }>(
              "SELECT state FROM execution_commands WHERE kind='runtime_object.upload' AND target_session_id=$1",
              [objectId],
            );

            return ["succeeded", "failed"].includes(result.rows[0]?.state ?? "")
              ? result.rows
              : null;
          },
          30_000,
          "HTTP upload completes while its seal event is held",
        ),
        launched,
      );

      expect(delivered).toEqual([{ state: "succeeded" }]);
      const ackMetadata = await database!.pool.query<{
        run_id: string;
        state: string;
        source_event_id: string | null;
        sha256: string;
        size_bytes: string;
      }>(
        "SELECT run_id, state, source_event_id, sha256, size_bytes FROM execution_runtime_objects WHERE id=$1",
        [objectId],
      );

      expect(ackMetadata.rows).toHaveLength(1);
      const object = ackMetadata.rows[0]!;

      expect(object).toMatchObject({
        state: "pending",
        source_event_id: null,
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        size_bytes: String(Buffer.byteLength("sealed partition bytes\n")),
      });
      const sealed = await fetch(`${supervisor!.url}/runtime-objects/${objectId}`);

      expect(sealed.status).toBe(200);
      expect(await sealed.json()).toMatchObject({
        state: "available",
        sha256: object.sha256,
        sizeBytes: Number(object.size_bytes),
      });

      // Move the same seal from the transport barrier to the catalogue writer.
      const catalogueBarrier = await fixture!.holdWrite({
        caseId: "B4",
        table: "execution_runtime_objects",
        matches: { id: objectId, state: "available" },
      });
      seal.release();
      const writer = await whileLaunching(catalogueBarrier.awaitReached(), launched);

      expect(writer).toBeGreaterThan(0);
      const readCatalogue = () => database!.pool.query<{
        state: string;
        source_event_id: string | null;
      }>(
        "SELECT state, source_event_id FROM execution_runtime_objects WHERE id=$1",
        [objectId],
      );

      expect((await readCatalogue()).rows).toEqual([
        { state: "pending", source_event_id: null },
      ]);
      await catalogueBarrier.release();
      await whileLaunching(
        poll(
          async () => {
            const { rows: [entry] } = await readCatalogue();

            return entry?.state === "available" && entry.source_event_id !== null
              ? true
              : null;
          },
          60_000,
          "released seal event publishes the catalogue",
        ),
        launched,
      );
      const response = await whileLaunching(
        api(`/api/runs/${object.run_id}/runtime-objects/${objectId}/content`),
        launched,
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("sealed partition bytes\n");

      // Finish the Scratch turn before teardown inspects the active adapter group.
      expect(await launched).toBe(object.run_id);
      await poll(async () => {
        const { rowCount } = await database!.pool.query(
          `SELECT id FROM execution_commands
           WHERE run_id=$1 AND kind='session.prompt'
             AND state='succeeded' AND completion_applied_at IS NOT NULL`,
          [object.run_id],
        );

        return rowCount === 1 ? true : null;
      }, 30_000, "the Scratch turn settles before the fixture stops");
    } finally {
      controller.abort();
      await launched.catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError"))
          throw error;
      });
    }
  }, 300_000);

  it("P1: ACK dropped after host commit → web SIGKILL + restart → exactly one result, no duplicate session.prompt", async () => {
    await trackPromptClaims();
    const admission = proxy!.arm(
      {
        caseId: "P1-command",
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
      },
      "hold-request",
    );
    const launched = launch();

    void launched.catch(() => undefined);
    const selected = await admission.awaitReached();

    dbBarrier = await fixture!.holdWrite({
      caseId: "B2-P1-owner",
      table: "execution_commands",
      matches: { id: selected.commandId!, application_state: "applied" },
    });
    const ack = proxy!.arm(
      {
        caseId: "P1-ACK",
        commandId: selected.commandId!,
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
      },
      "hold-response",
    );
    const events = proxy!.arm(
      {
        caseId: "P1-evidence",
        commandId: selected.commandId!,
        method: "GET",
        path: /^\/runtime-events$/,
        eventType: "session.command",
      },
      "hold-events",
    );

    admission.release();
    const reached = await ack.awaitReached();

    expect(reached.status).toBe(202);
    expect(reached.commandId).toBeTruthy();
    const receipt = await fetch(
      `${supervisor!.url}/commands/${reached.commandId}`,
    );

    expect(receipt.status).toBe(200);
    const before = await command(reached.commandId!);

    expect(await receipt.json()).toMatchObject({
      commandId: reached.commandId,
      requestSha256: before.request_sha256,
    });

    expect(before.completion_applied_at).toBeNull();
    await events.awaitReached();
    // More than one receipt reader can notice the lost ACK before Web exits.
    // Hold all matching probes so none can reconcile ahead of the restart.
    const receiptProbe = proxy!.arm(
      {
        caseId: "P1-ACK-loss-observed",
        method: "GET",
        path: /^\/commands\/[^/]+$/,
        commandId: reached.commandId!,
      },
      "hold-requests",
    );

    ack.cut();
    const ackClose = await poll(
      async () => ack.responseClosures[0] ?? null,
      15_000,
      "selected prompt ACK response closes",
    );

    expect(ackClose, "P1 dropped ACK sends no downstream response").toEqual({
      commandId: reached.commandId,
      headersSent: false,
      writableFinished: false,
    });
    await receiptProbe.awaitReached(15_000);
    await web!.kill("SIGKILL");
    receiptProbe.ownedProcessKilled();
    events.ownedProcessKilled();
    web = await fixture!.restartWeb();
    // A killed consumer retains its 30-second claim; allow lease expiry and
    // reconnect before requiring the actual blocked application writer.
    await dbBarrier.awaitReached(90_000);
    const claimed = await database!.pool.query<{
      terminal_event_id: string | null;
      application_claim_owner: string | null;
      completion_applied_at: Date | null;
    }>(
      "SELECT terminal_event_id, application_claim_owner, completion_applied_at FROM execution_commands WHERE id = $1",
      [reached.commandId],
    );

    expect(claimed.rows[0]?.terminal_event_id).toBeTruthy();
    expect(claimed.rows[0]?.application_claim_owner).toBeTruthy();
    expect(claimed.rows[0]?.completion_applied_at).toBeNull();
    await dbBarrier.release();
    await assertOneApplication(reached.commandId!);
    const after = await command(reached.commandId!);

    expect(after.request_sha256).toBe(before.request_sha256);
    await assertApplicationWriter(
      reached.commandId!,
      claimed.rows[0]!.application_claim_owner!,
    );
    const next = await api(`/api/scratch-runs/${after.run_id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: 'fixture-output:{"bytes":0,"text":"next reply"}',
        attachments: [],
      }),
    });

    expect(next.status).toBe(202);
    const history = await database!.pool.query<{
      role: string;
      content: string;
    }>(
      "SELECT role, content FROM run_messages WHERE run_id = $1 ORDER BY sequence",
      [after.run_id],
    );

    expect(history.rows).toEqual([
      {
        role: "user",
        content: 'fixture-output:{"bytes":0,"text":"partition result"}',
      },
      { role: "assistant", content: "partition result" },
      {
        role: "user",
        content: 'fixture-output:{"bytes":0,"text":"next reply"}',
      },
      { role: "assistant", content: "next reply" },
    ]);
    const effects = await readAdapterInvocations(adapterLog);

    expect(effects.filter((row) => row.method === "session/new")).toHaveLength(
      1,
    );
    expect(
      effects.filter((row) => row.method === "session/prompt"),
    ).toHaveLength(2);
    await launched.catch(() => undefined);
    proxy!.assertDrained();
  }, 360_000);

  it("P2: receipt partition exhausts real budgets as recoverable unknown; evidence release applies once", async () => {
    const admission = proxy!.arm(
      {
        caseId: "P2-command",
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
      },
      "hold-request",
    );
    const launched = launch();

    void launched.catch(() => undefined);
    const selected = await admission.awaitReached();
    const ack = proxy!.arm(
      {
        caseId: "P2-first-ACK",
        commandId: selected.commandId!,
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
      },
      "hold-response",
    );
    const events = proxy!.arm(
      {
        caseId: "P2-accepted-and-terminal",
        commandId: selected.commandId!,
        method: "GET",
        path: /^\/runtime-events$/,
        eventType: "session.command",
      },
      "hold-events",
    );

    admission.release();
    const reached = await ack.awaitReached();
    const id = reached.commandId!;
    const drops = proxy!.arm(
      {
        caseId: "P2-retry-ACKs",
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
        commandId: id,
      },
      "drop-responses",
    );
    const receipts = proxy!.arm(
      {
        caseId: "P2-receipts",
        method: "GET",
        path: /^\/commands\/[^/]+$/,
        commandId: id,
      },
      "block-receipts",
    );

    await events.awaitReached();
    ack.cut();
    await receipts.awaitReached();
    const before = await command(id);
    const unknown = await poll(
      async () => {
        const row = await command(id);

        expect(row.state).not.toBe("failed");
        expect(row.completion_applied_at).toBeNull();

        // A retry claim increments attempts before its probes finish and
        // retains the transport state from the preceding attempt.
        return row.state === "queued" &&
          row.transport_state === "reconciliation_required" &&
          row.attempts >= 3 &&
          receipts.observations.length >= 15 &&
          drops.observations.length >= 2
          ? row
          : null;
      },
      300_000,
      "three dispatches and their real five-probe budgets",
      100,
    );

    expect(unknown.request_sha256).toBe(before.request_sha256);
    // Only this receipt route is partitioned: host identity and an unrelated missing receipt still respond.
    expect((await fetch(`${proxy!.url}/health`)).status).toBe(200);
    expect((await fetch(`${proxy!.url}/commands/${randomUUID()}`)).status).toBe(
      404,
    );
    expect((await fetch(`${supervisor!.url}/commands/${id}`)).status).toBe(200);
    receipts.release();
    drops.release();
    events.release();
    await assertOneApplication(id);
    await launched.catch(() => undefined);
    proxy!.assertDrained();
  }, 420_000);

  async function assertReplayRecovery(cut: FaultBarrier): Promise<void> {
    const reached = await cut.awaitReached();

    expect(reached.sequence).toMatch(/^[1-9][0-9]*$/);
    const sequence = BigInt(reached.sequence!);
    const before = await poll(
      async () => {
        const result = await database!.pool.query<{
          last_contiguous_sequence: string;
          last_seen_at: Date;
        }>(
          "SELECT last_contiguous_sequence, last_seen_at FROM execution_event_streams WHERE state = 'active'",
        );

        return result.rows[0] &&
          BigInt(result.rows[0].last_contiguous_sequence) === sequence - 1n
          ? result.rows[0]
          : null;
      },
      30_000,
      "exclusive prefix before the incomplete frame",
      50,
    );
    const connections = proxy!.traffic.filter(
      (entry) => entry.path === "/runtime-events",
    ).length;
    const duplicate = proxy!.arm(
      {
        caseId: "P3-explicit-duplicate",
        method: "GET",
        path: /^\/runtime-events$/,
        sequence: reached.sequence!,
      },
      "duplicate-frame",
    );

    cut.cut();
    const reconnect = await poll(
      async () => {
        const streams = proxy!.traffic.filter(
          (entry) => entry.path === "/runtime-events",
        );

        return streams.length > connections ? streams[connections] : null;
      },
      90_000,
      "runtime-event consumer reconnects after the cut",
    );

    expect(
      reconnect.lastEventId,
      "reconnect uses the committed exclusive cursor",
    ).toBe(before.last_contiguous_sequence);
    await duplicate.awaitReached(90_000);
    expect(duplicate.observations[0]!.lastEventId).toBe(
      before.last_contiguous_sequence,
    );
    expect(
      proxy!.traffic.filter((entry) => entry.path === "/runtime-events").length,
    ).toBeGreaterThan(connections);
    await poll(
      async () => {
        const result = await database!.pool.query<{
          last_contiguous_sequence: string;
          last_seen_at: Date;
          first_gap_sequence: string | null;
        }>(
          "SELECT last_contiguous_sequence, last_seen_at, first_gap_sequence FROM execution_event_streams WHERE state = 'active'",
        );
        const row = result.rows[0];

        return row &&
          BigInt(row.last_contiguous_sequence) >= sequence &&
          row.last_seen_at > before.last_seen_at &&
          row.first_gap_sequence === null
          ? row
          : null;
      },
      90_000,
      "contiguous replay and advanced stream liveness",
      100,
    );
    await poll(
      async () => {
        const log = await web!.logTail(4 * 1024 * 1024);

        return log
          .split("\n")
          .some(
            (line) =>
              line.includes('"disposition":"duplicate"') &&
              line.includes(`"sequence":"${reached.sequence}"`),
          )
          ? true
          : null;
      },
      30_000,
      "the duplicate frame classified by production ingest",
      100,
    );
    // The log line above carries the CLASSIFICATION; this carries the durable
    // EFFECT. `execution_events.ingest_disposition` has no `duplicate` value
    // (`schema.ts`) — ingest only bumps the stream's `last_seen_at` — so the
    // durable proof that the replayed frame was treated as a duplicate is that
    // it produced no second row for its sequence.
    const ingested = await database!.pool.query<{ count: string }>(
      `SELECT count(*) FROM execution_events e
         JOIN execution_event_streams s ON s.id = e.event_stream_id
        WHERE s.state = 'active' AND e.host_sequence = $1`,
      [reached.sequence],
    );

    expect(ingested.rows[0]?.count).toBe("1");
    await assertOneApplication(reached.commandId!);
  }

  it("P3-live: cut a partial live frame; reconnect from the exclusive cursor without a gap or duplicated effect", async () => {
    await poll(
      async () =>
        proxy!.traffic.find((entry) => entry.path === "/runtime-events") ??
        null,
      30_000,
      "live stream established before command production",
    );
    const highWater = hostHighWater();
    const cut = proxy!.arm(
      {
        caseId: "P3-live",
        method: "GET",
        path: /^\/runtime-events$/,
        eventType: "session.command",
      },
      "cut-frame",
    );
    const launched = launch();

    void launched.catch(() => undefined);
    expect(BigInt((await cut.awaitReached()).sequence!)).toBeGreaterThan(
      highWater,
    );
    await assertReplayRecovery(cut);
    await launched;
    proxy!.assertDrained();
  }, 360_000);

  it("P3-replay: cut replay of a durably completed command; replay resumes without a gap or duplicated effect", async () => {
    const hold = proxy!.arm(
      {
        caseId: "P3-create-replay-backlog",
        method: "GET",
        path: /^\/runtime-events$/,
        eventType: "session.command",
      },
      "hold-events",
    );
    const launched = launch();

    void launched.catch(() => undefined);
    const reached = await hold.awaitReached();

    await poll(
      async () => {
        const response = await fetch(
          `${supervisor!.url}/commands/${reached.commandId}`,
        );
        const receipt = (await response.json()) as { phase?: string };

        return receipt.phase === "completed" ? receipt : null;
      },
      30_000,
      "host terminal receipt proves a durable replay backlog",
      100,
    );
    const highWater = hostHighWater();
    const cut = proxy!.arm(
      {
        caseId: "P3-replay",
        method: "GET",
        path: /^\/runtime-events$/,
        sequence: reached.sequence!,
      },
      "cut-frame",
    );

    hold.cut();
    expect(
      BigInt((await cut.awaitReached(90_000)).sequence!),
    ).toBeLessThanOrEqual(highWater);
    await assertReplayRecovery(cut);
    await launched;
    proxy!.assertDrained();
  }, 360_000);
});
