import "server-only";

import type {
  KnowledgeDatabase,
  KnowledgeTransaction,
} from "./knowledge-access";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { KnowledgeRecordDto } from "./knowledge-read-types";
import type {
  WorkspaceLinkBinding,
  WorkspaceLinkPage,
} from "./knowledge-workspace-links";
import type { BoundToken } from "@/lib/knowledge-markdown/bindings";

import { timingSafeEqual } from "node:crypto";

import AdmZip from "adm-zip";
import { createTwoFilesPatch } from "diff";
import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  authorizeKnowledge,
  resolveKnowledgePrincipal,
} from "./knowledge-access";
import {
  authorizeDirectEdit,
  createDirectKnowledgeRecord,
  directKnowledgeCreateSchema,
  enqueuePostCommitEmbed,
  updateDirectKnowledgeRecord,
} from "./knowledge-direct";
import {
  configureKnowledgeReadExecution,
  lockKnowledgeWriteConsumer,
} from "./knowledge-disclosure";
import { knowledgeReadPolicyCte } from "./knowledge-query-policy";
import { readKnowledgeRecord } from "./knowledge-records";
import { unavailableKnowledgeReference } from "./knowledge-restrictions";
import { readableWorkspaceRunReferences } from "./knowledge-workspace-sources";
import {
  matchWorkspaceLinkBindings,
  readWorkspaceLinkBindings,
  replaceWorkspaceLinkBindings,
  workspaceLinkResolver,
} from "./knowledge-workspace-links";

import { isUniqueViolation, redactQueryError } from "@/lib/db/pg-error";
import { cursorSignature } from "@/lib/cursor-signature";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  importMaxBytes,
  importMaxEntries,
  importMaxFileBytes,
} from "@/lib/instance-config";
import { captureKnowledgeLinkTokens } from "@/lib/knowledge-markdown/bindings";
import {
  knowledgeLookupKey,
  normalizeKnowledgePath,
  parseKnowledgeMarkdown,
} from "@/lib/knowledge-markdown/codec";
import { MAX_PATH_BYTES } from "@/lib/knowledge-markdown/paths";
import {
  hasUnsupportedSnapshotEmbed,
  parsePortablePage,
  portableRewriteSchema,
  restoreReviewedSnapshotLinks,
  serializePortablePage,
  snapshotManifestPath,
} from "@/lib/knowledge-markdown/snapshot";
import { truncateUtf16 } from "@/lib/utf8";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import { collectImportEntries } from "@/lib/local-packages/import";

const maximumPages = 200;
const log = pino({
  name: "brain:knowledge-snapshot",
  level: process.env.LOG_LEVEL ?? "info",
});
const id = z.string().min(1).max(128);
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(2147483647);
const pathname = z.string().min(1).max(512);
const namespace = "maister.knowledge.snapshot.v1";
const manifest = z.strictObject({
  version: z.literal(1),
  projectId: id,
  entries: z
    .array(
      z.strictObject({
        id,
        revision,
        path: pathname,
        hash: checksum,
        rewrites: z.array(portableRewriteSchema).max(768).optional(),
      }),
    )
    .max(maximumPages),
});
const previewToken = z.strictObject({
  actor: id,
  projectId: id,
  archive: checksum,
  plan: checksum,
  until: z.number(),
});
const reference = z.strictObject({
  kind: z.literal("knowledge"),
  id,
  label: z.string(),
  revision,
});
const receiptSchema = z.strictObject({
  created: z.number().int().nonnegative(),
  revised: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  items: z.array(reference).max(maximumPages),
});
const binding = z.object({
  kind: z.enum(["mention", "relation"]),
  token: z.string().nullable(),
  start_offset: z.number().nullable(),
  target_id: id,
  target_revision: revision.nullable(),
  property: z.enum(["depends_on", "related_to"]).nullable(),
});

export const snapshotSelectionSchema = z
  .strictObject({
    projectId: id,
    recordIds: z.array(id).max(maximumPages).default([]),
    folderPaths: z.array(pathname).max(maximumPages).default([]),
  })
  .refine((value) => value.recordIds.length + value.folderPaths.length > 0);
export const snapshotResolutionSchema = z.record(
  pathname,
  z.enum(["keep", "replace"]),
);
export const snapshotDeliveryKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/);
type Selection = z.infer<typeof snapshotSelectionSchema>;
type ImportedPage = ReturnType<typeof parsePortablePage>;
type PlannedContent = Omit<ImportedPage, "path"> & { path: string | null };
type LinkIssue = Readonly<{
  target: string;
  status: "ambiguous" | "missing" | "outside_selection";
}>;
type PlannedTarget = Readonly<{
  ref: SnapshotLinkRef;
  revision: number | null;
  head: number | null;
}>;
type PlannedLinks = Readonly<{
  tokens: readonly BoundToken[];
  targets: readonly (PlannedTarget | null)[];
  issues: readonly LinkIssue[];
}>;
type SnapshotLinkRef = Readonly<
  { kind: "existing"; id: string } | { kind: "incoming"; path: string }
>;
type SnapshotLinkPage = WorkspaceLinkPage &
  Readonly<{
    ref: SnapshotLinkRef;
    revision: number | null;
  }>;
type PlannedPage = {
  path: string;
  outcome: "create" | "edit" | "unchanged" | "conflict" | "unsupported";
  problem?: string;
  current?: KnowledgeRecordDto;
  desired?: PlannedContent;
  occupied?: string;
  baseRevision?: number;
  editedOccurrences?: ReadonlySet<number>;
  sameContents?: boolean;
  links?: PlannedLinks;
};
type Actor = Extract<KnowledgePrincipal, { kind: "user" }>;
type SnapshotInput = Readonly<{ projectId: string; archive: Uint8Array }>;
const pageWriteSchema = directKnowledgeCreateSchema.pick({
  title: true,
  path: true,
  content: true,
  tags: true,
  aliases: true,
  frontmatter: true,
});

function snapshotWriteFields(page: PlannedContent) {
  return {
    title: page.title,
    path: page.path,
    content: page.body,
    tags: page.tags,
    aliases: page.aliases,
    frontmatter: page.frontmatter,
  };
}

function ownerOf(projectId: string) {
  return { kind: "project" as const, projectId };
}

function portableReference(record: KnowledgeRecordDto) {
  return {
    kind: "knowledge" as const,
    id: record.id,
    label: record.title,
    revision: record.revision,
  };
}

function changedPreview(): MaisterError {
  return new MaisterError("CONFLICT", "Refresh and review the current state.", {
    details: { reason: "stale_snapshot_preview" },
  });
}

function oversized(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The collection exceeds the archive limits.",
    { details: { reason: "payload_too_large" } },
  );
}

function archivePaths(
  records: readonly KnowledgeRecordDto[],
): Map<string, string> {
  const paths = new Map<string, string>();
  const reserved = new Set<string>();

  for (const record of records) {
    if (!record.path || /[[\]]/.test(record.path)) continue;
    paths.set(record.id, record.path);
    reserved.add(knowledgeLookupKey(record.path));
  }
  for (const record of records) {
    if (paths.has(record.id)) continue;
    const unfiled = `Unorganized/${contentDigest(record.id).slice(0, 24)}`;
    const stem =
      record.path?.replaceAll("[", "(").replaceAll("]", ")") ?? unfiled;
    let member = stem;
    let suffix = 1;

    while (reserved.has(knowledgeLookupKey(member))) {
      member = stem + "-" + ++suffix;
      if (
        Buffer.byteLength(member) > MAX_PATH_BYTES ||
        Buffer.byteLength(knowledgeLookupKey(member)) > MAX_PATH_BYTES
      )
        member = unfiled + "-" + suffix;
    }
    paths.set(record.id, member);
    reserved.add(knowledgeLookupKey(member));
  }

  return paths;
}

async function readProjectRecord(
  tx: KnowledgeTransaction,
  actor: Actor,
  projectId: string,
  recordId: string,
  exact?: number,
) {
  const [head] = (
    await tx.execute(sql`
    SELECT current_revision FROM brain_items
    WHERE id=${recordId} AND project_id=${projectId} AND status='active'
      AND (expires_at IS NULL OR expires_at > now()) FOR SHARE
  `)
  ).rows;

  if (!head) throw unavailableKnowledgeReference();
  const { record } = await readKnowledgeRecord(tx, actor, {
    recordId,
    ...(exact ? { revision: exact } : {}),
  });

  return record;
}

async function readCompleteProjectRecord(
  ...input: Parameters<typeof readProjectRecord>
) {
  const record = await readProjectRecord(...input);

  if (record.assertionTruncated) throw oversized();

  return record;
}

async function exportRecord(
  tx: KnowledgeTransaction,
  actor: Actor,
  projectId: string,
  origin: string,
  record: KnowledgeRecordDto,
  paths: ReadonlyMap<string, string>,
) {
  const { rows } = await tx.execute(sql`
    SELECT kind,token,start_offset,target_id,target_revision,property FROM brain_workspace_link_occurrences
    WHERE record_id=${record.id} AND revision=${record.revision} AND target_kind='knowledge' AND kind IN('mention','relation')
    ORDER BY occurrence
  `);
  const links = [];

  for (const target of z.array(binding).parse(rows)) {
    if (paths.has(target.target_id) && !target.target_revision) {
      links.push({
        start: target.start_offset,
        property: target.property,
        token: target.token,
        targetPath: paths.get(target.target_id)!,
      });
      continue;
    }
    try {
      const item = await readProjectRecord(
        tx,
        actor,
        projectId,
        target.target_id,
        target.target_revision ?? undefined,
      );
      const href = new URL(`/knowledge/${encodeURIComponent(item.id)}`, origin);

      if (target.target_revision)
        href.searchParams.set("revision", String(item.revision));
      links.push({
        start: target.start_offset,
        property: target.property,
        token: target.token,
        targetPath: href.href,
      });
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.details?.reason !== "knowledge_reference_unavailable"
      )
        throw error;
    }
  }

  const sources: string[] = [];

  for (const entry of record.evidence) {
    if (
      "witness" in entry &&
      (entry.witness.availability === "available" ||
        entry.witness.availability === "stale")
    )
      sources.push(
        new URL(
          `/knowledge/witnesses/${encodeURIComponent(entry.witness.id)}`,
          origin,
        ).href,
      );
  }
  const { references: native } = await readableWorkspaceRunReferences(
    tx,
    actor,
    record,
    {
      projects: [projectId],
      company: false,
    },
  );

  for (const entry of native) {
    const id = encodeURIComponent(entry.id);
    const path =
      entry.kind === "run_result" && entry.revision
        ? `/knowledge/results/${id}/${entry.revision}`
        : `/runs/${id}`;

    sources.push(new URL(path, origin).href);
  }
  const refs = await tx.execute(sql`
    SELECT target_id,target_revision FROM brain_workspace_link_occurrences
    WHERE record_id=${record.id} AND revision=${record.revision} AND kind='source' AND target_kind='knowledge'
    ORDER BY occurrence LIMIT 64
  `);

  for (const entry of refs.rows) {
    if (
      typeof entry.target_id !== "string" ||
      typeof entry.target_revision !== "number"
    )
      continue;
    try {
      const source = await readProjectRecord(
        tx,
        actor,
        projectId,
        entry.target_id,
        entry.target_revision,
      );

      sources.push(
        new URL(
          `/knowledge/${encodeURIComponent(source.id)}?revision=${source.revision}`,
          origin,
        ).href,
      );
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.details?.reason !== "knowledge_reference_unavailable"
      )
        throw error;
    }
  }

  return serializePortablePage({
    id: record.id,
    revision: record.revision,
    path: paths.get(record.id)!,
    body: record.assertion,
    tags: record.tags,
    aliases: record.aliases,
    frontmatter: record.frontmatter,
    links,
    sources,
  });
}

async function readSnapshotSelection(
  tx: KnowledgeTransaction,
  actor: Actor,
  selection: Selection,
) {
  await configureKnowledgeReadExecution(tx, actor.kind);
  await authorizeKnowledge(
    tx,
    actor,
    ownerOf(selection.projectId),
    "knowledge:read",
  );
  const identity = await resolveKnowledgePrincipal(tx, actor, "knowledge:read");
  const folders = selection.folderPaths.map(
    (path) => normalizeKnowledgePath(path).key,
  );
  const scope = knowledgeReadPolicyCte(
    identity,
    sql`
    i.project_id=${selection.projectId} AND i.status='active' AND
    (i.expires_at IS NULL OR i.expires_at > now()) AND
    (i.id=ANY(${sql.param(selection.recordIds)}::text[]) OR EXISTS (
      SELECT FROM unnest(${sql.param(folders)}::text[]) f(path) WHERE starts_with(i.path_key,f.path || '/')
    ))
  `,
  );
  const { rows } = await tx.execute(
    sql`${scope} SELECT id FROM knowledge_readable_records ORDER BY id LIMIT ${maximumPages + 1}`,
  );
  const ids = z
    .array(z.object({ id }))
    .parse(rows)
    .map((row) => row.id);

  if (selection.recordIds.some((requested) => !ids.includes(requested)))
    throw unavailableKnowledgeReference();
  if (ids.length > maximumPages || ids.length + 1 > importMaxEntries())
    throw oversized();

  const records = [];

  for (const recordId of ids)
    records.push(
      await readCompleteProjectRecord(tx, actor, selection.projectId, recordId),
    );

  return { records, identity };
}

export async function previewWorkspaceExport(
  db: KnowledgeDatabase,
  actor: Actor,
  selection: Selection,
) {
  return db.transaction(async (tx) => {
    const { records, identity } = await readSnapshotSelection(
      tx,
      actor,
      selection,
    );
    const ids = records.map(({ id }) => id);
    const scope = knowledgeReadPolicyCte(
      identity,
      sql`i.project_id=${selection.projectId} AND i.status='active'
      AND (i.expires_at IS NULL OR i.expires_at > now()) AND EXISTS (
        SELECT FROM brain_workspace_link_occurrences l
        JOIN brain_items source ON source.id=l.record_id AND source.current_revision=l.revision
        WHERE l.record_id=ANY(${sql.param(ids)}::text[]) AND l.target_id=i.id
          AND l.target_kind='knowledge' AND l.kind IN ('mention','relation') AND l.target_revision IS NULL
      ) AND NOT (i.id=ANY(${sql.param(ids)}::text[]))`,
    );
    const { rows } = await tx.execute(
      sql`${scope} SELECT id,title FROM knowledge_readable_records ORDER BY title,id LIMIT ${maximumPages}`,
    );

    return {
      linkedPages: z.array(z.object({ id, title: z.string() })).parse(rows),
    };
  });
}

export async function exportWorkspaceSnapshot(
  db: KnowledgeDatabase,
  actor: Actor,
  selection: Selection,
  origin: string,
): Promise<Buffer> {
  return db.transaction(async (tx) => {
    const { records } = await readSnapshotSelection(tx, actor, selection);
    const paths = archivePaths(records);

    const zip = new AdmZip();
    const entries = [];
    let total = 0;

    for (const record of records) {
      const path = paths.get(record.id)!;
      const { markdown, rewrites } = await exportRecord(
        tx,
        actor,
        selection.projectId,
        origin,
        record,
        paths,
      );
      const content = Buffer.from(markdown);

      total += content.length;
      if (content.length > importMaxFileBytes() || total > importMaxBytes())
        throw oversized();
      zip.addFile(path + ".md", content);
      entries.push({
        id: record.id,
        revision: record.revision,
        path,
        hash: contentDigest(markdown),
        ...(rewrites.length && { rewrites }),
      });
    }
    const payload = {
      version: 1 as const,
      projectId: selection.projectId,
      entries,
    };
    const signature = cursorSignature(
      namespace,
      JSON.stringify(payload),
    ).toString("hex");
    const header = Buffer.from(JSON.stringify({ payload, signature }, null, 2));

    if (
      header.length > importMaxFileBytes() ||
      total + header.length > importMaxBytes()
    )
      throw oversized();
    zip.addFile(snapshotManifestPath, header);

    const bytes = zip.toBuffer();

    if (bytes.length > importMaxBytes()) throw oversized();
    log.debug(
      {
        projectId: selection.projectId,
        pages: records.length,
        portableNames: records.filter(
          (record) => record.path && record.path !== paths.get(record.id),
        ).length,
      },
      "[FIX:knowledge-snapshot-paths] exported portable member names",
    );

    return bytes;
  });
}

async function parseArchive(input: SnapshotInput) {
  const { source, entries } = await collectImportEntries({
    kind: "archive",
    fileName: "knowledge.zip",
    bytes: input.archive,
  });

  if (source !== "zip")
    throw new MaisterError("CONFIG", "Import requires a ZIP collection");
  if (entries.length > maximumPages + 1) throw oversized();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = new Map<
    string,
    { hash: string; note?: ImportedPage; problem?: string }
  >();
  let signed: z.infer<typeof manifest> | undefined;

  for (const entry of entries) {
    if (entry.path === snapshotManifestPath) {
      if (signed)
        throw new MaisterError(
          "CONFIG",
          "The archive has duplicate snapshot manifests",
        );
      try {
        const { payload, signature } = z
          .strictObject({ payload: manifest, signature: checksum })
          .parse(JSON.parse(decoder.decode(entry.bytes)));
        const expected = cursorSignature(namespace, JSON.stringify(payload));

        if (
          !timingSafeEqual(expected, Buffer.from(signature, "hex")) ||
          payload.projectId !== input.projectId
        ) {
          throw new MaisterError(
            "CONFIG",
            "The snapshot manifest does not match this project",
          );
        }
        signed = payload;
      } catch (error) {
        if (isMaisterError(error)) throw error;
        throw new MaisterError("CONFIG", "The snapshot manifest is invalid", {
          cause: error,
        });
      }
      continue;
    }
    if (files.has(entry.path))
      throw new MaisterError(
        "CONFIG",
        "The archive has duplicate member names",
      );
    if (!entry.path.toLowerCase().endsWith(".md")) {
      files.set(entry.path, { hash: "", problem: "unsupported_file" });
      continue;
    }
    try {
      const text = decoder.decode(entry.bytes);
      const note = parsePortablePage(entry.path, text);

      files.set(entry.path, {
        hash: contentDigest(text),
        note,
        ...(hasUnsupportedSnapshotEmbed(note.body) && {
          problem: "unsupported_embed",
        }),
      });
    } catch (error) {
      if (!(
        isMaisterError(error) ||
        error instanceof TypeError ||
        error instanceof z.ZodError
      ))
        throw error;
      files.set(entry.path, { hash: "", problem: "invalid_markdown" });
    }
  }
  if (files.size > maximumPages) throw oversized();

  return {
    files,
    signed,
    digest: contentDigest(Buffer.from(input.archive).toString("base64")),
  };
}

function projection(record: KnowledgeRecordDto) {
  const parsed = parseKnowledgeMarkdown(record.assertion);

  return {
    path: record.path ?? null,
    title: record.title,
    body: parsed.body,
    frontmatter: (record.frontmatter ?? parsed.frontmatter).replace(
      /\r?\n$/,
      "",
    ),
    tags: record.tags ?? parsed.tags,
    aliases: record.aliases ?? parsed.aliases,
  };
}

function compare(note: PlannedContent) {
  return {
    path: note.path,
    title: note.title,
    body: note.body,
    frontmatter: note.frontmatter.replace(/\r?\n$/, ""),
    tags: note.tags,
    aliases: note.aliases,
  };
}

const readableLinkPage = z.object({
  id,
  path_key: z.string().nullable(),
  title: z.string(),
  current_revision: revision,
  aliases: z.array(z.string()).nullable(),
});

function catalogForImport(
  readable: readonly z.infer<typeof readableLinkPage>[],
  plan: readonly PlannedPage[],
) {
  const selected = new Set<string>();
  const preferredPaths = new Map<string, SnapshotLinkPage>();
  const pages = new Map<string, SnapshotLinkPage>(
    readable.map((row) => [
      `record:${row.id}`,
      {
        id: `record:${row.id}`,
        pathKey: row.path_key,
        title: row.title,
        aliases: row.aliases ?? [],
        ref: { kind: "existing", id: row.id },
        revision: row.current_revision,
      },
    ]),
  );

  for (const { path, current, desired, outcome } of plan) {
    const key = current ? `record:${current.id}` : `archive:${path}`;

    // Conflicts keep the live target until the reviewer explicitly replaces it.
    if (desired && (outcome === "create" || outcome === "edit"))
      pages.set(key, {
        id: key,
        pathKey:
          desired.path === null
            ? null
            : normalizeKnowledgePath(desired.path).key,
        title: desired.title,
        aliases: desired.aliases,
        ref: current
          ? { kind: "existing", id: current.id }
          : { kind: "incoming", path },
        revision: current?.revision ?? null,
      });
    const page = pages.get(key);

    if (page && outcome !== "unsupported") {
      selected.add(key);
      // An unchanged archive member can already live at a different path in MAIster.
      preferredPaths.set(knowledgeLookupKey(path), page);
    }
  }

  return {
    pages,
    selected,
    resolve: workspaceLinkResolver([...pages.values()], preferredPaths),
  };
}

function inspectImportLinks(
  entry: PlannedPage,
  tokens: readonly BoundToken[],
  prior: readonly (WorkspaceLinkBinding | null)[],
  { pages, selected, resolve }: ReturnType<typeof catalogForImport>,
): PlannedLinks {
  const issues = new Map<string, LinkIssue>();
  const addIssue = (target: string, status: LinkIssue["status"]) => {
    issues.set(JSON.stringify([target, status]), { target, status });
  };
  const targets = tokens.map((token, index): PlannedTarget | null => {
    const retained = prior[index];
    const result = resolve(token, entry.path);
    const retainedPage = retained
      ? pages.get(`record:${retained.id}`)
      : undefined;
    const page =
      retainedPage ??
      (!retained && result.status === "matched" ? result.page : undefined);

    if (page) {
      if (!selected.has(page.id)) addIssue(token.target, "outside_selection");

      return {
        ref: page.ref,
        revision: retained?.revision ?? null,
        head: page.revision,
      };
    }
    if (retained || result.status !== "external")
      addIssue(
        token.target,
        !retained && result.status === "ambiguous" ? "ambiguous" : "missing",
      );

    return null;
  });

  return { tokens, targets, issues: [...issues.values()] };
}

function markBlockedMoves(plan: readonly PlannedPage[]): boolean {
  const moving = new Set(
    plan.flatMap((entry) =>
      entry.current &&
      entry.outcome === "edit" &&
      entry.current.path !== entry.desired?.path
        ? [entry.current.id]
        : [],
    ),
  );
  let changed = false;

  for (const entry of plan) {
    if (entry.desired && entry.occupied && !moving.has(entry.occupied)) {
      changed = true;
      entry.outcome = "conflict";
      entry.problem = "path_exists";
      entry.desired = undefined;
      entry.links = undefined;
    }
  }

  return changed;
}

async function planImport(
  tx: KnowledgeTransaction,
  actor: Actor,
  projectId: string,
  incoming: Awaited<ReturnType<typeof parseArchive>>,
): Promise<PlannedPage[]> {
  const manifestById = new Map(
    incoming.signed?.entries.map((entry) => [entry.id, entry]),
  );
  const incomingPathCounts = new Map<string, number>();
  const ids = new Set<string>();

  for (const value of incoming.files.values()) {
    const file = value.note;

    if (!file) continue;
    incomingPathCounts.set(
      file.key,
      (incomingPathCounts.get(file.key) ?? 0) + 1,
    );
    if (file.identity) {
      if (ids.has(file.identity.id))
        throw new MaisterError("CONFIG", "The archive repeats a page ID");
      ids.add(file.identity.id);
    }
  }

  const identity = await resolveKnowledgePrincipal(tx, actor, "knowledge:read");
  const scope = knowledgeReadPolicyCte(
    identity,
    sql`i.project_id=${projectId} AND i.status='active'
      AND (i.expires_at IS NULL OR i.expires_at > now())`,
  );
  const { rows } = await tx.execute(sql`
    ${scope} SELECT i.id,i.path_key,i.title,i.current_revision,r.aliases
    FROM knowledge_readable_records i JOIN brain_record_revisions r ON r.record_id=i.id AND r.revision=i.current_revision
    LIMIT 10001
  `);

  if (rows.length > 10000) throw oversized();
  const readable = z.array(readableLinkPage).parse(rows);
  const byPath = new Map(
    readable.flatMap((row) =>
      row.path_key === null ? [] : [[row.path_key, row] as const],
    ),
  );
  const plan: PlannedPage[] = [];

  for (const [member, input] of [...incoming.files].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const note = input.note;
    const path = note?.path ?? member;

    if (!note || input.problem) {
      plan.push({
        path,
        outcome: "unsupported",
        problem: input.problem ?? "invalid_markdown",
      });
      continue;
    }
    const existing = byPath.get(note.key);

    if ((incomingPathCounts.get(note.key) ?? 0) > 1) {
      plan.push({ path, outcome: "conflict", problem: "duplicate_path" });
      continue;
    }
    const selectedId = note.identity?.id ?? existing?.id;
    const current = selectedId
      ? await readCompleteProjectRecord(tx, actor, projectId, selectedId)
      : undefined;
    const base = note.identity
      ? await readCompleteProjectRecord(
          tx,
          actor,
          projectId,
          note.identity.id,
          note.identity.revision,
        )
      : undefined;
    const exported = note.identity
      ? manifestById.get(note.identity.id)
      : undefined;
    const trustworthyBase =
      exported && base && exported.revision === base.revision
        ? exported
        : undefined;
    const baseNote = base ? parseKnowledgeMarkdown(base.assertion) : null;
    const baseHeading = baseNote?.body.match(/^#\s+(.+?)\s*$/m)?.[1];
    // The archive may use a portable filename for a bracketed or unfiled page.
    const basePath =
      base && trustworthyBase?.path === path ? (base.path ?? null) : path;
    const equalToExport = trustworthyBase?.hash === input.hash;
    const unchangedTitle =
      base &&
      trustworthyBase &&
      path === trustworthyBase.path &&
      (note.title === baseHeading ||
        (!baseHeading && note.title === path.split("/").at(-1)));
    const restoration = trustworthyBase?.rewrites
      ? restoreReviewedSnapshotLinks(note, trustworthyBase.rewrites)
      : undefined;
    const editedOccurrences = restoration?.editedOccurrences;
    const desired = {
      ...note,
      ...restoration?.page,
      path: basePath,
      title: unchangedTitle ? base.title : note.title,
    };

    if (
      !desired.body.trim() ||
      !pageWriteSchema.safeParse(snapshotWriteFields(desired)).success
    ) {
      plan.push({ path, outcome: "unsupported", problem: "invalid_markdown" });
      continue;
    }
    if (!current) {
      plan.push({ path, outcome: "create", desired });
      continue;
    }
    const liveHash = contentDigest(projection(current));
    const desiredHash = contentDigest(compare(desired));
    const sameContents = liveHash === desiredHash;
    const target = {
      current,
      desired,
      baseRevision: base?.revision,
      editedOccurrences,
      sameContents,
    };

    if (
      !editedOccurrences?.size &&
      (sameContents ||
        (equalToExport && trustworthyBase?.path === path) ||
        (base && desiredHash === contentDigest(projection(base))))
    ) {
      plan.push({ path, outcome: "unchanged", ...target });
      continue;
    }
    try {
      await authorizeDirectEdit(
        tx,
        actor,
        current.owner,
        current.kind,
        current.visibility === "restricted" ? current.id : undefined,
      );
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "UNAUTHORIZED") throw error;
      plan.push({
        path,
        outcome: "unsupported",
        problem: "insufficient_edit_access",
        current,
      });
      continue;
    }
    const destination =
      basePath === null ? undefined : byPath.get(knowledgeLookupKey(basePath));
    const occupied =
      destination && destination.id !== current.id ? destination.id : undefined;

    if (!base || base.revision !== current.revision) {
      plan.push({
        path,
        outcome: "conflict",
        problem: base ? "both_changed" : "existing_editable_path",
        occupied,
        ...target,
      });
      continue;
    }
    plan.push({ path, outcome: "edit", occupied, ...target });
  }

  const checks = [];

  for (const entry of plan) {
    if (!entry.desired || entry.outcome === "unchanged") continue;
    const tokens = captureKnowledgeLinkTokens({
      assertion: entry.desired.body,
      frontmatter: entry.desired.frontmatter,
    });

    if (tokens.length === 0) continue;
    const priorRevision = entry.baseRevision ?? entry.current?.revision;
    const currentBindings =
      entry.current && entry.sameContents && entry.editedOccurrences?.size
        ? matchWorkspaceLinkBindings(
            tokens,
            await readWorkspaceLinkBindings(
              tx,
              entry.current.id,
              entry.current.revision,
            ),
          )
        : null;
    const prior =
      entry.current && priorRevision
        ? (currentBindings && priorRevision === entry.current.revision
            ? currentBindings
            : matchWorkspaceLinkBindings(
                tokens,
                await readWorkspaceLinkBindings(
                  tx,
                  entry.current.id,
                  priorRevision,
                ),
              )
          ).map((binding, index) =>
            entry.editedOccurrences?.has(index) ? null : binding,
          )
        : [];

    checks.push({ entry, tokens, prior, currentBindings });
  }
  // Skipping a new or moved page can leave other pages with a missing target.
  let catalogChanged = true;

  while (catalogChanged) {
    catalogChanged = markBlockedMoves(plan);
    const catalog = catalogForImport(readable, plan);

    for (const { entry, tokens, prior, currentBindings } of checks) {
      if (!entry.desired || entry.outcome === "unchanged") continue;
      entry.links = inspectImportLinks(entry, tokens, prior, catalog);
      const ambiguous = entry.links.issues.some(
        ({ status }) => status === "ambiguous",
      );
      const missing = entry.links.issues.some(
        ({ status }) => status === "missing",
      );

      if (!ambiguous && !missing) {
        if (
          currentBindings &&
          entry.links.targets.every((target, index) => {
            const current = currentBindings[index];

            return target === null
              ? !current
              : target.ref.kind === "existing" &&
                  target.ref.id === current?.id &&
                  target.revision === current.revision;
          })
        ) {
          entry.outcome = "unchanged";
          entry.problem = undefined;
          entry.links = undefined;
        }
        continue;
      }
      catalogChanged ||= entry.outcome === "create" || entry.outcome === "edit";
      entry.outcome = "conflict";
      entry.problem = ambiguous ? "ambiguous_link" : "missing_link";
      entry.desired = undefined;
    }
  }

  return plan;
}

function reviewedDigest(plan: readonly PlannedPage[]): string {
  return contentDigest(
    plan.map(
      ({ path, outcome, problem, current, desired, occupied, links }) => ({
        path,
        outcome,
        problem: problem ?? null,
        current: current ? portableReference(current) : null,
        desired: desired ? contentDigest(compare(desired)) : null,
        occupied: occupied ?? null,
        links: links ? { targets: links.targets, issues: links.issues } : null,
      }),
    ),
  );
}

async function authorizeImport(
  tx: KnowledgeTransaction,
  actor: Actor,
  projectId: string,
): Promise<void> {
  await authorizeKnowledge(tx, actor, ownerOf(projectId), "knowledge:read");
  await authorizeKnowledge(tx, actor, ownerOf(projectId), "knowledge:propose");
}

export async function previewWorkspaceSnapshot(
  db: KnowledgeDatabase,
  actor: Actor,
  input: SnapshotInput,
) {
  await db.transaction((tx) => authorizeImport(tx, actor, input.projectId));
  const incoming = await parseArchive(input);

  return db.transaction(async (tx) => {
    await configureKnowledgeReadExecution(tx, actor.kind);
    await authorizeImport(tx, actor, input.projectId);
    const plan = await planImport(tx, actor, input.projectId, incoming);

    log.debug(
      {
        projectId: input.projectId,
        pages: plan.length,
        pagesWithLinkIssues: plan.filter((entry) => entry.links?.issues.length)
          .length,
        unsupportedEmbeds: plan.filter(
          (entry) => entry.problem === "unsupported_embed",
        ).length,
      },
      "[FIX:knowledge-snapshot-links] reviewed import destinations",
    );
    const preview = {
      actor: actor.userId,
      projectId: input.projectId,
      archive: incoming.digest,
      plan: reviewedDigest(plan),
      until: Date.now() + 30 * 60_000,
    };

    return {
      previewToken: signCursorPayload(namespace, preview),
      entries: plan.map(
        ({ path, outcome, problem, current, desired, links }) => ({
          path,
          outcome,
          ...(problem && { problem }),
          ...(current && { current: portableReference(current) }),
          ...(links?.issues.length && { linkIssues: links.issues }),
          ...(current &&
            desired &&
            outcome === "conflict" && {
              diff: truncateUtf16(
                createTwoFilesPatch(
                  current.title,
                  desired.title,
                  projection(current).frontmatter +
                    "\n---\n" +
                    projection(current).body,
                  desired.frontmatter + "\n---\n" + desired.body,
                ),
                32000,
              ),
            }),
        }),
      ),
    };
  });
}

export async function applyWorkspaceSnapshot(
  db: KnowledgeDatabase,
  actor: Actor,
  input: SnapshotInput & {
    previewToken: string;
    idempotencyKey: string;
    resolutions: z.infer<typeof snapshotResolutionSchema>;
  },
) {
  await db.transaction((tx) => authorizeImport(tx, actor, input.projectId));
  const incoming = await parseArchive(input);
  const verified = previewToken.safeParse(
    parseCursorPayload(namespace, input.previewToken),
  );

  if (
    !verified.success ||
    verified.data.actor !== actor.userId ||
    verified.data.projectId !== input.projectId
  )
    throw changedPreview();
  const requestDigest = contentDigest({
    archive: incoming.digest,
    resolutions: input.resolutions,
  });

  let shouldEnqueue = false;
  const scheduleEmbedding = (): void => {
    shouldEnqueue = true;
  };
  const receipt = await db
    .transaction(async (tx) => {
      await lockKnowledgeWriteConsumer(tx, actor);
      await authorizeImport(tx, actor, input.projectId);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`knowledge-snapshot:${input.projectId}`},0))`,
      );
      const [prior] = (
        await tx.execute(sql`
      SELECT request_digest,outcome FROM brain_workspace_snapshot_receipts
      WHERE project_id=${input.projectId} AND actor_user_id=${actor.userId} AND delivery_key=${input.idempotencyKey}
    `)
      ).rows;

      if (prior) {
        if (prior.request_digest !== requestDigest) throw changedPreview();
        const result = receiptSchema.parse(prior.outcome);

        for (const item of result.items)
          await readProjectRecord(
            tx,
            actor,
            input.projectId,
            item.id,
            item.revision,
          );

        return result;
      }
      if (
        verified.data.archive !== incoming.digest ||
        verified.data.until < Date.now()
      )
        throw changedPreview();
      await tx.execute(
        sql`SELECT id FROM brain_items WHERE project_id=${input.projectId} ORDER BY id FOR UPDATE`,
      );
      const plan = await planImport(tx, actor, input.projectId, incoming);

      if (reviewedDigest(plan) !== verified.data.plan) throw changedPreview();
      const conflicts = plan.filter(({ outcome }) => outcome === "conflict");

      if (
        Object.keys(input.resolutions).length !== conflicts.length ||
        conflicts.some(
          (entry) =>
            !Object.hasOwn(input.resolutions, entry.path) ||
            (input.resolutions[entry.path] === "replace" && !entry.desired),
        )
      ) {
        log.debug(
          { projectId: input.projectId, conflicts: conflicts.length },
          "[FIX] invalid snapshot resolution set",
        );
        throw changedPreview();
      }

      await tx.execute(
        sql`SET CONSTRAINTS brain_items_project_path_unique DEFERRED`,
      );
      const batch: KnowledgeDatabase = {
        execute: (query) => tx.execute(query),
        transaction: (action) => action(tx),
      };
      const result = {
        created: 0,
        revised: 0,
        unchanged: 0,
        items: [] as z.infer<typeof reference>[],
      };
      const rebind: {
        id: string;
        revision: number;
        links: PlannedLinks;
      }[] = [];
      const createdByPath = new Map<string, string>();
      const owner = ownerOf(input.projectId);

      for (const entry of plan) {
        if (entry.outcome === "unsupported") continue;
        const prior = entry.current;

        if (
          entry.outcome === "unchanged" ||
          input.resolutions[entry.path] === "keep"
        ) {
          result.unchanged++;
          if (prior) result.items.push(portableReference(prior));
          continue;
        }
        const page = entry.desired;

        if (!page) throw changedPreview();
        const idempotencyKey = `snapshot:${contentDigest({ request: input.idempotencyKey, path: entry.path })}`;
        const payload = {
          ...snapshotWriteFields(page),
          idempotencyKey,
        };
        const { record } = prior
          ? await updateDirectKnowledgeRecord(
              batch,
              actor,
              prior.id,
              {
                ...payload,
                expectedRevision: prior.revision,
                reason: "Imported from an Obsidian snapshot",
              },
              scheduleEmbedding,
              entry.editedOccurrences,
            )
          : await createDirectKnowledgeRecord(
              batch,
              actor,
              {
                ...payload,
                owner,
                kind: "observation",
                basis: "unknown",
              },
              scheduleEmbedding,
            );

        if (!prior) createdByPath.set(entry.path, record.id);
        if (entry.links)
          rebind.push({
            id: record.id,
            revision: record.revision,
            links: entry.links,
          });
        result.items.push(portableReference(record));
        if (prior) result.revised++;
        else result.created++;
      }
      for (const { id, revision, links } of rebind) {
        const targets = links.targets.map(
          (target): WorkspaceLinkBinding | null => {
            if (!target) return null;
            const targetId =
              target.ref.kind === "existing"
                ? target.ref.id
                : createdByPath.get(target.ref.path);

            if (!targetId) throw changedPreview();

            return { id: targetId, revision: target.revision };
          },
        );

        await replaceWorkspaceLinkBindings(
          tx,
          id,
          revision,
          links.tokens,
          targets,
        );
      }

      await tx.execute(sql`
      INSERT INTO brain_workspace_snapshot_receipts(project_id,actor_user_id,delivery_key,request_digest,outcome)
      VALUES(${input.projectId},${actor.userId},${input.idempotencyKey},${requestDigest},${JSON.stringify(result)}::jsonb)
    `);

      return result;
    })
    .catch((error: unknown) => {
      if (isUniqueViolation(error, "brain_items_project_path_unique"))
        throw changedPreview();
      throw redactQueryError(error);
    });

  if (shouldEnqueue)
    await enqueuePostCommitEmbed(db, ownerOf(input.projectId), "snapshot");

  return receipt;
}
