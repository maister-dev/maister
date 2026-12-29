import "server-only";

import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { Db } from "@/lib/execution-host/db";
import type { BindingTarget } from "./binding-review";
import type { LoadedAgentContext } from "./launch-types";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { bindingChanged, lockBindingImpact } from "./binding-review";
import { agentLaunchRevision, resolveExternalRunner } from "./external-catalog";
import { loadAgentContext } from "./launch-runtime";
import { isAgentLaunchError } from "./launch-types";
import { assertExternalRetryAuthority } from "./retry-ownership";

import { contentDigest } from "@/lib/evaluations/digest";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";

const id = z.string().min(1).max(256);

export function externalAgentRevision(
  context: LoadedAgentContext,
  runner: RunnerResolution,
): string {
  const { link, effective } = context;

  return agentLaunchRevision(
    effective,
    {
      linkId: link.id,
      linkRevision: link.linkRevision,
      schedulesRevision: link.schedulesRevision,
      config: link.config,
      taskParticipation: link.taskParticipation,
    },
    true,
    runner.runnerId,
    contentDigest(runner.runnerSnapshot),
  );
}

export async function inspectExternalAgentRuntime(
  db: Db,
  target: BindingTarget,
  expected: string,
) {
  const context = await loadAgentContext(db, {
    ...target,
    trigger: { source: "manual" },
  });
  const { policy, resolution } = await resolveExternalRunner(db, context);

  if (externalAgentRevision(context, resolution) !== expected) bindingChanged();

  return { context, policy, resolution };
}

export async function fenceExternalAgent(
  tx: Db,
  target: BindingTarget,
  expected: string,
): Promise<void> {
  await lockBindingImpact(tx, target);
  await tx.execute(
    sql`SELECT id FROM platform_runtime_settings WHERE id='singleton' FOR SHARE`,
  );
  const current = await inspectExternalAgentRuntime(tx, target, expected);

  await tx.execute(
    sql`SELECT id FROM platform_acp_runners WHERE id=${current.resolution.runnerId} FOR SHARE`,
  );
  const { resolution } = await resolveExternalRunner(tx, current.context);

  if (externalAgentRevision(current.context, resolution) !== expected)
    bindingChanged();
}

export async function assertExternalAgentDispatch(
  db: Db,
  runId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const {
      rows: [retry],
    } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM agent_retry_intents WHERE created_run_id=${runId}`,
    );

    if (retry) await assertExternalRetryAuthority(tx, retry.id);
    const {
      rows: [row],
    } =
      await tx.execute(sql`SELECT r.project_id,r.source_agent_id,o.actor_user_id,
      substring(o.integration_scope_key from 7) AS token_id,o.projection->>'agentRevision' AS revision,t.project_id AS binding
      FROM runs r JOIN external_operations o ON o.project_id=r.project_id AND o.operation_kind='externalAgentLaunch'
      AND ((o.native_receipt_kind='run' AND o.native_receipt_id=r.id)
      OR (o.native_receipt_kind='task_launch' AND o.native_receipt_id=r.task_launch_intent_id))
      LEFT JOIN project_tokens t ON t.id=substring(o.integration_scope_key from 7)
      WHERE r.id=${runId}`);

    if (!row) return;
    const projectId = id.parse(row.project_id);

    await lockPublicProjectAuthority(
      tx,
      {
        kind: row.binding ? "U" : "P",
        tokenId: id.parse(row.token_id),
        ownerUserId: id.parse(row.actor_user_id),
      },
      projectId,
      ["agents:launch"],
      ["launchRun"],
    );
    try {
      await fenceExternalAgent(
        tx,
        { projectId, agentId: id.parse(row.source_agent_id) },
        id.parse(row.revision),
      );
    } catch (error) {
      if (isAgentLaunchError(error)) bindingChanged();
      throw error;
    }
  });
}
