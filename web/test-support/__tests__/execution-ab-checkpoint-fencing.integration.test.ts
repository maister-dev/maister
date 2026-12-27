import path from "node:path";

import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { readAdapterPrompts } from "@/test-support/adapter-invocations";
import { captureOwnedAdapterProcess } from "@/test-support/capture-supervisor-process-groups";
import { awaitInitialFlowPrompt, poll } from "@/test-support/durable-workers-ledger";
import {
  invocationFromEnvironment,
  signalInvocationProcess,
} from "@/test-support/process-invocation";
import {
  startProductionFaultSuite,
  type ProductionFaultFixture,
  type ProductionFaultSuite,
} from "@/test-support/production-fault-fixture";
import { retryIdempotentPostgresOperation } from "@/test-support/pg-container";
import { buildProductionWeb } from "@/test-support/real-web";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let suite: ProductionFaultSuite;
let stack: ProductionFaultFixture;

beforeAll(async () => {
  const logs =
    process.env.MAISTER_TEST_EVIDENCE_DIR ??
    (await mkdtempReal("s52-checkpoint-fencing-build-"));

  await buildProductionWeb(path.join(logs, "checkpoint-fencing-next-build.log"));
  suite = await startProductionFaultSuite();
}, 600_000);

afterAll(async () => {
  await suite?.stop();
}, 90_000);

beforeEach(async ({ onTestFinished }) => {
  stack = await suite.startFixture({
    fixtureArgs: ["--controlled-prompt"],
  });
  onTestFinished(() => stack.close());
}, 120_000);

it("P4: delayed checkpoint ACK reaches its original handler after successor epoch without a current-owner write", async () => {
  try {
    const admission = stack.proxy.arm(
      {
        caseId: "P4-prompt",
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
      },
      "hold-request",
    );
    const runId = await stack.launchFlow();
    const original = await awaitInitialFlowPrompt(stack.database.db, runId);
    const selected = await admission.awaitReached();

    expect(selected.commandId).toBe(original.id);
    expect(selected.assignmentEpoch).toBe(original.assignmentEpoch);
    const ack = stack.proxy.arm(
      {
        caseId: "P4-prompt-ACK",
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
        commandId: original.id,
      },
      "hold-response",
    );
    const events = stack.proxy.arm(
      {
        caseId: "P4-old-evidence",
        method: "GET",
        path: /^\/runtime-events$/,
        eventType: "session.command",
        commandId: original.id,
      },
      "hold-events",
    );
    const receipt = stack.proxy.arm(
      {
        caseId: "P4-old-receipt",
        method: "GET",
        path: /^\/commands\/[^/]+$/,
        commandId: original.id,
      },
      "block-receipts",
    );

    admission.release();
    await ack.awaitReached();
    const acceptedEvent = await events.awaitReached();

    ack.cut();
    await receipt.awaitReached();
    // Only the receipt must remain blocked for this stale-checkpoint case.
    // Drain the accepted event before starting the held ACK's wire deadline.
    events.release();
    await poll(
      async () => {
        const accepted = await retryIdempotentPostgresOperation(
          () =>
            stack.database.pool.query<{ id: string }>(
              `SELECT id FROM execution_events
               WHERE run_id=$1 AND host_sequence=$2 AND ingest_disposition='accepted'`,
              [runId, acceptedEvent.sequence],
            ),
          { operation: "observe P4 accepted prompt event", runId },
        );

        return accepted.rows[0]?.id ?? null;
      },
      30_000,
      "original prompt acceptance ingested before checkpoint",
    );
    const originalAttempts = await stack.database.pool.query<{ id: string }>(
      "SELECT id FROM node_attempts WHERE run_id=$1 AND status='Running'",
      [runId],
    );

    expect(originalAttempts.rows).toHaveLength(1);
    const originalAttemptId = originalAttempts.rows[0]!.id;

    // Preparation may continue concurrently; these three write-once payloads
    // are not owner transitions and are verified at the publication barrier.
    await stack.database.pool
      .query(`CREATE TABLE s52_stale_writes(table_name text);
      CREATE FUNCTION s52_audit_stale() RETURNS trigger LANGUAGE plpgsql AS $audit$
      BEGIN IF to_jsonb(NEW) - ARRAY['updated_at','flow_driver_lease_expires_at','enforcement_snapshot','materialization_plan','resolved_prompt'] IS DISTINCT FROM to_jsonb(OLD) - ARRAY['updated_at','flow_driver_lease_expires_at','enforcement_snapshot','materialization_plan','resolved_prompt'] THEN
        INSERT INTO s52_stale_writes VALUES(TG_TABLE_NAME); END IF; RETURN NEW; END $audit$;
      CREATE TRIGGER s52_audit_stale AFTER UPDATE ON runs FOR EACH ROW WHEN (NEW.id = '${runId}') EXECUTE FUNCTION s52_audit_stale();
      CREATE TRIGGER s52_audit_stale AFTER UPDATE ON execution_assignments FOR EACH ROW WHEN (NEW.run_id = '${runId}' AND NEW.epoch = 2) EXECUTE FUNCTION s52_audit_stale();
      CREATE TRIGGER s52_audit_stale AFTER UPDATE ON run_sessions FOR EACH ROW WHEN (NEW.run_id = '${runId}') EXECUTE FUNCTION s52_audit_stale();
      CREATE TRIGGER s52_audit_stale AFTER UPDATE ON run_session_incarnations FOR EACH ROW WHEN (NEW.run_id = '${runId}' AND NEW.assignment_epoch = 2) EXECUTE FUNCTION s52_audit_stale();
      CREATE TRIGGER s52_audit_stale AFTER UPDATE ON node_attempts FOR EACH ROW WHEN (NEW.run_id = '${runId}' AND NEW.id <> '${originalAttemptId}') EXECUTE FUNCTION s52_audit_stale()`);
    const checkpointRequest = stack.proxy.arm(
      {
        caseId: "P4-checkpoint-request",
        method: "POST",
        path: /^\/sessions\/[^/]+\/checkpoint$/,
      },
      "hold-request",
    );
    let oldResponseSettled = false;
    const oldResponse = stack
      .api(`/api/runs/${runId}/node-interrupt`, {
        method: "POST",
      })
      .then(
        (response) => {
          oldResponseSettled = true;

          return { kind: "response" as const, response };
        },
        (error: unknown) => {
          oldResponseSettled = true;

          return { kind: "error" as const, error };
        },
      );
    const request = await checkpointRequest.awaitReached();

    if (!request.commandId)
      throw new Error(
        "The original checkpoint has no durable command identity",
      );
    // This lock covers only settlement of the original command. The Run and
    // successor attempt can progress independently after the real ACK arrives.
    const oldSettlement = await stack.holdWrite({
      caseId: "P4-stale-checkpoint-settlement",
      table: "execution_commands",
      matches: { id: request.commandId, state: "succeeded" },
    });
    const oldAck = stack.proxy.arm(
      {
        caseId: "P4-stale-ACK",
        method: "POST",
        path: /^\/sessions\/[^/]+\/checkpoint$/,
        commandId: request.commandId,
      },
      "hold-response",
    );

    checkpointRequest.release();
    const held = await oldAck.awaitReached();

    expect(held.status).toBe(200);
    expect(
      oldResponseSettled,
      "old handler remains pending at its held ACK",
    ).toBe(false);
    const interrupt = await stack.api(`/api/runs/${runId}/node-interrupt`, {
      method: "POST",
    });

    expect(interrupt.status).toBe(202);
    const { hitlRequestId } = (await interrupt.json()) as {
      hitlRequestId: string;
    };
    const successorPrompt = stack.proxy.arm(
      {
        caseId: "P4-successor",
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
        assignmentEpoch: 2,
      },
      "hold-request",
    );
    const successorCreate = stack.proxy.arm(
      {
        caseId: "P4-successor-create",
        method: "POST",
        path: /^\/sessions$/,
        assignmentEpoch: 2,
      },
      "hold-request",
    );
    const successorPublication = stack.proxy.arm(
      {
        caseId: "P4-successor-publication",
        method: "POST",
        path: /^\/runtime-objects$/,
        assignmentEpoch: 2,
      },
      "hold-requests",
    );
    const restart = await stack.api(
      `/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          optionId: "restart_node",
          workspacePolicy: "keep",
        }),
      },
    );

    expect(restart.status, await restart.clone().text()).toBe(202);
    const currentAssignment = await stack.database.pool.query<{
      epoch: number;
      state: string;
    }>(
      `SELECT a.epoch, a.state FROM runs r JOIN execution_assignments a
        ON a.id=r.execution_assignment_id WHERE r.id=$1`,
      [runId],
    );

    expect(currentAssignment.rows).toEqual([{ epoch: 2, state: "active" }]);
    expect(oldResponseSettled, "old checkpoint handler is still pending").toBe(
      false,
    );
    oldAck.release();
    await oldSettlement.awaitReached();
    receipt.release();
    expect(
      oldResponseSettled,
      "original checkpoint handler awaits its ACK settlement",
    ).toBe(false);
    expect(
      (
        await stack.database.pool.query(
          "SELECT id FROM run_session_incarnations WHERE run_id=$1 AND assignment_epoch=2",
          [runId],
        )
      ).rows,
    ).toEqual([]);
    await poll(
      async () => {
        const result = await retryIdempotentPostgresOperation(
          () =>
            stack.database.pool.query<{
              application_state: string;
            }>("SELECT application_state FROM execution_commands WHERE id=$1", [
              original.id,
            ]),
          { operation: "observe P4 superseded prompt application", runId },
        );

        return result.rows[0]?.application_state === "superseded" ? true : null;
      },
      60_000,
      "old prompt application drained before stale ACK audit",
    );
    const snapshot = async (): Promise<unknown> =>
      (
        await retryIdempotentPostgresOperation(
          () =>
            stack.database.pool.query(
              `SELECT jsonb_build_object(
      'run', (SELECT jsonb_build_object('status',status,'step',current_step_id) FROM runs WHERE id=$1),
      'assignments', (SELECT jsonb_agg(jsonb_build_object('id',id,'epoch',epoch,'state',state) ORDER BY epoch) FROM execution_assignments WHERE run_id=$1),
      'sessions', (SELECT jsonb_agg(jsonb_build_object('id',id,'host',host_session_id,'assignment',execution_assignment_id) ORDER BY id) FROM run_sessions WHERE run_id=$1),
      'incarnations', (SELECT jsonb_agg(jsonb_build_object('id',id,'state',state,'session',host_session_id) ORDER BY id) FROM run_session_incarnations WHERE run_id=$1 AND assignment_epoch=2),
      'attempts', (SELECT jsonb_agg(jsonb_build_object('id',id,'status',status,'attempt',attempt) ORDER BY attempt) FROM node_attempts WHERE run_id=$1)
    ) AS state`,
              [runId],
            ),
          { operation: "observe P4 snapshot", runId },
        )
      ).rows[0].state;
    const successorAttemptId = await poll(
      async () => {
        const attempts = await retryIdempotentPostgresOperation(
          () =>
            stack.database.pool.query<{ id: string }>(
              `SELECT n.id FROM node_attempts n
               JOIN runs r ON r.id=n.run_id
               JOIN execution_assignments a ON a.id=r.execution_assignment_id
               WHERE n.run_id=$1 AND n.status='Running'
                 AND n.execution_assignment_id=a.id AND a.epoch=2`,
              [runId],
            ),
          { operation: "observe P4 successor attempt", runId },
        );

        expect(attempts.rows.length).toBeLessThanOrEqual(1);

        return attempts.rows[0]?.id ?? null;
      },
      60_000,
      "successor attempt owns the cursor before stale ACK audit",
    );

    expect(successorAttemptId).not.toBe(originalAttemptId);
    await stack.database.pool.query("TRUNCATE s52_stale_writes");
    const before = await snapshot();

    expect(oldResponseSettled, "old handler has yet to apply its ACK").toBe(
      false,
    );
    await oldSettlement.release();
    const outcome = await oldResponse;

    if (outcome.kind === "error") throw outcome.error;
    const stale = outcome.response;

    expect(oldAck.responseClosures).toEqual([
      {
        commandId: request.commandId,
        headersSent: true,
        writableFinished: true,
      },
    ]);
    expect(
      await snapshot(),
      "stale evidence cannot mutate current owner state",
    ).toEqual(before);
    expect(
      (await stack.database.pool.query("SELECT * FROM s52_stale_writes")).rows,
    ).toEqual([]);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CONFLICT" });
    const publishing = await successorPublication.awaitReached();

    expect(publishing.assignmentEpoch).toBe(2);
    const prepared = await stack.database.pool.query<{
      enforcement_recorded: boolean;
      materialization_recorded: boolean;
      prompt_recorded: boolean;
    }>(
      `SELECT enforcement_snapshot IS NOT NULL AS enforcement_recorded,
         materialization_plan IS NOT NULL AS materialization_recorded,
         resolved_prompt IS NOT NULL AS prompt_recorded
       FROM node_attempts WHERE id=$1`,
      [successorAttemptId],
    );

    expect(prepared.rows).toEqual([
      {
        enforcement_recorded: true,
        materialization_recorded: true,
        prompt_recorded: true,
      },
    ]);
    successorPublication.release();
    const creating = await successorCreate.awaitReached();

    expect(creating.assignmentEpoch).toBe(2);
    successorCreate.release();
    const successor = await successorPrompt.awaitReached();

    expect(successor.assignmentEpoch).toBe(2);
    if (!successor.commandId)
      throw new Error("The successor prompt has no durable command identity");
    const successorBinding = await poll(
      async () => {
        const result = await retryIdempotentPostgresOperation(
          () =>
            stack.database.pool.query<{
              state: string;
              host_session_id: string;
              execution_assignment_id: string;
            }>(
              `SELECT i.state, i.host_session_id, i.execution_assignment_id
               FROM run_session_incarnations i
               JOIN execution_commands c ON c.run_id=i.run_id
                 AND c.execution_assignment_id=i.execution_assignment_id
                 AND c.assignment_epoch=i.assignment_epoch
                 AND c.target_session_id=i.host_session_id
               JOIN runs r ON r.id=i.run_id
                 AND r.execution_assignment_id=i.execution_assignment_id
               JOIN execution_assignments a ON a.id=i.execution_assignment_id
                 AND a.run_id=i.run_id AND a.epoch=i.assignment_epoch
                 AND a.execution_host_id=i.execution_host_id AND a.state='active'
               WHERE i.run_id=$1 AND i.assignment_epoch=2 AND c.id=$2`,
              [runId, successor.commandId],
            ),
          { operation: "observe P4 successor incarnation", runId },
        );
        const binding = result.rows[0];

        return binding?.state === "active" ? binding : null;
      },
      60_000,
      "successor incarnation activated after stale ACK rejection",
    );

    successorPrompt.release();
    const second = await poll(
      async () => {
        const rows = await readAdapterPrompts(stack.adapterLog);

        return rows.length === 2 ? rows[1] : null;
      },
      60_000,
      "successor ACP prompt held",
    );
    const invocation = invocationFromEnvironment();

    if (!invocation)
      throw new Error("The successor adapter requires its test invocation");
    const { adapter } = await captureOwnedAdapterProcess({
      invocation,
      supervisor: stack.supervisor,
      sessionId: successorBinding.host_session_id,
      expected: {
        runId,
        assignmentId: successorBinding.execution_assignment_id,
        assignmentEpoch: 2,
        acpSessionId: second.sessionId,
      },
    });

    expect(adapter.pid).toBe(second.pid);
    await signalInvocationProcess(invocation, adapter, "SIGUSR1");
    const applied = await poll(
      async () => {
        const result = await retryIdempotentPostgresOperation(
          () =>
            stack.database.pool.query<{
              completion_applied_at: Date | null;
              application_state: string;
            }>(
              "SELECT completion_applied_at, application_state FROM execution_commands WHERE id=$1",
              [successor.commandId],
            ),
          { operation: "observe P4 successor application", runId },
        );

        return result.rows[0]?.completion_applied_at ? result.rows[0] : null;
      },
      60_000,
      "successor application",
    );

    expect(applied.application_state).toBe("applied");
    const audit = await stack.database.pool.query<{ count: string }>(
      "SELECT count(*) FROM s52_application_audit WHERE command_id=$1",
      [successor.commandId],
    );

    expect(audit.rows[0]!.count).toBe("1");
    stack.proxy.assertDrained();
  } catch (error) {
    try {
      // eslint-disable-next-line no-console
      console.error(JSON.stringify(await stack.tails()));
    } catch (diagnosticError) {
      throw new AggregateError(
        [error, diagnosticError],
        "Checkpoint fencing and diagnostic capture failed",
        { cause: error },
      );
    }
    throw error;
  }
}, 420_000);
