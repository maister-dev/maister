import type { PoolClient } from "pg";
import type {
  OperationalCleanup,
  OperationalResultV1,
  OperationalTerminal,
} from "@/lib/run-results/operational-types";

import { randomUUID } from "node:crypto";

import contract from "./operational-contract.json" with { type: "json" };

type OperationalHistory = Readonly<{
  id: string;
  projectId: string;
  agentId: string;
  terminal: OperationalTerminal;
  cleanup: OperationalCleanup;
}>;

// The caller owns the transaction. Deferred guards check the terminal
// against any published result at commit, including its revision.
export async function insertOperationalHistory(
  client: PoolClient,
  run: OperationalHistory,
): Promise<void> {
  await client.query(
    `INSERT INTO runs (id, project_id, run_kind, agent_id, agent_kind, agent_workspace, status, flow_version,
                      result_contract, operational_terminal, operational_cleanup, ended_at)
     VALUES ($1, $2, 'agent', $3, 'operational', $4, $5, 'agent', $6::jsonb, $7::jsonb, $8::jsonb, now())`,
    [
      run.id,
      run.projectId,
      run.agentId,
      run.cleanup.workspace,
      run.terminal.status,
      JSON.stringify(contract),
      JSON.stringify(run.terminal),
      JSON.stringify(run.cleanup),
    ],
  );
}

export async function insertOperationalResult(
  client: PoolClient,
  runId: string,
  value: OperationalResultV1,
  engineVersion: string,
): Promise<void> {
  const json = JSON.stringify(value);

  await client.query(
    `INSERT INTO run_results (id, run_id, revision, validity, schema_ref, schema_version, schema_sha256,
                             value, value_bytes, producer_kind, producer_ref, engine_version)
     VALUES ($1, $2, 1, 'valid', $3, $4, $5, $6::jsonb, $7, 'agent_session', 'session:default', $8)`,
    [
      randomUUID(),
      runId,
      contract.schemaRef,
      contract.schemaVersion,
      contract.sha256,
      json,
      Buffer.byteLength(json),
      engineVersion,
    ],
  );
}
