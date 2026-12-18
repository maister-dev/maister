import "server-only";

import type { BuiltInSourceKind } from "./chunkers/types";

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import picomatch from "picomatch";
import pino from "pino";
import { z } from "zod";

import { defaultChunkerIdForKind, detectSourceKind } from "./chunkers/registry";
import { sha256 } from "./codec";
import {
  brainSourceInputsForProfile,
  normalizeBrainIndexingProfile,
  type BrainIndexingProfile,
} from "./indexing-profiles";

import { workbenchMaxFileBytes } from "@/lib/instance-config";
import { MaisterError } from "@/lib/errors";
import { SourceInspectionError } from "@/lib/source-availability";
import {
  listTree,
  readBlob,
  repoRelPathSchema,
  verifyTrackedPathAbsent,
} from "@/lib/worktree";

const log = pino({
  name: "brain:sources",
  level: process.env.LOG_LEVEL ?? "info",
});

export const BRAIN_SOURCE_CHUNKER_VERSION = "1";
export const BRAIN_SOURCE_MAX_GLOB_MATCHES = 200;
export const BRAIN_SOURCE_MAX_TOTAL_BYTES = 2_000_000;

const BRAIN_SOURCE_KINDS = [
  "repo_file",
  "markdown",
  "html",
  "openapi",
  "asyncapi",
  "sql",
  "flow_yaml",
  "package_yaml",
  "agent_md",
  "code",
  "text",
] as const satisfies readonly BuiltInSourceKind[];

const sourceInputSchema = z
  .object({
    kind: z.enum(BRAIN_SOURCE_KINDS).optional(),
    path: z.string().min(1).max(512).optional(),
    chunkerId: z.string().min(1).max(80).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export type SourcesDb = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export interface BrainSourceInput {
  kind?: BuiltInSourceKind;
  path?: string;
  chunkerId?: string;
  enabled?: boolean;
}

export interface CreateBrainSourceArgs {
  projectId: string;
  repoPath: string;
  mainBranch: string;
  input: BrainSourceInput;
}

export interface UpdateBrainSourceArgs extends CreateBrainSourceArgs {
  sourceId: string;
}

export interface BrainSourceDto {
  id: string;
  kind: BuiltInSourceKind;
  path: string;
  chunkerId: string;
  chunkerVersion: string;
  enabled: boolean;
  sourceHash: string | null;
  lastIndexedAt: Date | string | null;
  lastError: Record<string, unknown> | null;
  indexedFileCount: number;
  indexedFilePaths: string[];
  chunkCount: number;
}

export interface SourceContent {
  path: string;
  content: string;
  sourceHash: string;
}

export interface SourceContentSet {
  files: SourceContent[];
  sourceHash: string;
}

const DEFAULT_SOURCE_INPUTS = brainSourceInputsForProfile("docs");

function toBrainSourceDto(row: Record<string, unknown>): BrainSourceDto {
  return {
    id: String(row.id),
    kind: row.kind as BuiltInSourceKind,
    path: String(row.path),
    chunkerId: String(row.chunker_id),
    chunkerVersion: String(row.chunker_version),
    enabled: Boolean(row.enabled),
    sourceHash: (row.source_hash as string | null) ?? null,
    lastIndexedAt: (row.last_indexed_at as Date | string | null) ?? null,
    lastError: (row.last_error as Record<string, unknown> | null) ?? null,
    indexedFileCount: Number(row.indexed_file_count ?? 0),
    indexedFilePaths: textArrayOf(row.indexed_file_paths),
    chunkCount: Number(row.chunk_count ?? 0),
  };
}

function textArrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value.filter((item): item is string => typeof item === "string");
}

function parseSourceInput(
  input: BrainSourceInput,
): z.infer<typeof sourceInputSchema> {
  const parsed = sourceInputSchema.safeParse(input);

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      parsed.error.issues[0]?.message ?? "invalid Brain source input",
    );
  }

  return parsed.data;
}

function validateSourcePath(path: string): string {
  const parsed = repoRelPathSchema.safeParse(path);

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `invalid Brain source path "${path}": ${parsed.error.issues[0]?.message ?? "repo-relative path required"}`,
    );
  }

  return parsed.data;
}

export function parseBrainSourceSelector(
  input: string,
): { kind: "literal"; path: string } | { kind: "glob"; path: string } {
  const path = validateSourcePath(input);
  let hasGlob = false;
  let escapedOperator = false;
  const decoded = path.replace(
    /\\([\\*?[\]{}])|([*?[\]{}])/g,
    (match, escaped?: string) => {
      if (escaped === undefined) {
        hasGlob = true;

        return match;
      }

      if (escaped !== "\\") escapedOperator = true;

      return escaped;
    },
  );

  if (hasGlob) return { kind: "glob", path };

  return {
    kind: "literal",
    path: escapedOperator ? validateSourcePath(decoded) : path,
  };
}

interface TrackedGlobMatches {
  readonly trackedMatchCount: number;
  readonly matchedPaths: string[];
}

async function listTrackedGlobMatches(args: {
  repoPath: string;
  ref: string;
  dir: string;
  sourcePath: string;
  isMatch: (path: string) => boolean;
  excludedPaths: ReadonlySet<string>;
  maxMatches?: number;
}): Promise<TrackedGlobMatches> {
  const matchedPaths: string[] = [];
  let trackedMatchCount = 0;

  function rejectOverLimit(): never {
    log.warn(
      {
        path: args.sourcePath,
        ref: args.ref,
        matchCount: matchedPaths.length,
        maxMatches: args.maxMatches,
        reason: "glob_match_limit",
      },
      "brain source glob rejected",
    );

    throw new MaisterError(
      "PRECONDITION",
      `Brain source glob "${args.sourcePath}" matched ${matchedPaths.length} tracked files at ${args.ref}; limit is ${args.maxMatches}`,
    );
  }

  async function visit(dir: string): Promise<void> {
    const tree = await listTree({ repo: args.repoPath, ref: args.ref, dir });

    if (!tree) {
      if (
        dir &&
        dir === args.dir &&
        (await verifyTrackedPathAbsent(args.repoPath, args.ref, dir))
      ) {
        return;
      }
      throw new SourceInspectionError(
        "incomplete",
        "Brain source enumeration interrupted",
      );
    }

    for (const entry of tree.entries) {
      const nextPath = dir === "" ? entry.name : `${dir}/${entry.name}`;

      if (entry.type === "dir") {
        await visit(nextPath);
      } else if (args.isMatch(nextPath)) {
        trackedMatchCount += 1;

        if (!args.excludedPaths.has(nextPath)) {
          matchedPaths.push(nextPath);

          if (
            args.maxMatches !== undefined &&
            matchedPaths.length > args.maxMatches
          ) {
            rejectOverLimit();
          }
        }
      }
    }
  }

  await visit(args.dir);

  return {
    trackedMatchCount,
    matchedPaths: matchedPaths.sort(),
  };
}

export async function listBrainSourceMatchedPaths(args: {
  repoPath: string;
  ref: string;
  path: string;
  excludePaths?: readonly string[];
  maxMatches?: number;
}): Promise<TrackedGlobMatches> {
  const { kind, path } = parseBrainSourceSelector(args.path);

  if (kind === "literal") {
    await readBrainSourceContent({
      repoPath: args.repoPath,
      ref: args.ref,
      path,
    });

    return { trackedMatchCount: 1, matchedPaths: [path] };
  }

  const isMatch = picomatch(path, { dot: true });
  const excludedPaths = new Set(
    (args.excludePaths ?? []).map((excludedPath) =>
      validateSourcePath(excludedPath),
    ),
  );
  const result = await listTrackedGlobMatches({
    repoPath: args.repoPath,
    ref: args.ref,
    dir: globSearchRoot(path),
    sourcePath: path,
    isMatch,
    excludedPaths,
    maxMatches: args.maxMatches,
  });

  if (result.trackedMatchCount === 0) {
    throw new SourceInspectionError(
      "verified_absent",
      `Brain source glob "${path}" matched no tracked files at ${args.ref}`,
    );
  }

  return result;
}

function globSearchRoot(path: string): string {
  const firstGlobIndex = path.search(/[*?[\]{}]/);

  if (firstGlobIndex === -1)
    return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

  const fixedPrefix = path.slice(0, firstGlobIndex);
  const lastSlashIndex = fixedPrefix.lastIndexOf("/");

  if (lastSlashIndex === -1) return "";

  return fixedPrefix.slice(0, lastSlashIndex);
}

function hashSourceContentSet(files: readonly SourceContent[]): string {
  return sha256(
    files.map((file) => `${file.path}\0${file.sourceHash}`).join("\0"),
  );
}

export async function readBrainSourceContent(args: {
  repoPath: string;
  ref: string;
  path: string;
  maxBytes?: number;
}): Promise<SourceContent> {
  const path = validateSourcePath(args.path);

  const blob = await readBlob({
    repo: args.repoPath,
    ref: args.ref,
    path,
    maxBytes: args.maxBytes ?? workbenchMaxFileBytes(),
  });

  if (blob.kind === "text") {
    return {
      path,
      content: blob.content,
      sourceHash: sha256(blob.content),
    };
  }

  if (blob.kind === "too-large") {
    throw new MaisterError(
      "PRECONDITION",
      `Brain source "${path}" is too large to index (${blob.size} bytes)`,
    );
  }

  if (blob.kind === "binary") {
    throw new MaisterError(
      "PRECONDITION",
      `Brain source "${path}" is binary and cannot be indexed`,
    );
  }

  if (await verifyTrackedPathAbsent(args.repoPath, args.ref, path)) {
    throw new SourceInspectionError(
      "verified_absent",
      `Brain source "${path}" is not a tracked text file at ${args.ref}`,
    );
  }
  throw new SourceInspectionError(
    "incomplete",
    "Brain source content is unreadable",
  );
}

export async function readBrainSourceContents(args: {
  repoPath: string;
  ref: string;
  path: string;
  maxBytes?: number;
  excludePaths?: readonly string[];
  maxMatches?: number;
  maxTotalBytes?: number;
}): Promise<SourceContentSet> {
  const { kind, path } = parseBrainSourceSelector(args.path);

  if (kind === "literal") {
    const content = await readBrainSourceContent({ ...args, path });

    return { files: [content], sourceHash: content.sourceHash };
  }

  const { matchedPaths } = await listBrainSourceMatchedPaths(args);

  if (matchedPaths.length === 0) {
    return { files: [], sourceHash: hashSourceContentSet([]) };
  }

  return readBrainSourceFiles({
    ...args,
    paths: matchedPaths,
    sourcePath: path,
  });
}

export async function readBrainSourceFiles(args: {
  repoPath: string;
  ref: string;
  paths: readonly string[];
  sourcePath?: string;
  maxBytes?: number;
  maxTotalBytes?: number;
}): Promise<SourceContentSet> {
  const files: SourceContent[] = [];
  const maxTotalBytes = args.maxTotalBytes ?? BRAIN_SOURCE_MAX_TOTAL_BYTES;
  let totalBytes = 0;

  for (const filePath of args.paths) {
    const file = await readBrainSourceContent({
      ...args,
      path: filePath,
    }).catch((error: unknown) => {
      if (
        error instanceof SourceInspectionError &&
        error.category === "verified_absent"
      ) {
        throw new SourceInspectionError(
          "incomplete",
          "A listed Brain file disappeared",
          error,
        );
      }
      throw error;
    });

    totalBytes += Buffer.byteLength(file.content, "utf8");

    if (totalBytes > maxTotalBytes) {
      log.warn(
        {
          path: args.sourcePath ?? filePath,
          ref: args.ref,
          totalBytes,
          maxTotalBytes,
          reason: "glob_total_bytes_limit",
        },
        "brain source glob rejected",
      );

      throw new MaisterError(
        "PRECONDITION",
        `Brain source "${args.sourcePath ?? filePath}" exceeds the aggregate indexed byte limit (${totalBytes}/${maxTotalBytes})`,
      );
    }

    files.push(file);
  }

  return {
    files,
    sourceHash: hashSourceContentSet(files),
  };
}

async function assertSourceReadable(args: {
  repoPath: string;
  ref: string;
  path: string;
}): Promise<void> {
  await listBrainSourceMatchedPaths(args);
}

function shouldValidateSourceUpdate(args: {
  current: BrainSourceDto;
  input: z.infer<typeof sourceInputSchema>;
  path: string;
  kind: BuiltInSourceKind;
  chunkerId: string;
}): boolean {
  const sourceShapeChanged =
    args.path !== args.current.path ||
    args.kind !== args.current.kind ||
    args.chunkerId !== args.current.chunkerId;
  const nextEnabled = args.input.enabled ?? args.current.enabled;

  return nextEnabled || sourceShapeChanged;
}

export async function listBrainSources(
  db: SourcesDb,
  projectId: string,
): Promise<BrainSourceDto[]> {
  return readBrainSources(db, projectId, sql``, sql``);
}

export async function listBrainSourcesPage(
  db: SourcesDb,
  projectId: string,
  query: string,
  page: number,
  readerVisibility: SQL,
) {
  const pageSize = 20;
  const filter = query
    ? sql`AND strpos(lower(s.path), lower(${query})) > 0`
    : sql``;
  const rows = await readBrainSources(
    db,
    projectId,
    sql`AND (${readerVisibility}) ${filter}`,
    sql`LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}`,
  );

  return { sources: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
}

async function readBrainSources(
  db: SourcesDb,
  projectId: string,
  filter: SQL,
  paging: SQL,
): Promise<BrainSourceDto[]> {
  const rows = await db.execute(sql`
    SELECT s.id, s.kind, s.path, s.chunker_id, s.chunker_version, s.enabled,
           s.source_hash, s.last_indexed_at, s.last_error,
           count(DISTINCT c.path)::int AS indexed_file_count,
           COALESCE(
             array_agg(DISTINCT c.path ORDER BY c.path)
               FILTER (WHERE c.path IS NOT NULL),
             ARRAY[]::text[]
           ) AS indexed_file_paths,
           count(c.id)::int AS chunk_count
    FROM brain_sources s
    LEFT JOIN brain_chunks c ON c.source_id = s.id
    WHERE s.project_id = ${projectId} AND s.chunker_id <> 'native_submission' AND (s.source_restrictions IS NULL OR s.source_restrictions='[]'::jsonb) ${filter}
    GROUP BY s.id
    ORDER BY s.created_at ASC, s.path ASC, s.id ASC
    ${paging}
  `);

  return rows.rows.map(toBrainSourceDto);
}

export async function createBrainSource(
  db: SourcesDb,
  args: CreateBrainSourceArgs,
): Promise<BrainSourceDto> {
  const input = parseSourceInput(args.input);

  if (!input.path) {
    throw new MaisterError("CONFIG", "Brain source path is required");
  }

  const path = validateSourcePath(input.path);
  const kind = input.kind ?? detectSourceKind(path);
  const chunkerId = input.chunkerId ?? defaultChunkerIdForKind(kind);

  await assertSourceReadable({
    repoPath: args.repoPath,
    ref: args.mainBranch,
    path,
  });

  const inserted = await db.execute(sql`
    INSERT INTO brain_sources
      (id, project_id, kind, path, chunker_id, chunker_version, enabled,
       profile_managed)
    VALUES
      (${randomUUID()}, ${args.projectId}, ${kind}, ${path}, ${chunkerId},
       ${BRAIN_SOURCE_CHUNKER_VERSION}, ${input.enabled ?? true}, false)
    ON CONFLICT (project_id, kind, path)
    DO UPDATE SET
      chunker_id = EXCLUDED.chunker_id,
      chunker_version = EXCLUDED.chunker_version,
      enabled = EXCLUDED.enabled,
      profile_managed = false,
      updated_at = now()
    RETURNING id
  `);

  const sourceId = String(inserted.rows[0]?.id);

  log.info(
    { projectId: args.projectId, sourceId, kind, path, reason: "create" },
    "brain source saved",
  );

  return getBrainSource(db, args.projectId, sourceId);
}

export async function updateBrainSource(
  db: SourcesDb,
  args: UpdateBrainSourceArgs,
): Promise<BrainSourceDto> {
  const current = await getBrainSource(db, args.projectId, args.sourceId);
  const input = parseSourceInput(args.input);
  const path = validateSourcePath(input.path ?? current.path);
  const kind = input.kind ?? current.kind;
  const chunkerId = input.chunkerId ?? current.chunkerId;

  const validateReadable = shouldValidateSourceUpdate({
    current,
    input,
    path,
    kind,
    chunkerId,
  });

  if (validateReadable) {
    await assertSourceReadable({
      repoPath: args.repoPath,
      ref: args.mainBranch,
      path,
    });
  } else {
    log.info(
      {
        projectId: args.projectId,
        sourceId: args.sourceId,
        kind,
        path,
        reason: "disable_metadata_only",
      },
      "brain source readability validation skipped",
    );
  }

  await db.execute(sql`
    UPDATE brain_sources
    SET kind = ${kind},
        path = ${path},
        chunker_id = ${chunkerId},
        chunker_version = ${BRAIN_SOURCE_CHUNKER_VERSION},
        enabled = ${input.enabled ?? current.enabled},
        updated_at = now()
    WHERE id = ${args.sourceId} AND project_id = ${args.projectId} AND chunker_id <> 'native_submission' AND (source_restrictions IS NULL OR source_restrictions='[]'::jsonb)
  `);

  log.info(
    {
      projectId: args.projectId,
      sourceId: args.sourceId,
      kind,
      path,
      reason: "update",
    },
    "brain source updated",
  );

  return getBrainSource(db, args.projectId, args.sourceId);
}

export async function deleteBrainSource(
  db: SourcesDb,
  args: { projectId: string; sourceId: string },
): Promise<void> {
  const deleted = await db.execute(sql`
    DELETE FROM brain_sources
    WHERE id = ${args.sourceId} AND project_id = ${args.projectId} AND chunker_id <> 'native_submission' AND (source_restrictions IS NULL OR source_restrictions='[]'::jsonb)
    RETURNING id, kind, path
  `);

  if (deleted.rows.length === 0) {
    throw new MaisterError("PRECONDITION", "Brain source not found");
  }

  const row = deleted.rows[0];

  log.info(
    {
      projectId: args.projectId,
      sourceId: args.sourceId,
      kind: row.kind,
      path: row.path,
      reason: "delete",
    },
    "brain source deleted",
  );
}

export async function enqueueBrainSourceReindex(
  db: SourcesDb,
  args: {
    projectId: string;
    sourceId: string;
    reason?: "manual" | "event" | "chunker_upgrade";
  },
): Promise<string> {
  await getBrainSource(db, args.projectId, args.sourceId);

  const existing = await db.execute(sql`
    SELECT id
    FROM brain_index_jobs
    WHERE project_id = ${args.projectId}
      AND source_id = ${args.sourceId}
      AND status IN ('queued', 'running')
    ORDER BY created_at ASC
    LIMIT 1
  `);

  if (existing.rows.length > 0) {
    const jobId = String(existing.rows[0]?.id);

    log.info(
      {
        projectId: args.projectId,
        sourceId: args.sourceId,
        jobId,
        reason: args.reason ?? "manual",
        outcome: "existing_live_job",
      },
      "brain source reindex already queued",
    );

    return jobId;
  }

  const inserted = await db.execute(sql`
    INSERT INTO brain_index_jobs (id, project_id, source_id, reason, status)
    VALUES (
      ${randomUUID()},
      ${args.projectId},
      ${args.sourceId},
      ${args.reason ?? "manual"},
      'queued'
    )
    RETURNING id
  `);
  const jobId = String(inserted.rows[0]?.id);

  log.info(
    {
      projectId: args.projectId,
      sourceId: args.sourceId,
      jobId,
      reason: args.reason ?? "manual",
    },
    "brain source reindex enqueued",
  );

  return jobId;
}

export async function applyBrainIndexingProfile(
  db: SourcesDb,
  args: { projectId: string; profile: BrainIndexingProfile },
): Promise<BrainSourceDto[]> {
  const profile = normalizeBrainIndexingProfile(args.profile);
  const inputs = brainSourceInputsForProfile(profile);
  const keepClauses = inputs.map(
    (source) => sql`(kind = ${source.kind} AND path = ${source.path})`,
  );
  const keepClause =
    keepClauses.length === 0 ? sql`false` : sql.join(keepClauses, sql` OR `);

  await db.execute(sql`
    INSERT INTO brain_project_config (
      project_id,
      home_resolution,
      autonomy_policy,
      indexing_profile
    )
    VALUES (
      ${args.projectId},
      '{}'::jsonb,
      '{}'::jsonb,
      ${profile}
    )
    ON CONFLICT (project_id)
    DO UPDATE SET
      indexing_profile = EXCLUDED.indexing_profile,
      updated_at = now()
  `);

  await db.execute(sql`
    UPDATE brain_sources
    SET enabled = false,
        updated_at = now()
    WHERE project_id = ${args.projectId}
      AND profile_managed = true
      AND NOT (${keepClause})
  `);

  for (const source of inputs) {
    await db.execute(sql`
      INSERT INTO brain_sources
        (id, project_id, kind, path, chunker_id, chunker_version, enabled,
         profile_managed)
      VALUES
        (${randomUUID()}, ${args.projectId}, ${source.kind}, ${source.path},
         ${source.chunkerId}, ${BRAIN_SOURCE_CHUNKER_VERSION}, true, true)
      ON CONFLICT (project_id, kind, path)
      DO UPDATE SET
        chunker_id = EXCLUDED.chunker_id,
        chunker_version = EXCLUDED.chunker_version,
        enabled = true,
        profile_managed = true,
        updated_at = now()
    `);
  }

  log.info(
    {
      projectId: args.projectId,
      profile,
      sourceCount: inputs.length,
    },
    "brain indexing profile applied",
  );

  return listBrainSources(db, args.projectId);
}

export async function enqueueAllBrainSourcesReindex(
  db: SourcesDb,
  args: {
    projectId: string;
    reason?: "manual" | "event" | "chunker_upgrade";
  },
): Promise<string[]> {
  const sources = await listBrainSources(db, args.projectId);
  const jobIds: string[] = [];

  for (const source of sources) {
    if (!source.enabled) continue;

    jobIds.push(
      await enqueueBrainSourceReindex(db, {
        projectId: args.projectId,
        sourceId: source.id,
        reason: args.reason ?? "manual",
      }),
    );
  }

  return jobIds;
}

export async function seedDefaultBrainSources(
  db: SourcesDb,
  projectId: string,
): Promise<BrainSourceDto[]> {
  const created: BrainSourceDto[] = [];

  for (const source of DEFAULT_SOURCE_INPUTS) {
    const inserted = await db.execute(sql`
      INSERT INTO brain_sources
        (id, project_id, kind, path, chunker_id, chunker_version, enabled,
         profile_managed)
      VALUES
        (${randomUUID()}, ${projectId}, ${source.kind}, ${source.path},
         ${source.chunkerId}, ${BRAIN_SOURCE_CHUNKER_VERSION}, true, true)
      ON CONFLICT (project_id, kind, path) DO NOTHING
      RETURNING id
    `);

    if (inserted.rows.length === 0) continue;

    created.push(
      await getBrainSource(db, projectId, String(inserted.rows[0]?.id)),
    );
  }

  return created;
}

export async function seedDefaultBrainSourcesForFirstSetup(
  db: SourcesDb,
  projectId: string,
): Promise<BrainSourceDto[]> {
  const existing = await db.execute(sql`
    SELECT id
    FROM brain_sources
    WHERE project_id = ${projectId} AND chunker_id <> 'native_submission' AND (source_restrictions IS NULL OR source_restrictions='[]'::jsonb)
    LIMIT 1
  `);

  if (existing.rows.length > 0) {
    log.debug(
      { projectId, reason: "existing_sources_present" },
      "brain default source seed skipped",
    );

    return [];
  }

  const config = await db.execute(sql`
    SELECT indexing_profile
    FROM brain_project_config
    WHERE project_id = ${projectId}
  `);
  const profile = normalizeBrainIndexingProfile(
    config.rows[0]?.indexing_profile ?? "docs",
  );

  return applyBrainIndexingProfile(db, { projectId, profile });
}

async function getBrainSource(
  db: SourcesDb,
  projectId: string,
  sourceId: string,
): Promise<BrainSourceDto> {
  const rows = await db.execute(sql`
    SELECT s.id, s.kind, s.path, s.chunker_id, s.chunker_version, s.enabled,
           s.source_hash, s.last_indexed_at, s.last_error,
           count(DISTINCT c.path)::int AS indexed_file_count,
           COALESCE(
             array_agg(DISTINCT c.path ORDER BY c.path)
               FILTER (WHERE c.path IS NOT NULL),
             ARRAY[]::text[]
           ) AS indexed_file_paths,
           count(c.id)::int AS chunk_count
    FROM brain_sources s
    LEFT JOIN brain_chunks c ON c.source_id = s.id
    WHERE s.project_id = ${projectId} AND s.chunker_id <> 'native_submission' AND (s.source_restrictions IS NULL OR s.source_restrictions='[]'::jsonb) AND s.id = ${sourceId}
    GROUP BY s.id
  `);
  const row = rows.rows[0];

  if (!row) {
    throw new MaisterError("PRECONDITION", "Brain source not found");
  }

  return toBrainSourceDto(row);
}
