import { stat } from "node:fs/promises";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { flowYamlV1Schema } from "@/lib/config.schema";
import { promoteNextPending } from "@/lib/scheduler";
import { generateToken } from "@/lib/tokens/secret";
import {
  poll,
  promptCommandsForRun,
} from "@/test-support/durable-workers-ledger";
import { fixturePrompt } from "@/test-support/durable-workers-seed";
import { retryIdempotentPostgresOperation } from "@/test-support/pg-container";
import {
  startProductionFaultSuite,
  type ProductionFaultSuite,
  type ProductionFaultFixture,
} from "@/test-support/production-fault-fixture";
import { buildProductionWeb } from "@/test-support/real-web";
import { mkdtempReal } from "@/test-support/worktree-test-root";

type WaitState = {
  wait_id: string;
  version: number;
  status: string;
  started_at: Date;
  state: string;
  deadline_at: Date;
  opened_at: Date;
  absolute_cap_at: Date;
  worktree_path: string;
  removed_at: Date | null;
  execution_host_id: string;
  epoch: number;
  assignment_state: string;
  released_reason: string;
  resume_state: string | null;
};

let fixture: ProductionFaultFixture | undefined;
let suite: ProductionFaultSuite;

beforeAll(async () => {
  const logs =
    process.env.MAISTER_TEST_EVIDENCE_DIR ??
    (await mkdtempReal("s52-wait-build-"));

  await buildProductionWeb(path.join(logs, "wait-next-build.log"));
  suite = await startProductionFaultSuite();
}, 600_000);

afterAll(async () => {
  await suite?.stop();
}, 90_000);

afterEach(async (context) => {
  const finishedFixture = fixture;

  fixture = undefined;

  try {
    if (finishedFixture && context.task.result?.state === "fail") {
      // eslint-disable-next-line no-console
      console.error(JSON.stringify(await finishedFixture.tails()));
    }
  } finally {
    await finishedFixture?.close();
  }
}, 90_000);

function activeFixture(): ProductionFaultFixture {
  if (!fixture) throw new Error("condition wait fixture was not provisioned");

  return fixture;
}

describe("condition wait recovery", () => {
  // Provision the disposable production stack under a separate setup budget.
  // The case and hosted shard retain their existing execution deadlines.
  beforeEach(async () => {
    fixture = await suite.startFixture({
      webEnvironment: {
        MAISTER_RECONCILE_GRACE_SECONDS: "1",
        MAISTER_MAX_WAIT_SECONDS: "900",
      },
    });
  }, 120_000);

  const manifest = flowYamlV1Schema.parse({
    schemaVersion: 1,
    name: "Durable wait fault fixture",
    compat: { engine_min: "3.14.0" },
    defaults: { session_policy: "resume" },
    nodes: [
      {
        type: "ai_coding",
        id: "prepare",
        action: {
          prompt: fixturePrompt({ terminalDelayMs: 0, text: "prepared" }),
        },
        transitions: { success: "await_signal" },
      },
      {
        type: "wait",
        id: "await_signal",
        timeout: 600,
        on: { kind: "signal", name: "build", outcomes: ["success"] },
        transitions: {
          success: "verify",
          timeout: "done",
          cancelled: "done",
        },
      },
      {
        type: "cli",
        id: "verify",
        action: { command: "true" },
        transitions: { success: "done" },
      },
    ],
  });

  let runId: string;
  let parked: WaitState;
  let originalCreate: { id: string };

  async function readWait(): Promise<WaitState | undefined> {
    return (
      await retryIdempotentPostgresOperation(
        () =>
          activeFixture().database.pool.query<WaitState>(
            `SELECT r.status,r.started_at,w.id AS wait_id,w.version,w.state,w.resume_state,w.deadline_at,w.opened_at,w.absolute_cap_at,ws.worktree_path,ws.removed_at,
            a.execution_host_id,a.epoch,a.state AS assignment_state,a.released_reason FROM runs r
            JOIN run_waits w ON r.id=w.run_id JOIN workspaces ws ON r.id=ws.run_id
            JOIN execution_assignments a ON r.execution_assignment_id=a.id WHERE r.id=$1`,
            [runId],
          ),
        { operation: "observe condition wait state", runId },
      )
    ).rows[0];
  }

  async function createCommands(): Promise<{ id: string }[]> {
    return (
      await retryIdempotentPostgresOperation(
        () =>
          activeFixture().database.pool.query<{ id: string }>(
            "SELECT id FROM execution_commands WHERE run_id=$1 AND kind='session.create'",
            [runId],
          ),
        { operation: "observe condition wait create commands", runId },
      )
    ).rows;
  }

  // A launch receipt identifies a Run before its preparation turn starts.
  // Give each real prerequisite its own deadline, including durable application.
  beforeEach(async () => {
    runId = await activeFixture().launchFlow(manifest);
  }, 180_000);

  beforeEach(async () => {
    const { db } = activeFixture().database;

    await poll(
      async () =>
        (await promptCommandsForRun(db, runId)).find(
          (prompt) => prompt.completionAppliedAt,
        ),
      180_000,
      `preparation prompt application for Run ${runId}`,
    );
  }, 180_000);

  beforeEach(async () => {
    parked = await poll(
      async () => {
        const state = await readWait();

        return state?.status === "Waiting" ? state : null;
      },
      45_000,
      "Flow condition wait to park",
    );

    expect(parked).toMatchObject({
      state: "open",
      assignment_state: "released",
      released_reason: "waiting_condition",
      removed_at: null,
    });
    expect(parked.absolute_cap_at.getTime() - parked.opened_at.getTime()).toBe(
      900_000,
    );
    expect(await activeFixture().supervisor.captureOwnedSessionGroups()).toEqual([]);
    const creates = await createCommands();

    expect(creates).toHaveLength(1);
    originalCreate = creates[0]!;
  }, 60_000);

  async function createWaitSignalSender(
    current: ProductionFaultFixture,
  ): Promise<(runId: string, waitId: string) => Promise<Response>> {
    const { secret, prefix, hash } = generateToken();

    await current.database.pool.query(
      "INSERT INTO project_tokens (id,project_id,name,prefix,token_hash,scopes) VALUES (gen_random_uuid()::text,$1,'restart CI fixture',$2,$3,$4)",
      [current.projectId, prefix, hash, JSON.stringify(["waits:signal"])],
    );

    return (targetRunId: string, targetWaitId: string): Promise<Response> =>
      fetch(
        `${current.web.url}/api/v1/ext/runs/${targetRunId}/waits/${targetWaitId}/signal`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
            "idempotency-key": "ci-confirm-after-restart",
          },
          body: JSON.stringify({ name: "build", outcome: "success" }),
        },
      );
  }

  describe("signal replay after a parked restart", () => {
    beforeEach(async () => {
      const current = activeFixture();

      await current.database.pool.query(
        "UPDATE workspaces SET scheduled_removal_at=statement_timestamp()-interval '1 hour' WHERE run_id=$1",
        [runId],
      );

      await current.web.kill("SIGKILL");
      await current.supervisor.kill("SIGKILL");
      await current.restartSupervisor();
      await current.restartWeb();
      expect((await current.requestSweep()).ok).toBe(true);
      expect(await readWait()).toEqual(parked);
      expect((await stat(parked.worktree_path)).isDirectory()).toBe(true);
      expect(await current.supervisor.captureOwnedSessionGroups()).toEqual([]);
    }, 120_000);

    it("W06/W08 keeps a parked Flow across web and supervisor death and replays its external signal once", async () => {
      const current = activeFixture();
      const extensionDeadline = new Date(parked.deadline_at.getTime() + 60_000);
      const extension = await current.api(
        `/api/runs/${runId}/waits/${parked.wait_id}/actions`,
        {
          method: "POST",
          headers: {
            Origin: current.web.url,
            "content-type": "application/json",
            "Idempotency-Key": "extend-after-restart",
          },
          body: JSON.stringify({
            action: "extend",
            expectedVersion: parked.version,
            reason: "Verified after restart",
            deadline: extensionDeadline.toISOString(),
          }),
        },
      );

      expect(extension.status, await extension.text()).toBe(200);
      const extended = await readWait();

      expect(extended).toMatchObject({
        version: parked.version + 1,
        deadline_at: extensionDeadline,
      });
      const signal = await createWaitSignalSender(current);
      const response = await signal(runId, parked.wait_id);

      expect(response.status, await response.clone().text()).toBe(202);
      const receipt = await response.json();

      const readDelivery = async () =>
        (
          await current.database.pool.query<{ id: string; application: string }>(
            "SELECT id,application FROM run_wait_deliveries WHERE wait_id=$1",
            [parked.wait_id],
          )
        ).rows;
      const [delivery] = await readDelivery();

      expect(delivery).toMatchObject({ application: "pending" });
      await current.web.kill("SIGKILL");
      await current.restartWeb();
      expect(await readDelivery()).toEqual([delivery]);
      expect(await readWait()).toEqual(extended);
      const replay = await signal(runId, parked.wait_id);

      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toEqual({
        ...receipt,
        disposition: "duplicate",
        application: "pending",
      });
      const dispatch = await current.dispatchDomainEvents();

      expect(await dispatch.json()).toMatchObject({
        failedCount: 0,
        succeededCount: 1,
      });
      expect(await readDelivery()).toEqual([
        { ...delivery, application: "applied" },
      ]);
      expect(await readWait()).toMatchObject({
        status: "Pending",
        assignment_state: "released",
        epoch: parked.epoch,
      });
      expect(
        (
          await promoteNextPending({
            db: current.database.db,
            runFlow: () => undefined,
          })
        ).promotedRunId,
      ).toBe(runId);
      expect(await readWait()).toMatchObject({
        status: "Running",
        assignment_state: "active",
        epoch: parked.epoch + 1,
      });
      expect(
        (
          await current.database.pool.query(
            "SELECT id FROM node_attempts WHERE run_id=$1 AND node_id='verify'",
            [runId],
          )
        ).rows,
      ).toEqual([]);
      await current.web.kill("SIGKILL");
      await current.restartWeb();
      const resumed = await poll(
        async () => {
          const state = await readWait();

          return state?.status === "Review" ? state : null;
        },
        45_000,
        "Flow condition wait continuation to finish",
      );

      expect(resumed).toMatchObject({
        wait_id: parked.wait_id,
        state: "resolved",
        started_at: parked.started_at,
        execution_host_id: parked.execution_host_id,
        epoch: parked.epoch + 1,
        removed_at: null,
        worktree_path: parked.worktree_path,
      });
      expect(
        (
          await current.database.pool.query(
            "SELECT node_id,status,decision FROM node_attempts WHERE run_id=$1 ORDER BY started_at",
            [runId],
          )
        ).rows,
      ).toEqual([
        { node_id: "prepare", status: "Succeeded", decision: null },
        { node_id: "await_signal", status: "Succeeded", decision: "success" },
        { node_id: "verify", status: "Succeeded", decision: null },
      ]);
      expect(await createCommands()).toEqual([originalCreate]);
      expect(
        (
          await current.database.pool.query(
            "SELECT action,reason FROM run_wait_actions WHERE wait_id=$1",
            [parked.wait_id],
          )
        ).rows,
      ).toEqual([{ action: "extend", reason: "Verified after restart" }]);
    }, 240_000);
  });

  it("W06/W08 stops a queued condition wait continuation before its next node runs", async () => {
    const current = activeFixture();
    const signal = await createWaitSignalSender(current);

    expect((await signal(runId, parked.wait_id)).status).toBe(202);
    await current.database.pool.query(
      "UPDATE scheduler_jobs SET next_run_at=clock_timestamp()-interval '1 second' WHERE job_kind='domain_event_dispatch'",
    );
    expect(await (await current.dispatchDomainEvents()).json()).toMatchObject({
      failedCount: 0,
      succeededCount: 1,
    });
    expect(await readWait()).toMatchObject({
      status: "Pending",
      resume_state: "queued",
    });
    const stopped = await current.api(`/api/runs/${runId}/stop`, {
      method: "POST",
      headers: { origin: current.web.url },
    });

    expect(stopped.status, await stopped.clone().text()).toBe(200);
    expect(await stopped.json()).toMatchObject({
      runStatus: "Review",
      supervisorStopped: false,
    });
    expect((await current.requestSweep()).ok).toBe(true);
    expect(await readWait()).toMatchObject({
      status: "Review",
      resume_state: "invalidated",
    });
    expect(
      (
        await current.database.pool.query(
          "SELECT id FROM node_attempts WHERE run_id=$1 AND node_id='verify'",
          [runId],
        )
      ).rows,
    ).toEqual([]);
  }, 240_000);
});
