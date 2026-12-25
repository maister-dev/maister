import "server-only";

import type {
  KnowledgeAccessCapture,
  KnowledgeAccessRestriction,
  Owner,
} from "@/lib/company/types";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { KnowledgeTransaction } from "./knowledge-access";

import { sql } from "drizzle-orm";
import pino from "pino";

import { assertNativeWorkspaceMode } from "./knowledge-workspace-policy";
import { knowledgeWriteLockSql } from "./knowledge-write-lock";
import { lockCurrentNativeKnowledgeToken } from "./knowledge-token-lock";
import { lockScratchKnowledgeContext } from "@/lib/scratch-runs/knowledge-credential";
import {
  knowledgeAccessCaptureSchema,
  knowledgeRestrictionsSchema,
} from "@/lib/company/types";
import { contentDigest } from "@/lib/evaluations/digest";
import { MaisterError } from "@/lib/errors";
import { pgErrorOf } from "@/lib/db/pg-error";
import { captureInstallationProjects } from "@/lib/agents/installation-source-capture";
import { lockLibrarianKnowledgeContext } from "@/lib/librarian/knowledge-authority";
import { parseBoundRunId } from "@/lib/tokens/bound-run-id";

const log = pino({
  name: "brain:knowledge-disclosure",
  level: process.env.LOG_LEVEL ?? "info",
});

export type KnowledgeReadConsumer = Readonly<
  | { runId: string; capture: KnowledgeAccessCapture }
  | { runId: null; librarianTurnId: string; capture: KnowledgeAccessCapture }
> | null;

export function canonicalKnowledgeRestrictions(
  restrictions: readonly KnowledgeAccessRestriction[],
): KnowledgeAccessRestriction[] {
  const entries = new Map(
    restrictions.map((entry) => [contentDigest(entry), entry]),
  );

  return [...entries.keys()].sort().map((key) => entries.get(key)!);
}

export function fitsKnowledgeCapture(
  restrictions: readonly KnowledgeAccessRestriction[],
): boolean {
  return (
    knowledgeRestrictionsSchema.safeParse(restrictions).success &&
    Buffer.byteLength(JSON.stringify(restrictions), "utf8") <= 65536
  );
}

/** Destination ownership already supplies its own read gate; narrower record/source dependencies remain. */
export function additionalKnowledgeRestrictions(
  owner: Owner,
  restrictions: readonly KnowledgeAccessRestriction[],
): KnowledgeAccessRestriction[] {
  const destination = contentDigest(owner);

  const retained = canonicalKnowledgeRestrictions(
    restrictions.filter(
      (restriction) => contentDigest(restriction) !== destination,
    ),
  );

  if (!fitsKnowledgeCapture(retained))
    throw new MaisterError(
      "PRECONDITION",
      "Inherited knowledge source access exceeds its bounded contract",
      { details: { reason: "knowledge_capture_limit" } },
    );

  return retained;
}

/** Keep recursive source authorization interpreted for this transaction. */
export async function configureKnowledgeReadExecution(
  tx: KnowledgeTransaction,
  principalKind: KnowledgePrincipal["kind"],
): Promise<void> {
  // Fresh/small policy tables can overestimate recursive work and spend seconds
  // compiling authorization branches while holding the consumer Run lock.
  // Ordered iterative HNSW scans can fill the authorized candidate window
  // beyond the first ef_search batch on a hybrid read.
  await tx.execute(
    sql`SELECT set_config('jit', 'off', true), set_config('hnsw.iterative_scan', 'strict_order', true)`,
  );
  log.debug(
    { principalKind, queryExecutionPolicy: "interpreted" },
    "native knowledge admission avoids policy JIT compilation",
  );
}

/** Lock the consumer before record/grant reads; concurrent tools cannot upgrade shared run locks. */
export async function lockKnowledgeReadConsumer(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
): Promise<KnowledgeReadConsumer> {
  await configureKnowledgeReadExecution(tx, principal.kind);
  if (principal.kind === "user" || principal.kind === "personal_read")
    return null;
  if (principal.kind === "librarian_read") {
    const { turnId, capture } = await lockLibrarianKnowledgeContext(
      tx,
      principal.tokenId,
      "knowledge:read",
    );

    return { runId: null, librarianTurnId: turnId, capture };
  }
  if (principal.kind === "scratch_read") {
    const { run_id: runId } = await lockScratchKnowledgeContext(
      tx,
      principal.tokenId,
    );

    await tx.execute(sql`
      UPDATE runs SET knowledge_access='{"schemaVersion":2,"state":"complete","generation":1,"restrictions":[]}'::jsonb
      WHERE id=${runId} AND knowledge_access IS NULL
    `);

    return lockRunKnowledgeReadConsumer(tx, runId);
  }
  if (principal.kind === "execution")
    return lockRunKnowledgeReadConsumer(tx, principal.runId);
  const token = await lockCurrentNativeKnowledgeToken(tx, principal.tokenId);

  if (token.token_kind === "user") return null;
  if (
    token.token_kind !== "agent" &&
    !(
      token.token_kind === "project" &&
      String(token.name).startsWith("orchestrator-run:")
    )
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "This token cannot consume shared native knowledge",
    );
  const runId = parseBoundRunId(String(token.name));

  return lockRunKnowledgeReadConsumer(tx, runId);
}

async function lockRunKnowledgeReadConsumer(
  tx: KnowledgeTransaction,
  runId: string | null,
): Promise<KnowledgeReadConsumer> {
  const run =
    runId === null
      ? undefined
      : (
          await tx.execute(
            sql`SELECT knowledge_access,workspace_mode FROM runs WHERE id=${runId} AND status IN ('Pending','Running','NeedsInput','NeedsInputIdle','WaitingOnChildren','Review') FOR NO KEY UPDATE`,
          )
        ).rows[0];
  const capture = knowledgeAccessCaptureSchema.safeParse(run?.knowledge_access);

  if (
    runId === null ||
    !run ||
    !capture.success ||
    capture.data.state !== "complete"
  )
    throw new MaisterError(
      "PRECONDITION",
      "Native knowledge requires a compatible server-owned source capture profile",
      { details: { reason: "knowledge_capture_profile_required" } },
    );

  assertNativeWorkspaceMode(run.workspace_mode);

  return { runId, capture: capture.data };
}

/** Cross-owner source graphs can cycle. Serialize bounded native writes before taking any record locks. */
export async function lockKnowledgeWriteConsumer(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
): Promise<KnowledgeReadConsumer> {
  if (
    principal.kind === "execution" ||
    principal.kind === "librarian_read" ||
    principal.kind === "scratch_read" ||
    principal.kind === "personal_read"
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Read-only knowledge access cannot authorize knowledge writes",
    );
  const consumer = await lockKnowledgeReadConsumer(tx, principal);

  try {
    await tx.execute(sql`SELECT ${knowledgeWriteLockSql()}`);
  } catch (error) {
    if (pgErrorOf(error)?.code === "55P03") {
      log.warn(
        {
          principalKind: principal.kind,
          runId: consumer?.runId,
          reason: "knowledge_write_busy",
        },
        "native knowledge write admission exhausted its lock bound",
      );
      throw new MaisterError(
        "CONFLICT",
        "Another knowledge update is in progress; retry the same delivery after inspecting current state",
        { details: { reason: "knowledge_write_busy" } },
      );
    }
    throw error;
  }
  log.debug(
    { principalKind: principal.kind, runId: consumer?.runId },
    "native knowledge write admitted before source record locks",
  );

  return consumer;
}

/** Disclosure commits its complete restriction union before any bytes leave the service. */
export async function recordKnowledgeDisclosure(
  tx: KnowledgeTransaction,
  consumer: KnowledgeReadConsumer,
  restrictions: readonly KnowledgeAccessRestriction[],
): Promise<void> {
  if (consumer === null || restrictions.length === 0) return;
  const [row] = (
    await tx.execute(
      consumer.runId === null
        ? sql`SELECT knowledge_access FROM librarian_turns WHERE id=${consumer.librarianTurnId} FOR NO KEY UPDATE`
        : sql`SELECT knowledge_access FROM runs WHERE id=${consumer.runId} FOR NO KEY UPDATE`,
    )
  ).rows;
  const current = knowledgeAccessCaptureSchema.safeParse(
    row?.knowledge_access === null && consumer.runId === null
      ? consumer.capture
      : row?.knowledge_access,
  );

  if (!current.success || current.data.state !== "complete")
    throw new MaisterError(
      "PRECONDITION",
      "Native knowledge source capture changed during disclosure",
      { details: { reason: "knowledge_capture_profile_required" } },
    );
  if (current.data.generation !== consumer.capture.generation)
    log.debug(
      {
        runId: consumer.runId,
        previousGeneration: consumer.capture.generation,
        generation: current.data.generation,
      },
      "native knowledge disclosure merges the current capture",
    );
  const installation =
    consumer.runId === null
      ? null
      : await tx.execute(
          sql`SELECT 1 FROM agent_installation_run_authorities WHERE run_id=${consumer.runId}`,
        );

  if (consumer.runId !== null && installation?.rows.length) {
    const projects: string[] = [];

    for (const source of restrictions) {
      if (
        source.kind === "project" ||
        source.kind === "project_context" ||
        source.kind === "project_visibility" ||
        source.kind === "agent_memory"
      )
        projects.push(source.projectId);
      if (source.kind === "agent_vault_revision_v1") {
        const result =
          await tx.execute(sql`SELECT source_project_ids FROM agent_memory_revisions
          WHERE (vault_id,note_id,id)=(${source.vaultId},${source.noteId},${source.revisionId})`);
        const ids = result.rows[0]?.source_project_ids;

        if (
          !Array.isArray(ids) ||
          ids.some((id: unknown) => typeof id !== "string")
        )
          throw new MaisterError(
            "PRECONDITION",
            "Installation vault source capture is incomplete",
          );
        projects.push(...(ids as string[]));
      }
    }
    await captureInstallationProjects(tx, consumer.runId, projects);
  }
  const combined = canonicalKnowledgeRestrictions([
    ...current.data.restrictions,
    ...restrictions,
  ]);

  if (!fitsKnowledgeCapture(combined))
    throw new MaisterError(
      "PRECONDITION",
      "Native knowledge source capture reached its bound; narrow the requested work",
      { details: { reason: "knowledge_capture_limit" } },
    );
  if (contentDigest(combined) === contentDigest(current.data.restrictions))
    return;
  if (current.data.generation === 2147483647)
    throw new MaisterError(
      "PRECONDITION",
      "Native knowledge capture generation is exhausted",
    );
  const capture: KnowledgeAccessCapture = {
    ...current.data,
    schemaVersion: combined.some(
      ({ kind }) => kind === "agent_vault_revision_v1",
    )
      ? 2
      : current.data.schemaVersion,
    generation: current.data.generation + 1,
    restrictions: combined,
  };

  const contents = JSON.stringify(capture);

  await tx.execute(
    consumer.runId === null
      ? sql`UPDATE librarian_turns SET knowledge_access=${contents}::jsonb WHERE id=${consumer.librarianTurnId}`
      : sql`UPDATE runs SET knowledge_access=${contents}::jsonb WHERE id=${consumer.runId}`,
  );
}
