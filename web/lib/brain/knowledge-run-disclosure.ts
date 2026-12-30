import "server-only";

import type { AnyColumn, SQL } from "drizzle-orm";
import type { SqlDatabase, SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { PersonalMemoryReference } from "@/lib/personal-memory/scratch-read-sources";

import { sql } from "drizzle-orm";
import pino from "pino";

import { authorizeScratchAmbientSources } from "./scratch-ambient-sources";
import { assertNativeWorkspaceMode } from "./knowledge-workspace-policy";
import { resolveKnowledgePrincipal } from "./knowledge-access";
import {
  canonicalKnowledgeRestrictions,
  lockKnowledgeReadConsumer,
  recordKnowledgeDisclosure,
} from "./knowledge-disclosure";
import {
  authorizeSourceRestrictions,
  restrictionsForKnowledgeAccess,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import { FINDINGS_CONTRACT } from "@/lib/run-results/findings-contract";
import { scratchRunVisibleSql } from "@/lib/scratch-runs/visibility-sql";
import {
  scratchPersonalMemorySources,
  scratchReadPersonalMemorySql,
} from "@/lib/personal-memory/scratch-read-sources";

export type KnowledgeRecipient = Exclude<
  KnowledgePrincipal,
  { kind: "execution" }
>;

type RunDisclosureGate = (
  restrictions: readonly KnowledgeAccessRestriction[],
  personalSources: readonly PersonalMemoryReference[],
) => Promise<void>;

const log = pino({
  name: "knowledge-run-disclosure",
  level: process.env.LOG_LEVEL ?? "info",
});

export function runHasPrivateMemorySql(
  runIdRef: AnyColumn | ReturnType<typeof sql>,
): ReturnType<typeof sql<boolean>> {
  return sql<boolean>`EXISTS (SELECT 1 FROM agent_memory_injections memory
    WHERE memory.run_id=${runIdRef} AND memory.application_state <> 'retired')`;
}

export function runKnowledgeEnrolledSql(
  knowledgeAccessRef: AnyColumn | ReturnType<typeof sql>,
  resultContractRef: AnyColumn | ReturnType<typeof sql>,
): ReturnType<typeof sql<boolean>> {
  return sql<boolean>`COALESCE(${knowledgeAccessRef} IS NOT NULL OR ${resultContractRef}->>'nativeContract'=${FINDINGS_CONTRACT}, false)`;
}

/** These Runs can have restricted sources even when their own capture is empty. */
function runNeedsSourceWalkSql(id: AnyColumn | SQL): SQL<boolean> {
  return sql<boolean>`(${runHasPrivateMemorySql(id)} OR EXISTS (
    SELECT 1 FROM scratch_runs followup WHERE followup.run_id=${id}
      AND (followup.product_source IS NOT NULL OR followup.ambient_sources IS NOT NULL
        OR followup.branch_source_run_id IS NOT NULL OR followup.personal_memory_protected_at IS NOT NULL
        OR ${scratchReadPersonalMemorySql(sql`followup.created_by_user_id`, sql`followup.run_id`)}))
    OR EXISTS (
      SELECT 1 FROM runs lineage_run WHERE lineage_run.id=${id}
        AND (lineage_run.agent_conversation_id IS NOT NULL
          OR lineage_run.execution_witness->>'predecessorRunId' IS NOT NULL)))`;
}

export function runDisclosureGovernedSql(refs: {
  id: AnyColumn | ReturnType<typeof sql>;
  knowledgeAccess: AnyColumn | ReturnType<typeof sql>;
  resultContract: AnyColumn | ReturnType<typeof sql>;
}): ReturnType<typeof sql<boolean>> {
  return sql<boolean>`(${runKnowledgeEnrolledSql(refs.knowledgeAccess, refs.resultContract)}
    OR ${runNeedsSourceWalkSql(refs.id)})`;
}

async function vaultRunRestrictions(
  tx: SqlTransaction,
  runId: unknown,
  projectId: unknown,
): Promise<unknown[]> {
  if (typeof runId !== "string" || typeof projectId !== "string")
    throw unavailableKnowledgeReference();
  const rows = (
    await tx.execute(sql`
    SELECT tree->'references' AS refs FROM agent_memory_injections
    WHERE run_id=${runId} AND application_state <> 'retired'
  `)
  ).rows;

  return [
    { kind: "project_context", projectId },
    ...rows.flatMap(({ refs }) => (Array.isArray(refs) ? refs : [])),
  ];
}

function scratchSourceViewerSql(
  recipient: KnowledgePrincipal | undefined,
): string | SQL | null {
  if (!recipient || recipient.kind === "execution") return null;
  if (recipient.kind === "user") return recipient.userId;

  return sql`(SELECT owner_user_id FROM project_tokens
    WHERE id = ${recipient.tokenId}
      AND token_kind IN ('user', 'librarian', 'space_librarian')
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
      ${recipient.kind === "personal_read" ? sql`AND owner_user_id = ${recipient.userId}` : sql.empty()})`;
}

/** Authorize a bounded execution page in one read transaction; no per-run payload query is needed. */
export async function authorizeRunsKnowledgeDisclosure(
  tx: SqlTransaction,
  recipient: KnowledgePrincipal | undefined,
  runIds: readonly string[],
  options?: { noWait?: true; beforeCapture?: RunDisclosureGate },
): Promise<readonly KnowledgeAccessRestriction[]> {
  if (recipient?.kind === "execution")
    throw new MaisterError(
      "UNAUTHORIZED",
      "Execution settlement inspection cannot authorize outward disclosure; identify a current receiving user or token",
    );

  return inspectRunSources(tx, recipient, runIds, options);
}

/** Settlement can inspect sources but cannot serve their contents to an external caller. */
export async function inspectExecutionResultSources(
  tx: SqlTransaction,
  principal: KnowledgePrincipal,
  sourceRunIds: readonly string[],
): Promise<readonly KnowledgeAccessRestriction[]> {
  if (principal.kind !== "execution") throw unavailableKnowledgeReference();

  // Include private sources on the executing Run before enrolling a legacy
  // consumer. Enrolled Runs subsequently rely on the captured union.
  return inspectRunSources(tx, principal, [principal.runId, ...sourceRunIds]);
}

async function inspectRunSources(
  tx: SqlTransaction,
  recipient: KnowledgePrincipal | undefined,
  runIds: readonly string[],
  options?: { noWait?: true; beforeCapture?: RunDisclosureGate },
): Promise<readonly KnowledgeAccessRestriction[]> {
  const ids = [...new Set(runIds)].sort();

  if (!ids.length) return [];
  if (ids.length > 256) throw unavailableKnowledgeReference();
  const predicate = sql`id IN (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;
  // Classification precedes locks so an enrolled parent is always locked before its children.
  const classifications = (
    await tx.execute(
      sql`WITH RECURSIVE product_sources(id, lineage, refused) AS (
        SELECT id, ARRAY[id], false FROM runs WHERE ${predicate} AND agent_conversation_id IS NULL
        UNION ALL
        SELECT COALESCE(source.id, ''), walk.lineage || COALESCE(source.id, ''),
          source.id IS NULL OR source.id = ANY(walk.lineage) OR cardinality(walk.lineage) >= 64
        FROM product_sources walk
        JOIN runs walk_run ON walk_run.id=walk.id
        LEFT JOIN scratch_runs followup ON followup.run_id=walk.id
        CROSS JOIN LATERAL (
          SELECT followup.branch_source_run_id AS id WHERE followup.branch_source_run_id IS NOT NULL
          UNION ALL
          SELECT (SELECT result.run_id FROM product_artifact_revisions result
            WHERE result.id=followup.product_source->>'revisionId'
              AND result.run_id=followup.product_source->>'runId' AND result.content_digest=followup.product_source->>'digest'
              AND result.artifact_id IS NOT NULL) WHERE followup.product_source IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM scratch_runs parent WHERE parent.run_id=followup.branch_source_run_id
              AND parent.product_source=followup.product_source)
          UNION ALL
          SELECT walk_run.execution_witness->>'predecessorRunId' AS id
            WHERE walk_run.execution_witness->>'predecessorRunId' IS NOT NULL
        ) input
        LEFT JOIN runs source ON source.id=input.id AND source.project_id=walk_run.project_id
          AND source.agent_conversation_id IS NULL
        WHERE NOT walk.refused
      ), classified_sources AS (
        SELECT id, bool_or(refused) AS refused,
          bool_or(cardinality(lineage) > 1) AS is_source
        FROM product_sources
        GROUP BY id
      )
      SELECT source.refused, source.is_source, runs.id, runs.project_id,
        ${runKnowledgeEnrolledSql(sql`runs.knowledge_access`, sql`runs.result_contract`)} AS enrolled,
        ${runHasPrivateMemorySql(sql`runs.id`)} AS has_vault,
        source_scratch.ambient_sources AS scratch_sources,
        source_scratch.run_id AS scratch_id,
        (${scratchRunVisibleSql(scratchSourceViewerSql(recipient), { scratchRuns: "source_scratch" })} IS NOT TRUE) AS scratch_source_refused
        FROM classified_sources source LEFT JOIN runs ON runs.id=source.id
        LEFT JOIN scratch_runs source_scratch ON source_scratch.run_id=source.id`,
    )
  ).rows;

  const classified = new Set(classifications.map((row) => row.id));

  if (
    classifications.some((row) => row.refused || row.scratch_source_refused) ||
    classifications.length > 256 ||
    ids.some((id) => !classified.has(id))
  ) {
    log.debug(
      {
        surface: "knowledge",
        predicate: "shared_run_lineage",
        recipientKind: recipient?.kind,
      },
      "[FIX:scratch-source-disclosure] retained source unavailable",
    );
    throw unavailableKnowledgeReference();
  }
  const scratchIds = classifications.flatMap((row) =>
    typeof row.scratch_id === "string" ? [row.scratch_id] : [],
  );
  const initiallyGoverned = classifications.some(
    (row) =>
      row.enrolled === true ||
      row.has_vault === true ||
      row.scratch_sources != null,
  );
  let consumer =
    recipient && recipient.kind !== "execution" && initiallyGoverned
      ? await lockKnowledgeReadConsumer(tx, recipient)
      : null;
  let locked = classifications;

  if (scratchIds.length) {
    // A first tool disclosure holds the Run lock until its source receipts commit.
    // Re-read live captures and the audience after waiting for that writer.
    const list = sql.join(
      scratchIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const nowait = options?.noWait ? sql` NOWAIT` : sql.empty();

    await tx.execute(
      sql`SELECT id FROM runs WHERE id IN (${list}) ORDER BY id FOR SHARE${nowait}`,
    );
    const current = (
      await tx.execute(sql`
      SELECT r.id,${runKnowledgeEnrolledSql(sql`r.knowledge_access`, sql`r.result_contract`)} AS enrolled,
        ${runHasPrivateMemorySql(sql`r.id`)} AS has_vault,s.ambient_sources AS scratch_sources,
        CASE WHEN ${scratchReadPersonalMemorySql(sql`s.created_by_user_id`, sql`s.run_id`)}
          THEN s.created_by_user_id END AS personal_owner,
        ${scratchRunVisibleSql(scratchSourceViewerSql(recipient), { runs: "r", scratchRuns: "s" })} AS visible
      FROM scratch_runs s JOIN runs r ON r.id=s.run_id WHERE s.run_id IN (${list}) ORDER BY s.run_id FOR SHARE OF s${nowait}
    `)
    ).rows;

    if (current.length !== scratchIds.length)
      throw unavailableKnowledgeReference();
    const byId = new Map(current.map((row) => [row.id, row]));

    locked = classifications.map((row) => ({ ...row, ...byId.get(row.id) }));
    if (
      locked.some(
        (row) => row.scratch_id && row.visible !== true,
      )
    )
      throw unavailableKnowledgeReference();
  }
  const governed = locked
    .filter((row) => row.enrolled === true)
    .map((row) => row.id);
  const privateRuns = locked.filter(
    (row) =>
      row.has_vault === true &&
      (row.enrolled !== true || row.scratch_id != null),
  );
  const scratchRuns = locked.filter((row) => row.scratch_sources != null);
  const personalRuns = locked.filter(
    (row) => typeof row.personal_owner === "string",
  );

  if (
    !governed.length &&
    !privateRuns.length &&
    !scratchRuns.length &&
    !personalRuns.length
  ) {
    await options?.beforeCapture?.([], []);

    return [];
  }
  if (!recipient)
    throw new MaisterError(
      "CONFIG",
      "Native execution material requires a current receiving principal",
      { details: { reason: "native_recipient_required" } },
    );
  if (!initiallyGoverned && recipient.kind !== "execution")
    consumer = await lockKnowledgeReadConsumer(tx, recipient);
  const rows =
    governed.length === 0
      ? []
      : (
          await tx.execute(
            sql`SELECT knowledge_access,workspace_mode FROM runs WHERE id IN (${sql.join(
              governed.map((id) => sql`${id}`),
              sql`, `,
            )}) ORDER BY id FOR SHARE${options?.noWait ? sql` NOWAIT` : sql.empty()}`,
          )
        ).rows;

  if (rows.length !== governed.length) throw unavailableKnowledgeReference();
  const identity = await resolveKnowledgePrincipal(
    tx,
    recipient,
    "knowledge:read",
  );
  const baseline = await authorizeSourceRestrictions(
    tx,
    recipient,
    consumer?.capture.restrictions ?? [],
  );
  const disclosed: KnowledgeAccessRestriction[] = [];
  let sourceChecks = 0;

  const personalSources: PersonalMemoryReference[] = [];

  for (const row of personalRuns) {
    // Only a direct owner read can consume private Scratch history. A shared consumer
    // cannot retain these exact personal revisions in its native source envelope.
    if (
      row.is_source ||
      identity.kind !== "user" ||
      identity.user.id !== row.personal_owner ||
      identity.boundProjectId !== null ||
      consumer !== null
    )
      throw unavailableKnowledgeReference();
    const sources = await scratchPersonalMemorySources(
      tx,
      identity.user.id,
      String(row.id),
    );

    personalSources.push(...sources.references);
    const access = await authorizeSourceRestrictions(
      tx,
      recipient,
      sources.restrictions,
      baseline,
    );

    sourceChecks += access.visited.length;
    disclosed.push(...restrictionsForKnowledgeAccess(access));
  }

  for (const row of scratchRuns) {
    const access = await authorizeScratchAmbientSources(
      tx,
      recipient,
      row.scratch_sources,
      baseline,
    );

    sourceChecks += access.visited.length;
    disclosed.push(...restrictionsForKnowledgeAccess(access));
  }

  for (const row of privateRuns) {
    const access = await authorizeSourceRestrictions(
      tx,
      recipient,
      await vaultRunRestrictions(tx, row.id, row.project_id),
      baseline,
    );

    sourceChecks += access.visited.length;
    disclosed.push(...restrictionsForKnowledgeAccess(access));
  }

  for (const row of rows) {
    assertNativeWorkspaceMode(row.workspace_mode);
    const capture = knowledgeAccessCaptureSchema.safeParse(
      row.knowledge_access,
    );

    if (!capture.success || capture.data.state !== "complete")
      throw unavailableKnowledgeReference();
    const access = await authorizeSourceRestrictions(
      tx,
      recipient,
      capture.data.restrictions,
      baseline,
    );

    sourceChecks += access.visited.length;
    disclosed.push(...restrictionsForKnowledgeAccess(access));
  }
  const restrictions = canonicalKnowledgeRestrictions(disclosed);

  await options?.beforeCapture?.(restrictions, personalSources);
  await recordKnowledgeDisclosure(tx, consumer, restrictions);
  log.debug(
    {
      runCount: governed.length + privateRuns.length,
      recipientKind: recipient.kind,
      sourceChecks,
    },
    "[FIX:P09] execution source authority checked before derived disclosure",
  );

  return restrictions;
}

/**
 * Batched list-page disclosure filter: ungoverned runs pass without requiring
 * `knowledge:read`, while governed / vault / scratch-memory runs are checked
 * individually so one restricted run redacts only itself instead of aborting
 * the entire page.
 */
export async function filterDisclosableRunIds(
  db: SqlDatabase,
  recipient: KnowledgeRecipient | undefined,
  runIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(runIds)].sort();

  if (!ids.length) return new Set();

  return db.transaction(async (tx) => {
    const readable = new Set<string>();
    const governed: string[] = [];

    for (let offset = 0; offset < ids.length; offset += 256) {
      const page = ids.slice(offset, offset + 256);
      const { rows } = await tx.execute(sql`SELECT r.id,
        ${runDisclosureGovernedSql({
          id: sql`r.id`,
          knowledgeAccess: sql`r.knowledge_access`,
          resultContract: sql`r.result_contract`,
        })} AS governed
        FROM runs r
        WHERE r.agent_conversation_id IS NULL AND r.id IN (${sql.join(
          page.map((id) => sql`${id}`),
          sql`, `,
        )})`);

      for (const row of rows as Array<{ id: string; governed: boolean }>) {
        if (row.governed) governed.push(row.id);
        else readable.add(row.id);
      }
    }

    if (governed.length > 0 && recipient) {
      for (const id of governed) {
        try {
          await authorizeRunsKnowledgeDisclosure(tx, recipient, [id]);
          readable.add(id);
        } catch (error) {
          if (
            !isRunKnowledgeUnavailable(error) &&
            !(isMaisterError(error) && error.code === "UNAUTHORIZED")
          ) {
            throw error;
          }
        }
      }
    }

    return readable;
  });
}

/** Select authorized native Inbox rows without disclosing denied prompts or counts; legacy rows stay at their caller's project gate. */
export async function readableKnowledgeRunIds(
  db: SqlDatabase,
  recipient: KnowledgeRecipient | undefined,
  runIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(runIds)].sort();

  if (!ids.length || !recipient) return new Set();

  return db.transaction(async (tx) => {
    const consumer = await lockKnowledgeReadConsumer(tx, recipient);

    await resolveKnowledgePrincipal(tx, recipient, "knowledge:read");
    const baseline = await authorizeSourceRestrictions(
      tx,
      recipient,
      consumer?.capture.restrictions ?? [],
    );
    const readable = new Set<string>();
    const disclosed: KnowledgeAccessRestriction[] = [];

    for (let offset = 0; offset < ids.length; offset += 256) {
      const page = ids.slice(offset, offset + 256);
      const rows = (
        await tx.execute(sql`SELECT id,knowledge_access,workspace_mode,
        ${runNeedsSourceWalkSql(sql`runs.id`)} AS needs_source_walk FROM runs
        WHERE agent_conversation_id IS NULL AND id IN (${sql.join(
          page.map((id) => sql`${id}`),
          sql`, `,
        )}) ORDER BY id FOR SHARE`)
      ).rows;

      for (const row of rows) {
        if (row.needs_source_walk && typeof row.id === "string") {
          try {
            await authorizeRunsKnowledgeDisclosure(tx, recipient, [row.id]);
            readable.add(row.id);
          } catch (error) {
            if (!isRunKnowledgeUnavailable(error)) throw error;
          }
          continue;
        }
        if (row.workspace_mode === "shared") continue;
        const capture = knowledgeAccessCaptureSchema.safeParse(
          row.knowledge_access,
        );

        if (!capture.success || capture.data.state !== "complete") continue;
        try {
          const access = await authorizeSourceRestrictions(
            tx,
            recipient,
            capture.data.restrictions,
            baseline,
          );

          readable.add(String(row.id));
          if (consumer)
            disclosed.push(...restrictionsForKnowledgeAccess(access));
        } catch (error) {
          if (
            !isRunKnowledgeUnavailable(error) ||
            error.details?.reason !== "knowledge_reference_unavailable"
          )
            throw error;
          log.debug(
            {
              runId: row.id,
              recipientKind: recipient.kind,
              reason: error.details?.reason,
            },
            "source-denied execution excluded from Inbox content",
          );
        }
      }
    }
    await recordKnowledgeDisclosure(tx, consumer, disclosed);

    return readable;
  });
}

/** Authorize the receiving principal and retain the source union before derived bytes leave one run. */
export async function authorizeRunKnowledgeDisclosure(
  tx: SqlTransaction,
  recipient: KnowledgePrincipal,
  runId: string,
  beforeCapture?: RunDisclosureGate,
): Promise<readonly KnowledgeAccessRestriction[]> {
  return authorizeRunsKnowledgeDisclosure(tx, recipient, [runId], {
    beforeCapture,
  });
}

/** Recheck a whole outward page without issuing one transaction per run. */
export async function assertRunsKnowledgeDisclosure(
  db: SqlDatabase,
  recipient: KnowledgeRecipient | undefined,
  runIds: readonly string[],
): Promise<void> {
  if (!runIds.length) return;
  await db.transaction((tx) =>
    authorizeRunsKnowledgeDisclosure(tx, recipient, runIds),
  );
}

/** Use the same guard at HTTP/RSC boundaries and again before delayed/streamed content is emitted. */
export async function assertRunKnowledgeDisclosure(
  db: SqlDatabase,
  recipient: KnowledgeRecipient | undefined,
  runId: string,
): Promise<void> {
  await assertRunsKnowledgeDisclosure(db, recipient, [runId]);
}

/** Source unavailability has one safe response class without exposing the missing source's identity. */
export function isRunKnowledgeUnavailable(
  error: unknown,
): error is MaisterError {
  return (
    isMaisterError(error) &&
    error.code === "PRECONDITION" &&
    [
      "knowledge_reference_unavailable",
      "knowledge_capture_profile_required",
      "knowledge_capture_limit",
      "knowledge_reference_budget_exceeded",
      "native_shared_workspace_unsupported",
    ].includes(String(error.details?.reason))
  );
}

async function cancelUnservedContent(
  owner: Pick<ReadableStream<Uint8Array>, "cancel">,
  error: unknown,
): Promise<never> {
  try {
    await owner.cancel(error);
  } catch (cleanupError) {
    throw new MaisterError(
      "CRASH",
      "Source-controlled content could not release its upstream after disclosure refusal",
      {
        cause: new AggregateError(
          [error, cleanupError],
          "Disclosure and content cancellation failed",
        ),
        details: { reason: "knowledge_disclosure_cleanup_failed" },
      },
    );
  }
  throw error;
}

/** Recheck source and caller-supplied content authority before releasing delayed bytes. */
export async function protectRunKnowledgeStream(
  db: SqlDatabase,
  recipient: KnowledgeRecipient,
  runId: string,
  body: ReadableStream<Uint8Array>,
  authorizeContent?: () => Promise<void>,
): Promise<ReadableStream<Uint8Array>> {
  let governed: boolean;
  const authorize = async (): Promise<void> => {
    if (governed) await assertRunKnowledgeDisclosure(db, recipient, runId);
    await authorizeContent?.();
  };

  try {
    const [run] = (
      await db.execute(sql`
        SELECT runs.run_kind='scratch' OR ${runDisclosureGovernedSql({
          id: sql`runs.id`,
          knowledgeAccess: sql`runs.knowledge_access`,
          resultContract: sql`runs.result_contract`,
        })} AS governed FROM runs WHERE id=${runId} AND agent_conversation_id IS NULL
      `)
    ).rows;

    if (!run) throw unavailableKnowledgeReference();
    governed = run.governed === true;
    await authorize();
  } catch (error) {
    return cancelUnservedContent(body, error);
  }
  if (!governed && !authorizeContent) return body;
  const reader = body.getReader();
  let cancelled = false;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (cancelled) return;
        try {
          const chunk = await reader.read();

          if (cancelled) return;
          if (chunk.done) {
            reader.releaseLock();
            controller.close();

            return;
          }
          await authorize();
          if (!cancelled) controller.enqueue(chunk.value);
        } catch (error) {
          if (cancelled) return;
          cancelled = true;
          try {
            await cancelUnservedContent(reader, error);
          } finally {
            reader.releaseLock();
          }
        }
      },
      async cancel(reason: unknown) {
        cancelled = true;
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );
}
