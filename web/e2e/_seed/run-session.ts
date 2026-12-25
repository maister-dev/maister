import type { Pool, PoolClient } from "pg";

import { randomUUID } from "node:crypto";

export const MANUAL_LAUNCH_RUNNER_ID = "e2e-codex-sol";
export const PLATFORM_DEFAULT_RUNNER_ID = "claude-code";

// M42 (ADR-114): `runs` no longer carries the runner/resume mirror columns
// (runner_id, runner_resolution_tier, capability_agent, runner_snapshot,
// acp_session_id) — `run_sessions` is the SOLE source of truth. Seeds insert the
// run WITHOUT those columns, then add the run's `default` session via
// `seedDefaultRunSession` (mirrors the production insert in lib/services/runs.ts).
export function e2eClaudeRunnerSnapshot(runnerId: string) {
  return {
    id: runnerId,
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
    providerKind: "anthropic",
    permissionPolicy: "default",
  };
}

export type DefaultRunSession = Readonly<{
  acpSessionId?: string | null;
  capabilityAgent?: string | null;
  runId: string;
  runnerId: string | null;
  runnerResolutionTier?: string | null;
  runnerSnapshot?: unknown;
}>;

export function seedDefaultRunSession(
  pool: Pool,
  args: DefaultRunSession,
): Promise<void> {
  return insertDefaultRunSession(pool, randomUUID(), args);
}

export async function insertDefaultRunSession(
  pool: Pool | PoolClient,
  id: string,
  args: DefaultRunSession,
): Promise<void> {
  await pool.query(
    `INSERT INTO run_sessions (id, run_id, session_name, runner_id, runner_resolution_tier, capability_agent, runner_snapshot, acp_session_id)
     VALUES ($1, $2, 'default', $3, $4, $5, $6, $7)
     ON CONFLICT (run_id, session_name) DO NOTHING`,
    [
      id,
      args.runId,
      args.runnerId,
      args.runnerResolutionTier ?? null,
      args.capabilityAgent ?? null,
      args.runnerSnapshot != null ? JSON.stringify(args.runnerSnapshot) : null,
      args.acpSessionId ?? null,
    ],
  );
}
