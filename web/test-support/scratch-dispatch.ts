import type { AdapterPromptInvocation } from "./adapter-invocations";
import type { ProductionFaultFixture } from "./production-fault-fixture";

import { expect } from "vitest";

import { readAdapterPrompts } from "./adapter-invocations";
import { captureOwnedAdapterProcess } from "./capture-supervisor-process-groups";
import { poll } from "./durable-workers-ledger";
import {
  invocationFromEnvironment,
  signalInvocationProcess,
} from "./process-invocation";

import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";

export async function scratchAdapterPrompt(
  fixture: ProductionFaultFixture,
  index: number,
): Promise<AdapterPromptInvocation> {
  return poll(
    async () => (await readAdapterPrompts(fixture.adapterLog))[index] ?? null,
    45_000,
    `adapter prompt ${index}`,
  );
}

type RecoveredPrompt = Readonly<{
  id: string;
  request_canonical_json: string;
  logical_operation_key: string;
  target_session_id: string;
  state: string;
  transport_state: string;
  application_state: string;
  application_attempts: number;
  completion_applied_at: Date | null;
}>;

/** Keep the killed consumer's lease window distinct from worker admission. */
export async function waitForRecoveredScratchPrompt(
  fixture: ProductionFaultFixture,
  runId: string,
  previousIds: ReadonlySet<string>,
): Promise<RecoveredPrompt> {
  let last = "";
  const started = Date.now();

  return poll(
    async () => {
      const { rows } = await fixture.database.pool.query<RecoveredPrompt>(
        `SELECT id, request_canonical_json, logical_operation_key, target_session_id,
              state, transport_state, application_state, application_attempts, completion_applied_at
       FROM execution_commands
       WHERE run_id = $1 AND kind = 'session.prompt' AND NOT (id = ANY($2::text[]))
       LIMIT 2`,
        [runId, [...previousIds]],
      );

      expect(
        rows.length,
        "at most one new prompt after restart",
      ).toBeLessThanOrEqual(1);
      const row = rows[0];
      const observation = {
        event: "scratch-recovery-progress",
        runId,
        commandId: row?.id,
        state: row?.state,
        transport: row?.transport_state,
        application: row?.application_state,
        attempts: row?.application_attempts,
        applied: row?.completion_applied_at != null,
      };
      const key = JSON.stringify(observation);

      if (last !== key) {
        last = key;
        // eslint-disable-next-line no-console
        console.info(
          JSON.stringify({ ...observation, elapsedMs: Date.now() - started }),
        );
      }

      return row?.completion_applied_at ? row : null;
    },
    60_000,
    "scratch continuation after an unadmitted Running commit",
  );
}

type BoundScratchPrompt = {
  id: string;
  run_id: string;
  state: (typeof ADMISSIBLE_PROMPT_INCARNATION_STATES)[number];
};

export async function boundScratchAdapterPrompt(
  fixture: ProductionFaultFixture,
  sessionId: string,
  assignmentEpoch: number,
  deadline: number,
): Promise<BoundScratchPrompt> {
  return poll(
    async () => {
      const { rows } = await fixture.database.pool.query<BoundScratchPrompt>(
        `SELECT c.id, c.run_id, i.state
         FROM execution_commands c
         JOIN run_session_incarnations i ON i.id = c.owner_ref->>'incarnationId'
         WHERE c.kind = 'session.prompt' AND c.owner_kind = 'scratch_message'
           AND c.assignment_epoch = $1 AND i.acp_session_id = $2
           AND c.target_session_id = i.host_session_id
           AND i.state = ANY($3)`,
        [assignmentEpoch, sessionId, ADMISSIBLE_PROMPT_INCARNATION_STATES],
      );

      expect(rows.length).toBeLessThanOrEqual(1);

      return rows[0] ?? null;
    },
    deadline - Date.now(),
    "canonical scratch prompt bound to the adapter incarnation",
  );
}

export async function signalScratchAdapter(
  fixture: ProductionFaultFixture,
  index: number,
  signal: "SIGUSR1" | "SIGKILL",
): Promise<void> {
  const row = await scratchAdapterPrompt(fixture, index);

  await signalBoundScratchPrompt(fixture, row, signal);
}

export async function signalBoundScratchPrompt(
  fixture: Pick<ProductionFaultFixture, "database" | "supervisor">,
  row: AdapterPromptInvocation,
  signal: "SIGUSR1" | "SIGKILL",
): Promise<void> {
  const { rows } = await fixture.database.pool.query<{
    run_id: string;
    assignment_id: string;
    assignment_epoch: number;
    acp_session_id: string;
    host_session_id: string;
  }>(
    `SELECT r.id AS run_id, a.id AS assignment_id,
       a.epoch AS assignment_epoch, rs.acp_session_id, rs.host_session_id
     FROM runs r
     JOIN execution_assignments a ON a.id = r.execution_assignment_id
       AND a.run_id = r.id AND a.state = 'active'
     JOIN run_sessions rs ON rs.run_id = r.id
       AND rs.execution_assignment_id = a.id
     WHERE rs.acp_session_id = $1 AND rs.host_session_id <> ''`,
    [row.sessionId],
  );

  expect(rows).toHaveLength(1);
  const owner = rows[0]!;
  const invocation = invocationFromEnvironment();

  if (!invocation) throw new Error("Scratch fixture requires its invocation");
  const { adapter } = await captureOwnedAdapterProcess({
    invocation,
    supervisor: fixture.supervisor,
    sessionId: owner.host_session_id,
    expected: {
      runId: owner.run_id,
      assignmentId: owner.assignment_id,
      assignmentEpoch: owner.assignment_epoch,
      acpSessionId: owner.acp_session_id,
    },
  });

  expect(adapter.pid).toBe(row.pid);
  await signalInvocationProcess(invocation, adapter, signal);
}
