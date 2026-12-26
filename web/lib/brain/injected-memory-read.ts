import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { SqlDatabase, SqlTransaction } from "@/lib/db/sql-types";
import type {
  AmbientReturnedItem,
  AmbientScope,
  AmbientStatusBadge,
} from "./ambient-context";
import type {
  BrainRetrievalMode,
  BrainSnapshotReturnedItem,
  BrainSnapshotSurface,
  BrainSourceRef,
} from "./schema";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { isBrainSchemaApplied } from "./guard";
import {
  authorizeKnowledge,
  knowledgeOwner,
  resolveKnowledgePrincipal,
} from "./knowledge-access";
import { configureKnowledgeReadExecution } from "./knowledge-disclosure";
import { knowledgeRevisionReadPolicyCte } from "./knowledge-query-policy";
import { authorizeSourceRestrictions } from "./knowledge-restrictions";

import { escapeMemoryProtocolMarkers } from "@/lib/agent-memory-vault/protocol";
import { companyExecutionSnapshotSchema } from "@/lib/agents/company-execution-types";
import { projectRolesForActions } from "@/lib/authz";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { personalMemoryDependenciesReadable } from "@/lib/personal-memory/dependencies";
import { unavailablePeekRun } from "@/lib/runs/peek-read-model";
import { scratchRunVisibleSql } from "@/lib/scratch-runs/visibility-sql";
import { authorizeDiscussionAccessInTx } from "@/lib/spaces/discussion-access";
import { postgresTextSchema } from "@/lib/text-schema";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "brain:injected-memory-read",
  level: process.env.LOG_LEVEL ?? "info",
});

export type InjectedMemoryScope = AmbientScope;
export type InjectedMemoryStatusBadge = AmbientStatusBadge;

export type InjectedMemoryMaskedItem = Readonly<{
  itemKey: string;
  scope: InjectedMemoryScope;
  masked: true;
  maskReason: string;
  canMarkStale: false;
  canEdit: false;
  canForget: false;
  canDismiss: false;
}>;

export type InjectedMemoryVisibleItem = Readonly<{
  itemKey: string;
  scope: InjectedMemoryScope;
  masked: false;
  title: string;
  excerpt: string;
  capturedText?: false;
  statusBadge: InjectedMemoryStatusBadge | null;
  sourceHref: string | null;
  recordId: string | null;
  recordRevision: number | null;
  canMarkStale: boolean;
  canEdit: boolean;
  canForget: boolean;
  canDismiss: boolean;
}>;

export type InjectedMemoryItem =
  InjectedMemoryMaskedItem | InjectedMemoryVisibleItem;

export type InjectedMemoryBlock = Readonly<{
  evidenceKind: "ambient" | "explicit_lookup" | "vault_manifest";
  originalMessageUnrecorded?: true;
  snapshotId: string;
  surface: BrainSnapshotSurface;
  nodeAttemptId: string | null;
  retrievalMode: BrainRetrievalMode;
  totalFacts: number;
  renderedChars: number;
  scopeCounts: Readonly<Record<InjectedMemoryScope, number>>;
  items: readonly InjectedMemoryItem[];
}>;

export type RunMemoryContextResponse = Readonly<{
  runId: string;
  blocks: readonly InjectedMemoryBlock[];
  agentMemoryHash: string | null;
}>;

export const snapshotFeedbackInputSchema = z
  .object({
    itemKey: postgresTextSchema.min(1).max(256),
    action: z.enum(["dismiss", "useful"]),
  })
  .strict();

export type SnapshotFeedbackInput = z.infer<typeof snapshotFeedbackInputSchema>;

export type SnapshotFeedbackResponse = Readonly<{
  snapshotId: string;
  itemKey: string;
  action: "dismiss" | "useful";
}>;

export type InjectedMemoryTarget =
  | Readonly<{ kind: "run"; runId: string }>
  | Readonly<{ kind: "snapshots"; snapshotIds: readonly string[] }>
  | Readonly<{ kind: "librarian_turns"; turnIds: readonly string[] }>
  | Readonly<{ kind: "space_turns"; turnIds: readonly string[] }>
  | Readonly<{
      kind: "scratch_messages";
      runId: string;
      messageIds: readonly string[];
    }>
  | Readonly<{
      kind: "node_attempts";
      runId: string;
      attemptIds: readonly string[];
    }>;

type ReadDb = SqlDatabase | SqlTransaction;

interface NormalizedSnapshotItem {
  readonly scope: InjectedMemoryScope;
  readonly tier: "owned" | "indexed" | "personal" | "vault";
  readonly capturedRevision?: number;
  readonly legacy?: true;
  readonly manifestEntry?: "index" | "path";
  readonly itemKey: string;
  readonly recordId: string | null;
  readonly chunkId: string | null;
  readonly pointer: BrainSourceRef | null;
  readonly vaultId: string | null;
  readonly noteId: string | null;
  readonly revisionId: string | null;
  readonly fallbackTitle: string;
  readonly fallbackExcerpt: string;
  readonly canDismiss: boolean;
}

interface SnapshotRow {
  readonly id: string;
  readonly isInjectionBlock: boolean;
  readonly evidenceKind: InjectedMemoryBlock["evidenceKind"];
  readonly originalMessageUnrecorded: boolean;
  readonly projectId: string | null;
  readonly companyId: string | null;
  readonly runId: string | null;
  readonly nodeAttemptId: string | null;
  readonly librarianTurnId: string | null;
  readonly spaceDiscussionTurnId: string | null;
  readonly surface: BrainSnapshotSurface;
  readonly retrievalMode: BrainRetrievalMode;
  readonly renderedChars: number;
  readonly dismissedRefs: readonly string[];
  readonly items: readonly NormalizedSnapshotItem[];
}

interface OwnedEval {
  readonly visible: boolean;
  readonly maskReason: string;
  readonly statusBadge: InjectedMemoryStatusBadge;
  readonly recordRevision: number;
  readonly isCurrent: boolean;
  readonly canMarkStale: boolean;
  readonly canEdit: boolean;
}

interface ChunkEval {
  readonly visible: boolean;
  readonly maskReason: string;
  readonly sourceHref: string | null;
}

interface PersonalEval {
  readonly visible: boolean;
  readonly maskReason: string;
  readonly recordId: string;
  readonly recordRevision: number;
}

interface VaultEval {
  readonly visible: boolean;
  readonly maskReason: string;
  readonly title: string;
  readonly excerpt: string;
  readonly sourceHref: string | null;
  readonly noteId: string;
}

function isAmbientReturnedItem(entry: unknown): entry is AmbientReturnedItem {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "itemKey" in entry &&
    typeof entry.itemKey === "string" &&
    "scope" in entry &&
    typeof entry.scope === "string"
  );
}

function isLegacyReturnedItem(
  entry: unknown,
): entry is BrainSnapshotReturnedItem {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "tier" in entry &&
    (entry.tier === "owned" || entry.tier === "indexed")
  );
}

function normalizeReturnedItem(
  entry: unknown,
  ownerScope: "project" | "company",
  canDismiss: boolean,
): NormalizedSnapshotItem | null {
  if (isAmbientReturnedItem(entry)) {
    const scope = entry.scope;
    const capturedRevision =
      typeof entry.revision === "number" ? entry.revision : undefined;

    if (entry.tier === "personal") {
      return {
        scope: "personal",
        tier: "personal",
        capturedRevision,
        itemKey: entry.itemKey,
        recordId: entry.recordId ?? entry.itemId,
        chunkId: null,
        pointer: null,
        vaultId: null,
        noteId: null,
        revisionId: null,
        fallbackTitle: entry.title,
        fallbackExcerpt: entry.excerpt,
        canDismiss,
      };
    }

    if (entry.tier === "vault") {
      return {
        scope: "vault",
        tier: "vault",
        itemKey: entry.itemKey,
        recordId: entry.noteId,
        chunkId: null,
        pointer: null,
        vaultId: entry.vaultId,
        noteId: entry.noteId,
        revisionId: entry.revisionId,
        fallbackTitle: entry.title,
        fallbackExcerpt: entry.excerpt,
        canDismiss,
      };
    }

    if (entry.tier === "indexed") {
      return {
        scope: "project",
        tier: "indexed",
        itemKey: entry.itemKey,
        recordId: null,
        chunkId: entry.chunkId,
        pointer: entry.pointer,
        vaultId: null,
        noteId: null,
        revisionId: null,
        fallbackTitle: entry.title,
        fallbackExcerpt: entry.excerpt,
        canDismiss,
      };
    }

    return {
      scope: scope === "company" ? "company" : "project",
      tier: "owned",
      capturedRevision,
      itemKey: entry.itemKey,
      recordId: entry.recordId ?? entry.itemId,
      chunkId: null,
      pointer: null,
      vaultId: null,
      noteId: null,
      revisionId: null,
      fallbackTitle: entry.title,
      fallbackExcerpt: entry.excerpt,
      canDismiss,
    };
  }

  if (isLegacyReturnedItem(entry)) {
    if (entry.tier === "owned") {
      return {
        scope: ownerScope,
        tier: "owned",
        ...(entry.captured
          ? { capturedRevision: entry.captured.revision }
          : { legacy: true as const }),
        itemKey: `${ownerScope}:owned:${entry.itemId}`,
        recordId: entry.itemId,
        chunkId: null,
        pointer: null,
        vaultId: null,
        noteId: null,
        revisionId: null,
        fallbackTitle: entry.captured?.title ?? "",
        fallbackExcerpt: entry.captured?.excerpt ?? "",
        canDismiss,
      };
    }

    return {
      scope: "project",
      tier: "indexed",
      ...(entry.captured ? {} : { legacy: true as const }),
      itemKey: `project:indexed:${entry.chunkId}`,
      recordId: null,
      chunkId: entry.chunkId,
      pointer: entry.pointer,
      vaultId: null,
      noteId: null,
      revisionId: null,
      fallbackTitle: entry.captured?.title ?? entry.pointer.sourcePath,
      fallbackExcerpt: entry.captured?.excerpt ?? "",
      canDismiss,
    };
  }

  return null;
}

function repoFileHref(slug: string, pointer: BrainSourceRef): string {
  const params = new URLSearchParams({
    tab: "repo",
    file: pointer.sourcePath,
  });
  const line = pointer.sourceRange?.startLine;

  return `/projects/${encodeURIComponent(slug)}?${params.toString()}${
    line ? `#L${line}` : ""
  }`;
}

function statusBadgeForRecord(args: {
  freshnessState: string;
  confirmationDecision: string | null;
  provenance: string | null;
}): InjectedMemoryStatusBadge {
  if (args.freshnessState === "stale") return "stale";
  if (args.confirmationDecision === "confirm") return "verified";
  if (args.provenance === "human_direct") return "note";

  return "active";
}

function maskedItem(
  index: number,
  scope: InjectedMemoryScope,
  maskReason: string,
): InjectedMemoryMaskedItem {
  return {
    itemKey: `masked:${index}`,
    scope,
    masked: true,
    maskReason,
    canMarkStale: false,
    canEdit: false,
    canForget: false,
    canDismiss: false,
  };
}

function vaultTripleKey(
  vaultId: string,
  noteId: string,
  revisionId: string,
): string {
  return `${vaultId}:${noteId}:${revisionId}`;
}

function inListSql(values: readonly string[]): SQL {
  return sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );
}

async function runInReadTx<T>(
  db: ReadDb,
  fn: (tx: SqlTransaction) => Promise<T>,
): Promise<T> {
  if ("transaction" in db && typeof db.transaction === "function") {
    return db.transaction(fn);
  }

  return fn(db as SqlTransaction);
}

function targetIdForLog(target: InjectedMemoryTarget): string {
  switch (target.kind) {
    case "run":
      return target.runId;
    case "snapshots":
      return `${target.snapshotIds.length} snapshots`;
    case "librarian_turns":
      return `${target.turnIds.length} librarian_turns`;
    case "space_turns":
      return `${target.turnIds.length} space_turns`;
    case "scratch_messages":
      return `${target.runId}:${target.messageIds.length}`;
    case "node_attempts":
      return `${target.runId}:${target.attemptIds.length}`;
  }
}

function emptyScopeCounts(): Record<InjectedMemoryScope, number> {
  return {
    personal: 0,
    project: 0,
    company: 0,
    vault: 0,
  };
}

function normalizeSnapshotRow(row: Record<string, unknown>): SnapshotRow {
  const projectId = typeof row.project_id === "string" ? row.project_id : null;
  const companyId = typeof row.company_id === "string" ? row.company_id : null;
  const ownerScope: "project" | "company" =
    companyId !== null && projectId === null ? "company" : "project";
  const rawItems = Array.isArray(row.returned_items) ? row.returned_items : [];
  const items: NormalizedSnapshotItem[] = [];

  for (const entry of rawItems) {
    const normalized = normalizeReturnedItem(entry, ownerScope, true);

    if (normalized) items.push(normalized);
  }

  const dismissedRefs = Array.isArray(row.dismissed_refs)
    ? row.dismissed_refs.filter((v): v is string => typeof v === "string")
    : [];

  return {
    id: String(row.id),
    isInjectionBlock: false,
    evidenceKind: row.trigger === "explicit" ? "explicit_lookup" : "ambient",
    originalMessageUnrecorded: row.original_message_unrecorded === true,
    projectId,
    companyId,
    runId: typeof row.run_id === "string" ? row.run_id : null,
    nodeAttemptId:
      typeof row.node_attempt_id === "string" ? row.node_attempt_id : null,
    librarianTurnId:
      typeof row.librarian_turn_id === "string" ? row.librarian_turn_id : null,
    spaceDiscussionTurnId:
      typeof row.space_discussion_turn_id === "string"
        ? row.space_discussion_turn_id
        : null,
    surface: String(row.surface ?? "explicit") as BrainSnapshotSurface,
    retrievalMode: row.retrieval_mode === "hybrid" ? "hybrid" : "lexical-only",
    renderedChars: Number(row.rendered_chars ?? 0),
    dismissedRefs,
    items,
  };
}

async function fetchTargetSnapshots(
  tx: SqlTransaction,
  target: InjectedMemoryTarget,
): Promise<SnapshotRow[]> {
  const schemaApplied = await isBrainSchemaApplied(tx);

  if (!schemaApplied) return [];

  let filter: SQL | null = null;

  switch (target.kind) {
    case "run":
      filter = sql`run_id = ${target.runId}`;
      break;
    case "snapshots":
      if (target.snapshotIds.length === 0) return [];
      filter = sql`id IN (${inListSql(target.snapshotIds)})`;
      break;
    case "librarian_turns":
      if (target.turnIds.length === 0) return [];
      filter = sql`librarian_turn_id IN (${inListSql(target.turnIds)})`;
      break;
    case "space_turns":
      if (target.turnIds.length === 0) return [];
      filter = sql`space_discussion_turn_id IN (${inListSql(target.turnIds)})`;
      break;
    case "scratch_messages":
      if (target.messageIds.length === 0) return [];
      filter = sql`run_id = ${target.runId} AND scratch_message_id IN (${inListSql(target.messageIds)})`;
      break;
    case "node_attempts":
      if (target.attemptIds.length === 0) return [];
      filter = sql`run_id = ${target.runId} AND node_attempt_id IN (${inListSql(target.attemptIds)})`;
      break;
  }

  const { rows } = await tx.execute(sql`
    SELECT id, project_id, company_id, run_id, node_attempt_id,
           librarian_turn_id, space_discussion_turn_id,
           surface, trigger, retrieval_mode, rendered_chars, returned_items, dismissed_refs,
           (trigger = 'ambient' AND surface IN ('flow','agent','company_flow','company_agent') AND NOT EXISTS (
             SELECT 1 FROM brain_snapshot_dispatches d JOIN run_messages m USING (prompt_dispatch_key)
             WHERE d.snapshot_id = s.id AND m.run_id = s.run_id AND m.role = 'user'
               AND m.node_attempt_id IS NOT DISTINCT FROM s.node_attempt_id
           )) AS original_message_unrecorded
    FROM brain_snapshots s
    WHERE ${filter}
    ORDER BY created_at ASC, id ASC
  `);

  return rows.map((row) => normalizeSnapshotRow(row));
}

// Both joins resolve the receipt through the same command that owns the user prompt.
const vaultReceiptCommand = sql`execution_commands c
  LEFT JOIN agent_turns t ON t.command_id = c.id AND t.run_id = c.run_id`;
const vaultReceiptPrompt = sql`m.node_attempt_id IS NOT DISTINCT FROM i.node_attempt_id
  AND m.prompt_dispatch_key = CASE WHEN t.id IS NULL THEN 'dispatch:' || c.logical_operation_key
    ELSE 'agent_turn:' || t.variant || ':' || t.id || ':' || t.ordinal END`;

async function fetchRunVaultInjectionBlocks(
  tx: SqlTransaction,
  runId: string,
  filter: SQL = sql`true`,
): Promise<SnapshotRow[]> {
  const runRows = (
    await tx.execute(sql`
      SELECT run_kind, company_id
      FROM runs
      WHERE id = ${runId}
      LIMIT 1
    `)
  ).rows;

  const runRow = runRows[0];

  if (!runRow) return [];

  const surface: BrainSnapshotSurface =
    typeof runRow.company_id === "string"
      ? "company_agent"
      : runRow.run_kind === "flow"
        ? "flow"
        : "agent";

  const injRows = (
    await tx.execute(sql`
      SELECT id, vault_id, node_attempt_id, tree, index_note_id, index_revision_id, rendered_chars,
             NOT EXISTS (SELECT 1 FROM ${vaultReceiptCommand}
               JOIN run_messages m ON m.run_id = c.run_id AND m.role = 'user' AND ${vaultReceiptPrompt}
               WHERE c.id = i.application_receipt_id AND c.run_id = i.run_id) AS original_message_unrecorded
      FROM agent_memory_injections i
      WHERE run_id = ${runId} AND application_state = 'applied'
        AND application_receipt_id IS NOT NULL AND ${filter}
      ORDER BY created_at ASC, id ASC
    `)
  ).rows;

  const blocks: SnapshotRow[] = [];

  for (const inj of injRows) {
    const vaultId = String(inj.vault_id);
    const tree = inj.tree as {
      references?: ReadonlyArray<{
        vaultId?: string;
        noteId?: string;
        revisionId?: string;
      }>;
    } | null;
    const seenNoteIds = new Set<string>();
    const items: NormalizedSnapshotItem[] = [];
    const refs = Array.isArray(tree?.references) ? tree.references : [];

    for (const ref of refs) {
      if (
        typeof ref?.vaultId === "string" &&
        typeof ref?.noteId === "string" &&
        typeof ref?.revisionId === "string" &&
        !seenNoteIds.has(ref.noteId)
      ) {
        seenNoteIds.add(ref.noteId);
        items.push({
          scope: "vault",
          tier: "vault",
          itemKey: `vault:${ref.vaultId}:${ref.noteId}`,
          recordId: ref.noteId,
          chunkId: null,
          pointer: null,
          vaultId: ref.vaultId,
          noteId: ref.noteId,
          revisionId: ref.revisionId,
          manifestEntry:
            ref.noteId === inj.index_note_id &&
            ref.revisionId === inj.index_revision_id
              ? "index"
              : "path",
          fallbackTitle: ref.noteId,
          fallbackExcerpt: "",
          canDismiss: false,
        });
      }
    }

    if (
      typeof inj.index_note_id === "string" &&
      typeof inj.index_revision_id === "string" &&
      !seenNoteIds.has(inj.index_note_id)
    ) {
      items.push({
        scope: "vault",
        tier: "vault",
        itemKey: `vault:${vaultId}:${inj.index_note_id}`,
        recordId: inj.index_note_id,
        chunkId: null,
        pointer: null,
        vaultId,
        noteId: inj.index_note_id,
        revisionId: inj.index_revision_id,
        manifestEntry: "index",
        fallbackTitle: "",
        fallbackExcerpt: "",
        canDismiss: false,
      });
    }

    if (items.length > 0) {
      blocks.push({
        id: `injection:${String(inj.id)}`,
        isInjectionBlock: true,
        evidenceKind: "vault_manifest",
        originalMessageUnrecorded: inj.original_message_unrecorded === true,
        projectId: null,
        companyId:
          typeof runRow.company_id === "string" ? runRow.company_id : null,
        runId,
        nodeAttemptId:
          typeof inj.node_attempt_id === "string" ? inj.node_attempt_id : null,
        librarianTurnId: null,
        spaceDiscussionTurnId: null,
        surface,
        retrievalMode: "lexical-only",
        renderedChars: Number(inj.rendered_chars ?? 0),
        dismissedRefs: [],
        items,
      });
    }
  }

  return blocks;
}

function ownedRevisionKey(recordId: string, revision?: number): string {
  return JSON.stringify([recordId, revision ?? null]);
}

async function evaluateOwnedRecordsBatch(
  tx: SqlTransaction,
  viewerId: string,
  viewerRole: SessionUser["role"],
  items: readonly NormalizedSnapshotItem[],
): Promise<Map<string, OwnedEval>> {
  const result = new Map<string, OwnedEval>();
  const ownedItems = items.filter(
    (item): item is NormalizedSnapshotItem & { recordId: string } =>
      item.tier === "owned" && item.recordId !== null,
  );
  if (ownedItems.length === 0) return result;

  await configureKnowledgeReadExecution(tx, "user");
  const principalIdentity = await resolveKnowledgePrincipal(
    tx,
    { kind: "user", userId: viewerId },
    "knowledge:read",
  );
  const selections = ownedItems.map((item) => ({
    record_id: item.recordId,
    revision: item.capturedRevision ?? null,
  }));
  const candidatesSql = sql`
    SELECT DISTINCT s.record_id, coalesce(s.revision, i.current_revision) AS revision
    FROM jsonb_to_recordset(${JSON.stringify(selections)}::jsonb) AS s(record_id text, revision integer)
    JOIN brain_items i ON i.id = s.record_id
  `;
  const { rows: readableRows } = await tx.execute(sql`
    ${knowledgeRevisionReadPolicyCte(principalIdentity, candidatesSql)}
    SELECT
      r.id,
      r.project_id,
      r.company_id,
      r.status,
      r.visibility,
      r.current_revision,
      r.selected_revision,
      rev.kind,
      rev.provenance,
      rev.freshness,
      (SELECT o.state FROM brain_freshness_overrides o
       WHERE o.record_id = r.id AND o.record_revision = r.selected_revision
       ORDER BY o.override_sequence DESC LIMIT 1) AS override_freshness,
      (SELECT c.decision FROM brain_confirmations c
       WHERE c.record_id = r.id AND c.record_revision = r.selected_revision
       ORDER BY c.decision_sequence DESC LIMIT 1) AS confirmation_decision
    FROM knowledge_readable_records r
    JOIN brain_record_revisions rev
      ON rev.record_id = r.id AND rev.revision = r.selected_revision
    WHERE r.status = 'active'
      AND (r.expires_at IS NULL OR r.expires_at > now())
  `);

  const readableById = new Map<string, Record<string, unknown>>();
  const companyIds = new Set<string>();
  const projectIds = new Set<string>();
  const restrictedIds = new Set<string>();

  for (const row of readableRows) {
    const id = String(row.id);

    readableById.set(ownedRevisionKey(id, Number(row.selected_revision)), row);
    if (row.current_revision === row.selected_revision) {
      readableById.set(ownedRevisionKey(id), row);
    }
    if (typeof row.company_id === "string") companyIds.add(row.company_id);
    if (typeof row.project_id === "string") projectIds.add(row.project_id);
    if (row.visibility === "restricted") restrictedIds.add(id);
  }

  const companyActions = new Map<string, Set<string>>();

  if (companyIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT company_id, action
      FROM company_grants
      WHERE company_id IN (${inListSql([...companyIds])})
        AND principal_type = 'user'
        AND principal_id = ${viewerId}
        AND action IN ('knowledge:propose', 'knowledge:review')
        AND revoked_at IS NULL
    `);

    for (const row of rows) {
      const cid = String(row.company_id);
      const set = companyActions.get(cid) ?? new Set<string>();

      set.add(String(row.action));
      companyActions.set(cid, set);
    }
  }

  const projectRoles = new Map<string, string>();

  if (projectIds.size > 0 && viewerRole !== "admin") {
    const { rows } = await tx.execute(sql`
      SELECT project_id, role
      FROM project_members
      WHERE project_id IN (${inListSql([...projectIds])})
        AND user_id = ${viewerId}
    `);

    for (const row of rows) {
      projectRoles.set(String(row.project_id), String(row.role));
    }
  }

  const restrictedActions = new Map<string, Set<string>>();

  if (restrictedIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT record_id, action
      FROM brain_record_grants
      WHERE record_id IN (${inListSql([...restrictedIds])})
        AND principal_type = 'user'
        AND principal_id = ${viewerId}
        AND action IN ('knowledge:propose', 'knowledge:review')
        AND revoked_at IS NULL
    `);

    for (const row of rows) {
      const rid = String(row.record_id);
      const set = restrictedActions.get(rid) ?? new Set<string>();

      set.add(String(row.action));
      restrictedActions.set(rid, set);
    }
  }

  const proposeRoles = projectRolesForActions(["writeBrain"]);
  const reviewRoles = projectRolesForActions(["editSettings"]);

  for (const item of ownedItems) {
    const key = ownedRevisionKey(item.recordId, item.capturedRevision);

    if (result.has(key)) continue;

    const row = readableById.get(key);

    if (!row) {
      result.set(key, {
        visible: false,
        maskReason:
          item.scope === "company"
            ? "company_access_revoked"
            : "project_access_revoked",
        statusBadge: "active",
        recordRevision: 0,
        isCurrent: false,
        canMarkStale: false,
        canEdit: false,
      });
      continue;
    }

    const isCompany = typeof row.company_id === "string";
    const ownerPropose = isCompany
      ? (companyActions.get(String(row.company_id))?.has("knowledge:propose") ??
        false)
      : viewerRole === "admin" ||
        proposeRoles.includes(
          (projectRoles.get(String(row.project_id)) ?? "") as
            "viewer" | "member" | "admin" | "owner",
        );
    const ownerReview = isCompany
      ? (companyActions.get(String(row.company_id))?.has("knowledge:review") ??
        false)
      : viewerRole === "admin" ||
        reviewRoles.includes(
          (projectRoles.get(String(row.project_id)) ?? "") as
            "viewer" | "member" | "admin" | "owner",
        );

    const isRestricted = row.visibility === "restricted";
    const recGrants = restrictedActions.get(item.recordId);
    const recordPropose =
      ownerPropose &&
      (!isRestricted || (recGrants?.has("knowledge:propose") ?? false));
    const recordReview =
      ownerReview &&
      (!isRestricted || (recGrants?.has("knowledge:review") ?? false));
    const kind = String(row.kind ?? "");
    const canMarkStale = recordPropose || recordReview;
    const canEdit =
      isCompany || kind === "procedure"
        ? recordPropose && recordReview
        : recordPropose;

    const baseFreshness =
      typeof row.freshness === "object" &&
      row.freshness !== null &&
      "state" in row.freshness &&
      typeof row.freshness.state === "string"
        ? row.freshness.state
        : "unknown";
    const effectiveFreshness =
      typeof row.override_freshness === "string"
        ? row.override_freshness
        : baseFreshness;
    const statusBadge = statusBadgeForRecord({
      freshnessState: effectiveFreshness,
      confirmationDecision:
        typeof row.confirmation_decision === "string"
          ? row.confirmation_decision
          : null,
      provenance: typeof row.provenance === "string" ? row.provenance : null,
    });

    result.set(key, {
      visible: true,
      maskReason: "",
      statusBadge,
      recordRevision: Number(row.selected_revision),
      isCurrent: row.current_revision === row.selected_revision,
      canMarkStale,
      canEdit,
    });
  }

  return result;
}

async function evaluateIndexedChunksBatch(
  tx: SqlTransaction,
  viewerId: string,
  viewerRole: SessionUser["role"],
  items: readonly NormalizedSnapshotItem[],
): Promise<Map<string, ChunkEval>> {
  const result = new Map<string, ChunkEval>();
  const chunkItems = items.filter(
    (item): item is NormalizedSnapshotItem & { chunkId: string } =>
      item.tier === "indexed" && item.chunkId !== null,
  );
  const chunkIds = [...new Set(chunkItems.map((i) => i.chunkId))];

  if (chunkIds.length === 0) return result;

  const { rows } = await tx.execute(sql`
    SELECT
      c.id,
      c.path,
      c.source_range,
      s.enabled AS source_enabled,
      p.slug,
      p.brain_enabled,
      p.archived_at,
      pm.role AS member_role
    FROM brain_chunks c
    JOIN brain_sources s ON s.id = c.source_id
    JOIN projects p ON p.id = c.project_id
    LEFT JOIN project_members pm
      ON pm.project_id = c.project_id AND pm.user_id = ${viewerId}
    WHERE c.id IN (${inListSql(chunkIds)})
  `);

  const byId = new Map<string, Record<string, unknown>>();

  for (const row of rows) {
    byId.set(String(row.id), row);
  }

  const readBrainRoles = projectRolesForActions(["readBrain"]);

  for (const item of chunkItems) {
    if (result.has(item.chunkId)) continue;

    const row = byId.get(item.chunkId);
    const hasMemberRole =
      viewerRole === "admin" ||
      (typeof row?.member_role === "string" &&
        readBrainRoles.includes(
          row.member_role as "viewer" | "member" | "admin" | "owner",
        ));

    if (
      !row ||
      row.archived_at !== null ||
      row.brain_enabled !== true ||
      row.source_enabled !== true ||
      !hasMemberRole
    ) {
      result.set(item.chunkId, {
        visible: false,
        maskReason: "project_access_revoked",
        sourceHref: null,
      });
      continue;
    }

    const path = String(row.path);
    const pointer: BrainSourceRef = item.pointer ?? {
      sourcePath: path,
      sourceRange:
        typeof row.source_range === "object" && row.source_range !== null
          ? (row.source_range as BrainSourceRef["sourceRange"])
          : null,
    };
    const slug = String(row.slug);

    result.set(item.chunkId, {
      visible: true,
      maskReason: "",
      sourceHref: repoFileHref(slug, pointer),
    });
  }

  return result;
}

async function evaluatePersonalMemoryBatch(
  tx: SqlTransaction,
  viewerId: string,
  viewerRole: SessionUser["role"],
  items: readonly NormalizedSnapshotItem[],
): Promise<Map<string, PersonalEval>> {
  const result = new Map<string, PersonalEval>();
  const personalItems = items.filter(
    (item): item is NormalizedSnapshotItem & { recordId: string } =>
      item.tier === "personal" && item.recordId !== null,
  );
  const itemIds = [...new Set(personalItems.map((i) => i.recordId))];

  if (itemIds.length === 0) return result;

  const { rows } = await tx.execute(sql`
    SELECT id, user_id, project_id, source_project_ids,
           valid_until, revision, forgotten_at,
           ${personalMemoryDependenciesReadable(sql`i.source_refs`, sql`i.user_id`)} AS readable_sources
    FROM librarian_memory_items i
    WHERE id IN (${inListSql(itemIds)})
  `);

  const byId = new Map<string, Record<string, unknown>>();

  for (const row of rows) {
    byId.set(String(row.id), row);
  }

  const needsProjectCheck = rows.some(
    (r) =>
      r.project_id !== null ||
      (Array.isArray(r.source_project_ids) && r.source_project_ids.length > 0),
  );
  const visibleProjects = needsProjectCheck
    ? new Set(
        await getVisibleProjectIds(
          viewerId,
          viewerRole,
          tx as unknown as Parameters<typeof getVisibleProjectIds>[2],
        ),
      )
    : new Set<string>();
  const nowMs = Date.now();

  for (const item of personalItems) {
    if (result.has(item.recordId)) continue;

    const row = byId.get(item.recordId);

    if (!row || row.user_id !== viewerId || row.readable_sources !== true) {
      result.set(item.recordId, {
        visible: false,
        maskReason: "personal_memory_unavailable",
        recordId: item.recordId,
        recordRevision: 0,
      });
      continue;
    }

    if (row.forgotten_at !== null) {
      result.set(item.recordId, {
        visible: false,
        maskReason: "personal_memory_forgotten",
        recordId: item.recordId,
        recordRevision: 0,
      });
      continue;
    }

    const validUntil =
      row.valid_until instanceof Date
        ? row.valid_until.getTime()
        : typeof row.valid_until === "string"
          ? Date.parse(row.valid_until)
          : null;

    if (validUntil !== null && validUntil <= nowMs) {
      result.set(item.recordId, {
        visible: false,
        maskReason: "personal_memory_unavailable",
        recordId: item.recordId,
        recordRevision: 0,
      });
      continue;
    }

    const sourceProjects: string[] = [
      ...(typeof row.project_id === "string" ? [row.project_id] : []),
      ...(Array.isArray(row.source_project_ids)
        ? row.source_project_ids.filter(
            (id): id is string => typeof id === "string",
          )
        : []),
    ];

    if (!sourceProjects.every((pid) => visibleProjects.has(pid))) {
      result.set(item.recordId, {
        visible: false,
        maskReason: "project_access_revoked",
        recordId: item.recordId,
        recordRevision: 0,
      });
      continue;
    }

    result.set(item.recordId, {
      visible: true,
      maskReason: "",
      recordId: item.recordId,
      recordRevision: Number(row.revision ?? 1),
    });
  }

  return result;
}

function normalizeVaultRestrictions(
  raw: unknown,
): KnowledgeAccessRestriction[] {
  if (!Array.isArray(raw)) return [];

  const normalized: KnowledgeAccessRestriction[] = [];

  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || !("kind" in entry)) {
      continue;
    }

    if (
      entry.kind === "legacy_project_private" &&
      "projectId" in entry &&
      typeof entry.projectId === "string"
    ) {
      normalized.push({ kind: "project_context", projectId: entry.projectId });
    } else {
      normalized.push(entry as KnowledgeAccessRestriction);
    }
  }

  return normalized;
}

async function evaluateVaultRevisionsBatch(
  tx: SqlTransaction,
  viewerId: string,
  viewerRole: SessionUser["role"],
  items: readonly NormalizedSnapshotItem[],
): Promise<Map<string, VaultEval>> {
  const result = new Map<string, VaultEval>();
  const vaultItems = items.filter(
    (
      item,
    ): item is NormalizedSnapshotItem & {
      vaultId: string;
      noteId: string;
      revisionId: string;
    } =>
      item.tier === "vault" &&
      item.vaultId !== null &&
      item.noteId !== null &&
      item.revisionId !== null,
  );

  if (vaultItems.length === 0) return result;

  const uniqueTriples = new Map<
    string,
    { vaultId: string; noteId: string; revisionId: string }
  >();

  for (const item of vaultItems) {
    const key = vaultTripleKey(item.vaultId, item.noteId, item.revisionId);

    if (!uniqueTriples.has(key)) {
      uniqueTriples.set(key, {
        vaultId: item.vaultId,
        noteId: item.noteId,
        revisionId: item.revisionId,
      });
    }
  }

  const tupleSql = sql.join(
    [...uniqueTriples.values()].map(
      (t) => sql`(${t.vaultId}, ${t.noteId}, ${t.revisionId})`,
    ),
    sql`, `,
  );

  const { rows } = await tx.execute(sql`
    SELECT
      r.vault_id,
      r.note_id,
      r.id AS revision_id,
      r.path,
      r.kind,
      r.source_project_ids,
      r.source_restrictions,
      n.deleted_at,
      red.id AS redaction_id,
      pld.revision_id IS NOT NULL AS has_payload,
      CASE WHEN r.path = '/memories/index.md' THEN pld.content END AS index_content,
      v.project_id AS vault_project_id,
      v.company_id AS vault_company_id,
      p.archived_at AS project_archived_at,
      apl.id AS project_link_id,
      apl.enabled AS project_link_enabled,
      apl.memory_enabled AS project_memory_enabled,
      pm.role AS project_member_role,
      csb.id AS company_binding_id,
      csb.enabled AS company_binding_enabled,
      csbr.snapshot->'installationGrant'->>'reach' AS company_reach,
      cg.id AS company_specialist_grant_id
    FROM agent_memory_revisions r
    LEFT JOIN agent_memory_notes n
      ON n.vault_id = r.vault_id AND n.id = r.note_id
    LEFT JOIN agent_memory_redactions red
      ON red.vault_id = r.vault_id AND red.note_id = r.note_id AND red.revision_id = r.id
    LEFT JOIN agent_memory_revision_payloads pld
      ON pld.vault_id = r.vault_id AND pld.note_id = r.note_id AND pld.revision_id = r.id
    JOIN agent_memory_vaults v ON v.id = r.vault_id
    LEFT JOIN projects p ON p.id = v.project_id
    LEFT JOIN agent_project_links apl
      ON apl.project_id = v.project_id AND apl.agent_id = v.agent_id
    LEFT JOIN project_members pm
      ON pm.project_id = v.project_id AND pm.user_id = ${viewerId}
    LEFT JOIN company_specialist_bindings csb
      ON csb.company_id = v.company_id AND csb.agent_id = v.agent_id AND csb.detached_at IS NULL
    LEFT JOIN company_specialist_binding_revisions csbr
      ON csbr.binding_id = csb.id AND csbr.revision = csb.revision
    LEFT JOIN company_grants cg
      ON cg.company_id = v.company_id
      AND cg.principal_type = 'user'
      AND cg.principal_id = ${viewerId}
      AND cg.action = 'specialists:read'
      AND cg.revoked_at IS NULL
    WHERE (r.vault_id, r.note_id, r.id) IN (${tupleSql})
  `);

  const byKey = new Map<string, Record<string, unknown>>();
  const extraProjectIds = new Set<string>();

  for (const row of rows) {
    const key = vaultTripleKey(
      String(row.vault_id),
      String(row.note_id),
      String(row.revision_id),
    );

    byKey.set(key, row);

    if (
      typeof row.vault_company_id === "string" &&
      viewerRole !== "admin" &&
      Array.isArray(row.source_project_ids)
    ) {
      for (const pid of row.source_project_ids) {
        if (typeof pid === "string") extraProjectIds.add(pid);
      }
    }
  }

  const readableSourceProjects = new Set<string>();

  if (extraProjectIds.size > 0) {
    const { rows: projRows } = await tx.execute(sql`
      SELECT p.id
      FROM projects p
      JOIN project_members m ON m.project_id = p.id
      WHERE m.user_id = ${viewerId}
        AND p.id IN (${inListSql([...extraProjectIds])})
        AND p.archived_at IS NULL
    `);

    for (const pr of projRows) {
      readableSourceProjects.add(String(pr.id));
    }
  }

  const readRepoRoles = projectRolesForActions(["readRepoFiles"]);
  const restrictionCache = new Map<string, boolean>();

  for (const item of vaultItems) {
    const key = vaultTripleKey(item.vaultId, item.noteId, item.revisionId);

    if (result.has(key)) continue;

    const row = byKey.get(key);

    if (
      !row ||
      row.redaction_id !== null ||
      row.kind === "redacted" ||
      row.kind === "deleted" ||
      row.deleted_at !== null ||
      row.has_payload !== true
    ) {
      result.set(key, {
        visible: false,
        maskReason: "vault_revision_redacted",
        title: "",
        excerpt: "",
        sourceHref: null,
        noteId: item.noteId,
      });
      continue;
    }

    const isProjectVault = typeof row.vault_project_id === "string";
    let ownerAllowed = false;
    let locationId: string | null = null;

    if (isProjectVault) {
      const hasRole =
        viewerRole === "admin" ||
        (typeof row.project_member_role === "string" &&
          readRepoRoles.includes(
            row.project_member_role as "viewer" | "member" | "admin" | "owner",
          ));

      ownerAllowed =
        row.project_archived_at === null &&
        row.project_link_enabled === true &&
        row.project_memory_enabled === true &&
        hasRole;
      if (typeof row.project_link_id === "string") {
        locationId = `project:${row.project_link_id}`;
      }
    } else if (typeof row.vault_company_id === "string") {
      ownerAllowed =
        row.company_binding_enabled === true &&
        row.company_reach === "active_projects" &&
        (viewerRole === "admin" || row.company_specialist_grant_id !== null);
      if (typeof row.company_binding_id === "string") {
        locationId = `installation:${row.company_binding_id}`;
      }
    }

    if (!ownerAllowed) {
      result.set(key, {
        visible: false,
        maskReason: "vault_access_revoked",
        title: "",
        excerpt: "",
        sourceHref: null,
        noteId: item.noteId,
      });
      continue;
    }

    const sourceProjectIds = Array.isArray(row.source_project_ids)
      ? row.source_project_ids.filter(
          (pid): pid is string => typeof pid === "string",
        )
      : [];

    if (isProjectVault) {
      if (!sourceProjectIds.every((pid) => pid === row.vault_project_id)) {
        result.set(key, {
          visible: false,
          maskReason: "vault_access_revoked",
          title: "",
          excerpt: "",
          sourceHref: null,
          noteId: item.noteId,
        });
        continue;
      }
    } else if (viewerRole !== "admin") {
      if (!sourceProjectIds.every((pid) => readableSourceProjects.has(pid))) {
        result.set(key, {
          visible: false,
          maskReason: "vault_access_revoked",
          title: "",
          excerpt: "",
          sourceHref: null,
          noteId: item.noteId,
        });
        continue;
      }
    }

    const normalizedRestrictions = normalizeVaultRestrictions(
      row.source_restrictions,
    );

    if (normalizedRestrictions.length > 0) {
      const cacheKey = JSON.stringify(normalizedRestrictions);
      let restrictionsAllowed = restrictionCache.get(cacheKey);

      if (restrictionsAllowed === undefined) {
        try {
          await authorizeSourceRestrictions(
            tx,
            { kind: "user", userId: viewerId },
            normalizedRestrictions,
          );
          restrictionsAllowed = true;
        } catch (error) {
          if (
            isMaisterError(error) &&
            (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
          ) {
            restrictionsAllowed = false;
          } else {
            throw error;
          }
        }
        restrictionCache.set(cacheKey, restrictionsAllowed);
      }

      if (!restrictionsAllowed) {
        result.set(key, {
          visible: false,
          maskReason: "vault_access_revoked",
          title: "",
          excerpt: "",
          sourceHref: null,
          noteId: item.noteId,
        });
        continue;
      }
    }

    result.set(key, {
      visible: true,
      maskReason: "",
      title: escapeMemoryProtocolMarkers(String(row.path)),
      excerpt:
        typeof row.index_content === "string"
          ? truncateUtf16(escapeMemoryProtocolMarkers(row.index_content), 600)
          : "",
      sourceHref: locationId
        ? `/knowledge/memory?locationId=${encodeURIComponent(locationId)}`
        : null,
      noteId: item.noteId,
    });
  }

  return result;
}

async function loadActiveUserInTx(
  tx: SqlTransaction,
  userId: string,
): Promise<SessionUser> {
  const userRows = (
    await tx.execute(sql`
      SELECT id, role, account_status, must_change_password
      FROM users
      WHERE id = ${userId}
      LIMIT 1
    `)
  ).rows;
  const userRow = userRows[0];

  if (!userRow) {
    throw new MaisterError("UNAUTHENTICATED", "Viewer account unavailable");
  }

  const accountStatus = String(
    userRow.account_status,
  ) as SessionUser["accountStatus"];
  const mustChangePassword = Boolean(userRow.must_change_password);

  if (accountStatus !== "active") {
    throw new MaisterError(
      "ACCOUNT_INACTIVE",
      "Account is not active. Ask an admin to approve or re-enable it.",
    );
  }

  if (mustChangePassword) {
    throw new MaisterError(
      "PASSWORD_CHANGE_REQUIRED",
      "Password change required before any action",
    );
  }

  return {
    id: String(userRow.id),
    role: String(userRow.role) as SessionUser["role"],
    accountStatus,
    mustChangePassword,
  };
}

/**
 * Authorize live run membership for Run memory-context reads and snapshot feedback
 * WITHOUT calling `assertRunKnowledgeDisclosure` (since `loadRunInjectedMemoryForViewer`
 * masks revoked/redacted items per-item with zero leaked fields).
 */
export async function authorizeRunMemoryContextAccess(
  db: ReadDb,
  userId: string,
  runId: string,
): Promise<void> {
  await runInReadTx(db, async (tx) => {
    const user = await loadActiveUserInTx(tx, userId);
    const [run] = (
      await tx.execute(sql`
        SELECT runs.id, runs.project_id, runs.company_id, runs.run_kind, runs.created_by_user_id, runs.local_package_id
        FROM runs
        LEFT JOIN scratch_runs ON scratch_runs.run_id = runs.id
        WHERE runs.id = ${runId} AND ${scratchRunVisibleSql(userId)}
        LIMIT 1
      `)
    ).rows;

    if (!run) throw unavailablePeekRun();

    if (typeof run.company_id === "string") {
      if (run.project_id !== null) throw unavailablePeekRun();

      const [companyRow] = (
        await tx.execute(sql`
          SELECT execution.company_id, execution.company_execution_snapshot, execution.knowledge_access,
                 link.assignment_id, link.input_revision, input.digest
          FROM runs execution
          JOIN specialist_run_links link ON link.run_id = execution.id
          JOIN specialist_assignments assignment ON assignment.id = link.assignment_id
            AND assignment.company_id = execution.company_id AND assignment.project_id IS NULL
          JOIN specialist_input_revisions input ON input.assignment_id = link.assignment_id
            AND input.revision = link.input_revision
          WHERE execution.id = ${runId} AND execution.project_id IS NULL AND execution.company_id IS NOT NULL
          FOR SHARE OF execution, link, assignment, input
        `)
      ).rows;
      const snapshot = companyExecutionSnapshotSchema.safeParse(
        companyRow?.company_execution_snapshot,
      );
      const capture = knowledgeAccessCaptureSchema.safeParse(
        companyRow?.knowledge_access,
      );

      if (
        !companyRow ||
        !snapshot.success ||
        !capture.success ||
        capture.data.state !== "complete" ||
        snapshot.data.owner.companyId !== companyRow.company_id ||
        snapshot.data.assignment.id !== companyRow.assignment_id ||
        snapshot.data.assignment.inputRevision !== companyRow.input_revision ||
        snapshot.data.assignment.inputSha256 !== companyRow.digest ||
        !capture.data.restrictions.some(
          (restriction) =>
            restriction.kind === "assignment_input" &&
            restriction.assignmentId === companyRow.assignment_id &&
            restriction.inputRevision === companyRow.input_revision &&
            restriction.inputSha256 === companyRow.digest,
        )
      ) {
        throw unavailablePeekRun();
      }

      try {
        await authorizeCompanyUserAction(
          tx,
          userId,
          snapshot.data.owner.companyId,
          "assignments:read",
        );
      } catch (error) {
        if (isMaisterError(error) && error.code === "UNAUTHORIZED") {
          throw unavailablePeekRun();
        }
        throw error;
      }

      return;
    }

    if (typeof run.project_id !== "string") {
      if (
        run.created_by_user_id !== userId ||
        run.run_kind !== "scratch" ||
        typeof run.local_package_id !== "string"
      ) {
        throw unavailablePeekRun();
      }

      return;
    }

    if (user.role === "admin") return;

    const [member] = (
      await tx.execute(sql`
        SELECT role
        FROM project_members
        WHERE project_id = ${run.project_id} AND user_id = ${userId}
        LIMIT 1
      `)
    ).rows;

    if (!member) throw unavailablePeekRun();
  });
}

async function resolveSnapshotDismissAuthority(
  tx: SqlTransaction,
  viewer: SessionUser,
  rawBlocks: readonly SnapshotRow[],
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const snapshotBlocks = rawBlocks.filter((b) => !b.isInjectionBlock);

  if (snapshotBlocks.length === 0) return result;

  const projectIds = new Set<string>();
  const scratchRunIds = new Set<string>();
  const companyRunCompanyIds = new Set<string>();
  const explicitCompanyIds = new Set<string>();
  const librarianTurnIds = new Set<string>();
  const spaceTurnIds = new Set<string>();

  for (const block of snapshotBlocks) {
    if (block.surface === "librarian") {
      if (block.librarianTurnId) librarianTurnIds.add(block.librarianTurnId);
    } else if (block.surface === "space_discussion") {
      if (block.spaceDiscussionTurnId) {
        spaceTurnIds.add(block.spaceDiscussionTurnId);
      }
    } else if (
      block.surface === "company_agent" ||
      block.surface === "company_flow"
    ) {
      if (block.companyId) companyRunCompanyIds.add(block.companyId);
    } else if (block.surface === "explicit") {
      if (block.projectId) projectIds.add(block.projectId);
      else if (block.companyId) explicitCompanyIds.add(block.companyId);
    } else {
      if (block.projectId) projectIds.add(block.projectId);
      else if (block.surface === "scratch" && block.runId) {
        scratchRunIds.add(block.runId);
      }
    }
  }

  const scratchRunOwners = new Map<
    string,
    {
      projectId: string | null;
      createdByUserId: string | null;
      localPackageId: string | null;
      runKind: string;
    }
  >();

  if (scratchRunIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT id, project_id, created_by_user_id, local_package_id, run_kind
      FROM runs
      WHERE id IN (${inListSql([...scratchRunIds])})
    `);

    for (const row of rows) {
      const pid = typeof row.project_id === "string" ? row.project_id : null;

      if (pid) projectIds.add(pid);
      scratchRunOwners.set(String(row.id), {
        projectId: pid,
        createdByUserId:
          typeof row.created_by_user_id === "string"
            ? row.created_by_user_id
            : null,
        localPackageId:
          typeof row.local_package_id === "string"
            ? row.local_package_id
            : null,
        runKind: String(row.run_kind ?? ""),
      });
    }
  }

  const writeProjects = new Set<string>();

  if (projectIds.size > 0) {
    if (viewer.role === "admin") {
      for (const pid of projectIds) writeProjects.add(pid);
    } else {
      const writeRoles = projectRolesForActions(["writeBrain"]);
      const { rows } = await tx.execute(sql`
        SELECT project_id, role
        FROM project_members
        WHERE project_id IN (${inListSql([...projectIds])})
          AND user_id = ${viewer.id}
      `);

      for (const row of rows) {
        if (
          typeof row.role === "string" &&
          writeRoles.includes(
            row.role as "viewer" | "member" | "admin" | "owner",
          )
        ) {
          writeProjects.add(String(row.project_id));
        }
      }
    }
  }

  const companyAssignmentsRead = new Set<string>();

  if (companyRunCompanyIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT company_id
      FROM company_grants
      WHERE company_id IN (${inListSql([...companyRunCompanyIds])})
        AND principal_type = 'user'
        AND principal_id = ${viewer.id}
        AND action = 'assignments:read'
        AND revoked_at IS NULL
    `);

    for (const row of rows) {
      companyAssignmentsRead.add(String(row.company_id));
    }
  }

  const explicitCompanyActions = new Map<string, Set<string>>();

  if (explicitCompanyIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT company_id, action
      FROM company_grants
      WHERE company_id IN (${inListSql([...explicitCompanyIds])})
        AND principal_type = 'user'
        AND principal_id = ${viewer.id}
        AND action IN ('knowledge:read', 'knowledge:propose', 'knowledge:review')
        AND revoked_at IS NULL
    `);

    for (const row of rows) {
      const cid = String(row.company_id);
      const set = explicitCompanyActions.get(cid) ?? new Set<string>();

      set.add(String(row.action));
      explicitCompanyActions.set(cid, set);
    }
  }

  const librarianOwners = new Map<string, string>();

  if (librarianTurnIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT t.id AS turn_id, c.user_id
      FROM librarian_turns t
      JOIN librarian_conversations c ON c.id = t.conversation_id
      WHERE t.id IN (${inListSql([...librarianTurnIds])})
    `);

    for (const row of rows) {
      librarianOwners.set(String(row.turn_id), String(row.user_id));
    }
  }

  const spaceTurnCanSend = new Map<string, boolean>();

  if (spaceTurnIds.size > 0) {
    const { rows } = await tx.execute(sql`
      SELECT id AS turn_id, discussion_id
      FROM space_discussion_turns
      WHERE id IN (${inListSql([...spaceTurnIds])})
    `);
    const discussionCache = new Map<string, boolean>();

    for (const row of rows) {
      const turnId = String(row.turn_id);
      const discussionId =
        typeof row.discussion_id === "string" ? row.discussion_id : null;

      if (!discussionId) {
        spaceTurnCanSend.set(turnId, false);
        continue;
      }

      let canSend = discussionCache.get(discussionId);

      if (canSend === undefined) {
        try {
          const access = await authorizeDiscussionAccessInTx(
            tx as unknown as Parameters<
              typeof authorizeDiscussionAccessInTx
            >[0],
            viewer,
            discussionId,
          );

          canSend = access.canSend;
        } catch (error) {
          if (
            isMaisterError(error) &&
            (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
          ) {
            canSend = false;
          } else {
            throw error;
          }
        }
        discussionCache.set(discussionId, canSend);
      }
      spaceTurnCanSend.set(turnId, canSend);
    }
  }

  for (const block of snapshotBlocks) {
    let allowed = false;

    if (block.surface === "librarian") {
      allowed =
        block.librarianTurnId !== null &&
        librarianOwners.get(block.librarianTurnId) === viewer.id;
    } else if (block.surface === "space_discussion") {
      allowed =
        block.spaceDiscussionTurnId !== null &&
        spaceTurnCanSend.get(block.spaceDiscussionTurnId) === true;
    } else if (
      block.surface === "company_agent" ||
      block.surface === "company_flow"
    ) {
      allowed =
        block.companyId !== null && companyAssignmentsRead.has(block.companyId);
    } else if (block.surface === "explicit") {
      if (block.projectId) {
        allowed = writeProjects.has(block.projectId);
      } else if (block.companyId) {
        const actions = explicitCompanyActions.get(block.companyId);

        allowed =
          Boolean(actions?.has("knowledge:read")) &&
          Boolean(
            actions?.has("knowledge:propose") ||
            actions?.has("knowledge:review"),
          );
      }
    } else if (block.projectId) {
      allowed = writeProjects.has(block.projectId);
    } else if (block.surface === "scratch" && block.runId) {
      const runInfo = scratchRunOwners.get(block.runId);

      if (runInfo?.projectId) {
        allowed = writeProjects.has(runInfo.projectId);
      } else if (
        runInfo &&
        runInfo.runKind === "scratch" &&
        runInfo.localPackageId !== null &&
        runInfo.createdByUserId === viewer.id
      ) {
        allowed = true;
      }
    }

    result.set(block.id, allowed);
  }

  return result;
}

async function evaluateSnapshotBlocksForViewer(
  tx: SqlTransaction,
  viewer: SessionUser,
  allRawBlocks: readonly SnapshotRow[],
  options?: { includeDismissed?: boolean },
): Promise<{
  blocks: InjectedMemoryBlock[];
  visibleCount: number;
  maskedCount: number;
}> {
  const includeDismissed = options?.includeDismissed === true;
  const activeItems: NormalizedSnapshotItem[] = [];

  for (const block of allRawBlocks) {
    const dismissed = includeDismissed
      ? new Set<string>()
      : new Set(block.dismissedRefs);

    for (const item of block.items) {
      if (!dismissed.has(item.itemKey)) {
        activeItems.push(item);
      }
    }
  }

  const [surfaceCanDismiss, ownedMap, chunkMap, personalMap, vaultMap] =
    await Promise.all([
      resolveSnapshotDismissAuthority(tx, viewer, allRawBlocks),
      evaluateOwnedRecordsBatch(tx, viewer.id, viewer.role, activeItems),
      evaluateIndexedChunksBatch(tx, viewer.id, viewer.role, activeItems),
      evaluatePersonalMemoryBatch(tx, viewer.id, viewer.role, activeItems),
      evaluateVaultRevisionsBatch(tx, viewer.id, viewer.role, activeItems),
    ]);

  let visibleCount = 0;
  let maskedCount = 0;
  const blocks: InjectedMemoryBlock[] = [];

  for (const block of allRawBlocks) {
    const dismissed = includeDismissed
      ? new Set<string>()
      : new Set(block.dismissedRefs);
    const blockCanDismiss =
      !block.isInjectionBlock && (surfaceCanDismiss.get(block.id) ?? false);
    const scopeCounts = emptyScopeCounts();
    const evaluatedItems: InjectedMemoryItem[] = [];

    for (const [index, item] of block.items.entries()) {
      if (dismissed.has(item.itemKey)) continue;

      scopeCounts[item.scope] += 1;

      if (item.tier === "owned") {
        const ev = item.recordId
          ? ownedMap.get(ownedRevisionKey(item.recordId, item.capturedRevision))
          : undefined;

        if (!ev || !ev.visible) {
          maskedCount += 1;
          evaluatedItems.push(
            maskedItem(
              index,
              item.scope,
              ev?.maskReason ?? "record_unavailable",
            ),
          );
        } else {
          visibleCount += 1;
          evaluatedItems.push({
            itemKey: item.itemKey,
            scope: item.scope,
            masked: false,
            title: item.fallbackTitle,
            excerpt: item.fallbackExcerpt,
            ...(item.legacy ? { capturedText: false as const } : {}),
            statusBadge: item.legacy ? null : ev.statusBadge,
            sourceHref: `/knowledge/${encodeURIComponent(item.recordId!)}${ev.isCurrent ? "" : `?revision=${ev.recordRevision}`}`,
            recordId: item.recordId,
            recordRevision: item.capturedRevision ?? null,
            canMarkStale:
              item.capturedRevision !== undefined &&
              ev.isCurrent &&
              ev.canMarkStale,
            canEdit:
              item.capturedRevision !== undefined && ev.isCurrent && ev.canEdit,
            canForget: false,
            canDismiss: item.canDismiss && blockCanDismiss,
          });
        }
        continue;
      }

      if (item.tier === "indexed") {
        const ev = item.chunkId ? chunkMap.get(item.chunkId) : undefined;

        if (!ev || !ev.visible) {
          maskedCount += 1;
          evaluatedItems.push(
            maskedItem(
              index,
              item.scope,
              ev?.maskReason ?? "project_access_revoked",
            ),
          );
        } else {
          visibleCount += 1;
          evaluatedItems.push({
            itemKey: item.itemKey,
            scope: "project",
            masked: false,
            title: item.fallbackTitle,
            excerpt: item.fallbackExcerpt,
            ...(item.legacy ? { capturedText: false as const } : {}),
            statusBadge: "active",
            sourceHref: ev.sourceHref,
            recordId: null,
            recordRevision: null,
            canMarkStale: false,
            canEdit: false,
            canForget: false,
            canDismiss: item.canDismiss && blockCanDismiss,
          });
        }
        continue;
      }

      if (item.tier === "personal") {
        const ev = item.recordId ? personalMap.get(item.recordId) : undefined;

        if (
          !ev ||
          !ev.visible ||
          (item.capturedRevision !== undefined &&
            item.capturedRevision !== ev.recordRevision)
        ) {
          maskedCount += 1;
          evaluatedItems.push(
            maskedItem(
              index,
              "personal",
              ev?.maskReason || "personal_memory_unavailable",
            ),
          );
        } else {
          visibleCount += 1;
          evaluatedItems.push({
            itemKey: item.itemKey,
            scope: "personal",
            masked: false,
            title: item.fallbackTitle,
            excerpt: item.fallbackExcerpt,
            statusBadge: "note",
            sourceHref: null,
            recordId: ev.recordId,
            recordRevision: ev.recordRevision,
            canMarkStale: false,
            canEdit: false,
            canForget: true,
            canDismiss: item.canDismiss && blockCanDismiss,
          });
        }
        continue;
      }

      const vKey =
        item.vaultId && item.noteId && item.revisionId
          ? vaultTripleKey(item.vaultId, item.noteId, item.revisionId)
          : null;
      const ev = vKey ? vaultMap.get(vKey) : undefined;

      if (!ev || !ev.visible) {
        maskedCount += 1;
        evaluatedItems.push(
          maskedItem(index, "vault", ev?.maskReason ?? "vault_access_revoked"),
        );
      } else {
        visibleCount += 1;
        evaluatedItems.push({
          itemKey: item.itemKey,
          scope: "vault",
          masked: false,
          title: item.manifestEntry ? ev.title : item.fallbackTitle,
          excerpt:
            item.manifestEntry === "index" ? ev.excerpt : item.fallbackExcerpt,
          statusBadge: "note",
          sourceHref: ev.sourceHref,
          recordId: ev.noteId,
          recordRevision: null,
          canMarkStale: false,
          canEdit: false,
          canForget: false,
          canDismiss: item.canDismiss && blockCanDismiss,
        });
      }
    }

    blocks.push({
      evidenceKind: block.evidenceKind,
      ...(block.originalMessageUnrecorded
        ? { originalMessageUnrecorded: true as const }
        : {}),
      snapshotId: block.id,
      surface: block.surface,
      nodeAttemptId: block.nodeAttemptId,
      retrievalMode: block.retrievalMode,
      totalFacts: evaluatedItems.length,
      renderedChars: block.renderedChars,
      scopeCounts,
      items: evaluatedItems,
    });
  }

  return { blocks, visibleCount, maskedCount };
}

export async function loadInjectedMemoryForViewer(
  db: ReadDb,
  viewerId: string,
  target: InjectedMemoryTarget,
): Promise<InjectedMemoryBlock[]> {
  return runInReadTx(db, async (tx) => {
    const viewer = await loadActiveUserInTx(tx, viewerId);
    const snapshots = await fetchTargetSnapshots(tx, target);
    const injectionBlocks =
      target.kind === "run"
        ? await fetchRunVaultInjectionBlocks(tx, target.runId)
        : target.kind === "node_attempts" && target.attemptIds.length > 0
          ? await fetchRunVaultInjectionBlocks(
              tx,
              target.runId,
              sql`node_attempt_id IN (${inListSql(target.attemptIds)})`,
            )
          : [];
    const allRawBlocks = [...snapshots, ...injectionBlocks];

    if (allRawBlocks.length === 0) {
      log.debug(
        {
          targetKind: target.kind,
          targetId: targetIdForLog(target),
          viewerId,
          snapshotCount: 0,
          visibleItems: 0,
          maskedItems: 0,
        },
        "[InjectedMemoryRead.load] no snapshots found",
      );

      return [];
    }

    const { blocks, visibleCount, maskedCount } =
      await evaluateSnapshotBlocksForViewer(tx, viewer, allRawBlocks);

    log.debug(
      {
        targetKind: target.kind,
        targetId: targetIdForLog(target),
        viewerId,
        snapshotCount: blocks.length,
        visibleItems: visibleCount,
        maskedItems: maskedCount,
      },
      "[InjectedMemoryRead.load] evaluated injected memory blocks",
    );

    if (maskedCount > 0) {
      log.warn(
        {
          targetKind: target.kind,
          targetId: targetIdForLog(target),
          viewerId,
          maskedItems: maskedCount,
        },
        "[InjectedMemoryRead.load] masked restricted or revoked memory items",
      );
    }

    return blocks;
  });
}

export type TranscriptMemory = Readonly<{
  injectedMemory: InjectedMemoryBlock | null;
  additionalInjectedMemory?: readonly InjectedMemoryBlock[];
}>;

/** Resolve only receipts belonging to the actual user prompt on this page. */
export async function loadTranscriptMemoryForViewer(
  tx: SqlTransaction,
  viewerId: string,
  runId: string,
  page: readonly { id: string }[],
): Promise<Map<string, TranscriptMemory>> {
  const result = new Map<string, TranscriptMemory>();

  if (!page.length) return result;
  const brain = await isBrainSchemaApplied(tx);
  const { rows } = await tx.execute(sql`
    WITH prompts AS (
      SELECT id, node_attempt_id, prompt_dispatch_key FROM run_messages
      WHERE run_id = ${runId} AND role = 'user' AND prompt_dispatch_key IS NOT NULL
        AND id = ANY(${sql.param(page.map((m) => m.id))}::text[])
    )
    ${
      brain
        ? sql`SELECT s.id, false AS manifest, m.id AS message_id
      FROM prompts m JOIN brain_snapshot_dispatches d USING (prompt_dispatch_key)
      JOIN brain_snapshots s ON s.id = d.snapshot_id AND s.run_id = ${runId}
        AND s.node_attempt_id IS NOT DISTINCT FROM m.node_attempt_id AND s.trigger = 'ambient'
      UNION ALL`
        : sql``
    }
    SELECT i.id, true AS manifest, m.id AS message_id
    FROM agent_memory_injections i
    JOIN (${vaultReceiptCommand}) ON c.id = i.application_receipt_id AND c.run_id = i.run_id
    JOIN prompts m ON ${vaultReceiptPrompt}
    WHERE i.run_id = ${runId} AND i.application_state = 'applied'
    ORDER BY manifest, id
  `);

  if (!rows.length) return result;
  const snapshots = rows.filter((r) => !r.manifest).map((r) => String(r.id));
  const manifests = rows.filter((r) => r.manifest).map((r) => String(r.id));
  const viewer = await loadActiveUserInTx(tx, viewerId);
  const [ambient, vault] = await Promise.all([
    snapshots.length
      ? fetchTargetSnapshots(tx, { kind: "snapshots", snapshotIds: snapshots })
      : [],
    manifests.length
      ? fetchRunVaultInjectionBlocks(
          tx,
          runId,
          sql`id IN (${inListSql(manifests)})`,
        )
      : [],
  ]);
  const { blocks } = await evaluateSnapshotBlocksForViewer(tx, viewer, [
    ...ambient,
    ...vault,
  ]);
  const byId = new Map(blocks.map((b) => [b.snapshotId, b]));

  for (const row of rows) {
    const block = byId.get(
      row.manifest ? `injection:${row.id}` : String(row.id),
    );

    if (!block) continue;
    const messageId = String(row.message_id);
    const prior = result.get(messageId);

    result.set(
      messageId,
      prior
        ? {
            injectedMemory: prior.injectedMemory,
            additionalInjectedMemory: [
              ...(prior.additionalInjectedMemory ?? []),
              block,
            ],
          }
        : { injectedMemory: block },
    );
  }

  return result;
}

export async function loadRunInjectedMemoryForViewer(
  db: ReadDb,
  viewerId: string,
  runId: string,
): Promise<RunMemoryContextResponse> {
  return runInReadTx(db, async (tx) => {
    const runRows = (
      await tx.execute(sql`
        SELECT agent_memory_hash
        FROM runs
        WHERE id = ${runId}
        LIMIT 1
      `)
    ).rows;
    const agentMemoryHash =
      typeof runRows[0]?.agent_memory_hash === "string"
        ? runRows[0].agent_memory_hash
        : null;
    const blocks = await loadInjectedMemoryForViewer(tx, viewerId, {
      kind: "run",
      runId,
    });

    return {
      runId,
      blocks,
      agentMemoryHash,
    };
  });
}

function snapshotUnavailableError(): MaisterError {
  return new MaisterError("PRECONDITION", "Brain snapshot is unavailable", {
    details: { reason: "knowledge_reference_unavailable" },
  });
}

export async function recordBrainSnapshotFeedback(
  db: SqlDatabase,
  user: SessionUser,
  snapshotId: string,
  input: SnapshotFeedbackInput,
): Promise<SnapshotFeedbackResponse> {
  if (!postgresTextSchema.min(1).max(128).safeParse(snapshotId).success) {
    throw new MaisterError("CONFIG", "Invalid snapshot identifier");
  }

  const parsed = snapshotFeedbackInputSchema.safeParse(input);

  if (!parsed.success) {
    throw new MaisterError("CONFIG", "Invalid snapshot feedback input");
  }

  const { itemKey, action } = parsed.data;

  if (!(await isBrainSchemaApplied(db))) {
    throw snapshotUnavailableError();
  }

  return db.transaction(async (tx) => {
    const activeUser = await loadActiveUserInTx(tx, user.id);
    const rows = (
      await tx.execute(sql`
        SELECT id, project_id, company_id, run_id, node_attempt_id, surface,
               librarian_turn_id, space_discussion_turn_id,
               retrieval_mode, rendered_chars, returned_items, dismissed_refs
        FROM brain_snapshots
        WHERE id = ${snapshotId}
        FOR UPDATE
      `)
    ).rows;
    const snapshot = rows[0];

    if (!snapshot) throw snapshotUnavailableError();

    const surface = String(snapshot.surface) as BrainSnapshotSurface;

    if (surface === "librarian") {
      if (typeof snapshot.librarian_turn_id !== "string") {
        throw snapshotUnavailableError();
      }
      const turnRows = (
        await tx.execute(sql`
          SELECT c.user_id
          FROM librarian_turns t
          JOIN librarian_conversations c ON c.id = t.conversation_id
          WHERE t.id = ${snapshot.librarian_turn_id}
          LIMIT 1
        `)
      ).rows;
      const ownerUserId = turnRows[0]?.user_id;

      if (typeof ownerUserId !== "string") throw snapshotUnavailableError();
      if (ownerUserId !== activeUser.id) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Snapshot feedback is restricted to the conversation owner",
        );
      }
    } else if (surface === "space_discussion") {
      if (typeof snapshot.space_discussion_turn_id !== "string") {
        throw snapshotUnavailableError();
      }
      const turnRows = (
        await tx.execute(sql`
          SELECT discussion_id
          FROM space_discussion_turns
          WHERE id = ${snapshot.space_discussion_turn_id}
          LIMIT 1
        `)
      ).rows;
      const discussionId = turnRows[0]?.discussion_id;

      if (typeof discussionId !== "string") throw snapshotUnavailableError();

      try {
        await authorizeDiscussionAccessInTx(
          tx as unknown as Parameters<typeof authorizeDiscussionAccessInTx>[0],
          activeUser,
          discussionId,
        );
      } catch (error) {
        if (isMaisterError(error) && error.code === "PRECONDITION") {
          throw snapshotUnavailableError();
        }
        throw error;
      }
    } else if (
      surface === "flow" ||
      surface === "scratch" ||
      surface === "agent" ||
      surface === "company_agent" ||
      surface === "company_flow"
    ) {
      if (typeof snapshot.run_id !== "string") throw snapshotUnavailableError();

      try {
        await authorizeRunMemoryContextAccess(
          tx,
          activeUser.id,
          snapshot.run_id,
        );
      } catch (error) {
        if (
          isMaisterError(error) &&
          error.code === "PRECONDITION" &&
          error.details?.reason === "run_unavailable"
        ) {
          throw snapshotUnavailableError();
        }
        throw error;
      }
    } else {
      await authorizeKnowledge(
        tx,
        { kind: "user", userId: activeUser.id },
        knowledgeOwner(snapshot),
        "knowledge:read",
      );
    }

    const normalizedSnapshot = normalizeSnapshotRow(snapshot);
    const evaluated = await evaluateSnapshotBlocksForViewer(
      tx,
      activeUser,
      [normalizedSnapshot],
      { includeDismissed: true },
    );
    const targetItem = evaluated.blocks[0]?.items.find(
      (item) => item.itemKey === itemKey,
    );

    if (!targetItem || targetItem.masked || !targetItem.canDismiss) {
      throw new MaisterError(
        "CONFIG",
        "Snapshot feedback itemKey is not in snapshot",
        { details: { reason: "unknown_snapshot_item" } },
      );
    }

    if (action === "dismiss") {
      const refJson = JSON.stringify([itemKey]);

      await tx.execute(sql`
        UPDATE brain_snapshots
        SET dismissed_refs = CASE
          WHEN dismissed_refs @> ${refJson}::jsonb THEN dismissed_refs
          ELSE dismissed_refs || ${refJson}::jsonb
        END
        WHERE id = ${snapshotId}
      `);
    }

    log.info(
      { snapshotId, userId: activeUser.id, action },
      "[SnapshotFeedback.record] recorded snapshot feedback",
    );

    return {
      snapshotId,
      itemKey,
      action,
    };
  });
}
