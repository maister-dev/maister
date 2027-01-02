import "server-only";

import type { Client, Notification } from "pg";
import type { SQL } from "drizzle-orm";
import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  createDbNotificationClient,
  registerDbShutdown,
} from "@/lib/db/client";
import { inspectorProjectionSchema } from "@/lib/runs/peek-stream-contract";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "run-peek-listener",
  level: process.env.LOG_LEVEL ?? "info",
});
const hintSchema = z
  .object({
    source: z.enum([
      "runs",
      "run_results",
      "workspaces",
      "execution_events",
      "node_attempts",
      "run_messages",
      "agent_continuation_episodes",
      "run_waits",
      "hitl_requests",
      "run_autonomous_decisions",
      "run_sync_attempts",
    ]),
    topic: z.enum(["summary", "execution", "transcript"]),
    runId: z.string().min(1).max(256),
    parentRunId: z.string().nullable(),
    previousParentRunId: z.string().nullable(),
    rootRunId: z.string().nullable(),
  })
  .strict();
const promptHintSchema = z
  .object({
    source: z.enum([
      "execution_commands",
      "run_session_incarnations",
      "project_tokens",
    ]),
    runId: z.string().min(1).max(256),
    id: z.string().min(1).max(256),
  })
  .strict();

const inspectorHintSchema = z
  .object({
    kind: inspectorProjectionSchema,
    runId: z.string().min(1).max(256),
    sharedRoot: z.string().nullable(),
  })
  .strict();

type ProjectionHint = {
  runId: string;
  rootRunId: string | null;
  parentRunId: null;
  previousParentRunId: null;
} & (
  | {
      source: "inspector";
      topic: z.infer<typeof inspectorProjectionSchema>;
    }
  | { source: "graph"; topic: "graph" }
);
const graphHintSchema = hintSchema.pick({ runId: true });

export type PeekHint = z.infer<typeof hintSchema> | ProjectionHint;
type PromptHint = z.infer<typeof promptHintSchema>;
type ChangeHint =
  | { kind: "peek"; hint: PeekHint }
  | { kind: "flow-question-prompt"; hint: PromptHint };

const sharedSignalFunctionPresent = new WeakMap<object, boolean>();

function signalClientCacheKey(tx: unknown): object | undefined {
  if (!tx || typeof tx !== "object") return undefined;
  const candidate = tx as { $client?: object; session?: { client?: object } };
  return candidate.$client ?? candidate.session?.client;
}

async function hasSharedSignalRunFunction(
  tx: Pick<Db, "execute">,
): Promise<boolean> {
  const cacheKey = signalClientCacheKey(tx);
  if (cacheKey && sharedSignalFunctionPresent.get(cacheKey)) return true;

  const result = await tx.execute(sql`
    SELECT to_regprocedure('public.maister_shared_signal_run(text)') IS NOT NULL AS present
  `);
  const rows = Array.isArray((result as { rows?: unknown[] } | null)?.rows)
    ? (result as { rows: Array<{ present?: unknown }> }).rows
    : null;
  if (!rows) return true;

  const present = rows[0]?.present === true;
  if (present && cacheKey) sharedSignalFunctionPresent.set(cacheKey, true);
  return present;
}

async function notifySharedRun(
  tx: Pick<Db, "execute">,
  channel: "maister_run_peek" | "maister_run_inspector",
  runId: string,
  payload: SQL,
): Promise<void> {
  if (typeof tx.execute !== "function") return;
  if (await hasSharedSignalRunFunction(tx)) {
    await tx.execute(sql`SELECT pg_notify(${channel}::text, (${payload})::text)
      WHERE public.maister_shared_signal_run(${runId}::text)`);
    return;
  }
  await tx.execute(sql`SELECT pg_notify(${channel}::text, (${payload})::text)
    WHERE EXISTS (SELECT 1 FROM runs WHERE id = ${runId}::text)`);
}

function peekSummaryPayload(
  source:
    | "agent_continuation_episodes"
    | "hitl_requests"
    | "run_waits"
    | "run_autonomous_decisions"
    | "node_attempts",
  runId: string,
): SQL {
  return sql`jsonb_build_object(
    'source', ${source}::text, 'topic', 'summary', 'runId', ${runId}::text,
    'parentRunId', NULL, 'previousParentRunId', NULL, 'rootRunId', NULL
  )`;
}

/** Publish only an authorized read-model invalidation after the owning transaction commits. */
export async function notifyContinuationAttentionChanged(
  tx: Pick<Db, "execute">,
  runId: string,
): Promise<void> {
  await notifySharedRun(
    tx,
    "maister_run_peek",
    runId,
    peekSummaryPayload("agent_continuation_episodes", runId),
  );
}

export async function notifyRunIsolationChanged(
  tx: Pick<Db, "execute">,
  runId: string,
): Promise<void> {
  await notifySharedRun(
    tx,
    "maister_run_inspector",
    runId,
    sql`jsonb_build_object(
      'kind', 'isolation', 'runId', ${runId}::text, 'sharedRoot', NULL
    )`,
  );
}

/** A human wait can open or change while another node keeps the same Run status and pointer. */
export async function notifyNodeQuestionChanged(
  tx: Pick<Db, "execute">,
  runId: string,
): Promise<void> {
  await notifySharedRun(
    tx,
    "maister_run_peek",
    runId,
    peekSummaryPayload("hitl_requests", runId),
  );
}

export async function notifyWaitChanged(
  tx: Pick<Db, "execute">,
  runId: string,
): Promise<void> {
  await notifySharedRun(
    tx,
    "maister_run_peek",
    runId,
    peekSummaryPayload("run_waits", runId),
  );
}

export async function notifyAutonomousDecisionChanged(
  tx: Pick<Db, "execute">,
  runId: string,
): Promise<void> {
  await notifySharedRun(
    tx,
    "maister_run_peek",
    runId,
    peekSummaryPayload("run_autonomous_decisions", runId),
  );
}

/** ADR-252 (RWS-07): wake Run summary viewers when same-attempt output repair state changes. */
export async function notifyOutputRepairChanged(
  tx: Pick<Db, "execute">,
  runId: string,
): Promise<void> {
  await notifySharedRun(
    tx,
    "maister_run_peek",
    runId,
    peekSummaryPayload("node_attempts", runId),
  );
}
type Subscriber = { notify: (change: ChangeHint) => void; lost: () => void };
type Hub = {
  client: Client | null;
  starting: Promise<void> | null;
  subscribers: Set<Subscriber>;
  unregister: (() => void) | null;
};
const processState = globalThis as typeof globalThis & { maisterPeekHub?: Hub };
const hub: Hub = (processState.maisterPeekHub ??= {
  client: null,
  starting: null,
  subscribers: new Set(),
  unregister: null,
});

async function closeListener(): Promise<void> {
  const client = hub.client;

  hub.client = null;
  hub.unregister?.();
  hub.unregister = null;
  if (client) {
    await client.end();
    log.info({ subscribers: hub.subscribers.size }, "peek listener stopped");
  }
}

function loseListener(client: Client, error: unknown): void {
  if (hub.client !== client) return;
  hub.client = null;
  hub.unregister?.();
  hub.unregister = null;
  log.warn(
    { err: error, subscribers: hub.subscribers.size },
    "peek listener disconnected",
  );
  for (const subscriber of [...hub.subscribers]) subscriber.lost();
  void client
    .end()
    .catch((err: unknown) => log.error({ err }, "peek listener close failed"));
}

function deliver(notification: Notification): void {
  const payload = notification.payload ? parseHint(notification.payload) : null;
  let change: ChangeHint | undefined;

  if (notification.channel === "maister_run_peek") {
    const parsed = hintSchema.safeParse(payload);

    if (parsed.success) change = { kind: "peek", hint: parsed.data };
  } else if (notification.channel === "maister_run_graph") {
    const parsed = graphHintSchema.safeParse(payload);

    if (parsed.success) {
      change = {
        kind: "peek",
        hint: {
          source: "graph",
          topic: "graph",
          runId: parsed.data.runId,
          rootRunId: null,
          parentRunId: null,
          previousParentRunId: null,
        },
      };
    }
  } else if (notification.channel === "maister_run_inspector") {
    const parsed = inspectorHintSchema.safeParse(payload);

    if (parsed.success) {
      change = {
        kind: "peek",
        hint: {
          source: "inspector",
          topic: parsed.data.kind,
          runId: parsed.data.runId,
          rootRunId: parsed.data.sharedRoot,
          parentRunId: null,
          previousParentRunId: null,
        },
      };
    }
  } else if (notification.channel === "maister_flow_question_prompt") {
    const parsed = promptHintSchema.safeParse(payload);

    if (parsed.success)
      change = { kind: "flow-question-prompt", hint: parsed.data };
  }
  if (!change) {
    const client = hub.client;

    if (client)
      loseListener(
        client,
        new MaisterError("ACP_PROTOCOL", "Invalid Run change notification"),
      );

    return;
  }
  for (const subscriber of [...hub.subscribers]) subscriber.notify(change);
}
function parseHint(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

async function startListener(): Promise<void> {
  const client = await createDbNotificationClient();

  client.on("error", (error) => loseListener(client, error));
  client.on("end", () =>
    loseListener(
      client,
      new MaisterError("EXECUTOR_UNAVAILABLE", "Peek listener ended"),
    ),
  );
  client.on("notification", (notification) => {
    if (hub.client === client) deliver(notification);
  });
  try {
    await client.connect();
    // Register first. Canonical ready reloads repair anything committed before LISTEN.
    await client.query(
      "LISTEN maister_run_peek; LISTEN maister_flow_question_prompt; LISTEN maister_run_inspector; LISTEN maister_run_graph",
    );
    const catalog = await client.query<{
      indexes: number;
      triggers: number;
      graph_triggers: number;
    }>(`SELECT
      (SELECT count(*)::int FROM pg_indexes WHERE schemaname='public' AND indexname=ANY(ARRAY['run_messages_peek_node_order_idx','run_messages_peek_run_order_idx','runs_peek_parent_launch_idx'])) AS indexes,
      (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D' AND tgname=ANY(ARRAY['runs_peek_hint','run_results_peek_hint','workspaces_peek_hint','execution_events_peek_hint','node_attempts_peek_hint','run_messages_peek_hint','run_sync_attempts_peek_hint','execution_events_inspector_wake'])) AS triggers,
      (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgenabled IN ('O','A')
        AND tgfoid = to_regprocedure('public.maister_run_graph_wake()')
        AND tgname=ANY(ARRAY['graph_runs_lifecycle','graph_runs_change','graph_attempts_lifecycle','graph_attempts_change','graph_gates_lifecycle','graph_gates_change','graph_waits_insert','graph_waits_delete','graph_waits_change'])) AS graph_triggers`);

    const provisioned = catalog.rows[0];

    if (
      provisioned?.indexes !== 3 ||
      provisioned.triggers !== 8 ||
      provisioned.graph_triggers !== 9
    )
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Peek database upgrade is incomplete",
        { details: { reason: "peek_catalog_missing" } },
      );
    hub.client = client;
    hub.unregister = registerDbShutdown(async () => {
      for (const subscriber of [...hub.subscribers]) subscriber.lost();
      await closeListener();
    });
    log.info({ subscribers: hub.subscribers.size }, "peek listener ready");
  } catch (cause) {
    await client.end();
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Peek change listener unavailable",
      { cause },
    );
  }
}

/** One autocommit LISTEN connection per process, shared until the last owner leaves. */
async function subscribeRunChanges(
  notify: Subscriber["notify"],
  lost: Subscriber["lost"],
): Promise<() => Promise<void>> {
  const subscriber = { notify, lost };

  hub.subscribers.add(subscriber);
  try {
    if (!hub.client) {
      if (!hub.starting)
        hub.starting = startListener().finally(() => {
          hub.starting = null;
        });
      await hub.starting;
    }
  } catch (error) {
    hub.subscribers.delete(subscriber);
    throw error;
  }
  let released = false;

  return async () => {
    if (released) return;
    released = true;
    hub.subscribers.delete(subscriber);
    if (hub.subscribers.size === 0) await closeListener();
  };
}

export function subscribePeekChanges(
  notify: (hint: PeekHint) => void,
  lost: Subscriber["lost"],
  options?: { inspector?: boolean; graph?: boolean },
): Promise<() => Promise<void>> {
  return subscribeRunChanges((change) => {
    if (
      change.kind === "peek" &&
      (change.hint.source !== "inspector" || options?.inspector) &&
      (change.hint.source !== "graph" || options?.graph)
    )
      notify(change.hint);
  }, lost);
}

/** These hints wake the waiter, which still checks the exact durable proof. */
export function subscribeFlowQuestionPromptChanges(
  runId: string,
  owners: Record<PromptHint["source"], string>,
  wake: () => void,
  lost: Subscriber["lost"],
): Promise<() => Promise<void>> {
  return subscribeRunChanges((change) => {
    if (change.hint.runId !== runId) return;
    if (change.kind === "flow-question-prompt") {
      if (change.hint.id === owners[change.hint.source]) wake();
    } else if (
      change.hint.source === "runs" ||
      change.hint.source === "node_attempts"
    ) {
      wake();
    }
  }, lost);
}
