import "server-only";

import type { SqlDatabase, SqlTransaction } from "@/lib/db/sql-types";

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { parse } from "yaml";

import packageMetadata from "../../package.json";

import { MaisterError } from "@/lib/errors-core";
import { postgresTextSchema } from "@/lib/text-schema";

const log = pino({
  name: "memory-authoring",
  level: process.env.LOG_LEVEL ?? "info",
});
const skillPath = "lib/brain/skills/memory-authoring/SKILL.md";
const storedText = postgresTextSchema.min(1).max(32000).regex(/\S/);
const guideSchema = z.object({
  revision: z.string().min(1).max(128),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.enum(["builtin", "override"]),
  text: storedText,
});
const stateSchema = z.object({
  knowledge_language: z.enum(["en", "ru"]),
  authoring_settings_revision: z.number().int().positive(),
  builtin_memory_authoring_revision_id: z.string().nullable(),
  override_memory_authoring_revision_id: z.string().nullable(),
});

export type MemoryAuthoringGuide = Readonly<z.infer<typeof guideSchema>>;
export type KnowledgeLanguage = "en" | "ru";
export type MemoryAuthoringContext = Readonly<{
  guide: MemoryAuthoringGuide;
  language: KnowledgeLanguage;
}>;

export function formatMemoryAuthoringContext(
  context: MemoryAuthoringContext,
): string {
  return (
    `## MAIster memory-authoring (${context.guide.revision})\n\n${context.guide.text}\n\n` +
    `Draft new knowledge in ${context.language === "ru" ? "Russian" : "English"}. Preserve evidence quotations and identifiers verbatim.`
  );
}
export type MemoryAuthoringSettings = Readonly<{
  knowledgeLanguage: KnowledgeLanguage;
  installationRevision: number;
  authoringGuide: MemoryAuthoringGuide;
  builtinAuthoringGuide: MemoryAuthoringGuide;
}>;
export type BundledMemoryAuthoring = Readonly<{
  release: string;
  revision: number;
  text: string;
}>;
export const skillChangeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("publish"), text: storedText }).strict(),
  z.object({ action: z.literal("restore") }).strict(),
]);
export type MemoryAuthoringPatch = Readonly<{
  expectedInstallationRevision: number;
  knowledgeLanguage?: KnowledgeLanguage;
  skillChange?: z.infer<typeof skillChangeSchema>;
}>;

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function readBundledFile(
  path: string,
  fallback?: string,
): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (!fallback || (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;

    return readBundledFile(fallback);
  }
}

async function readBundledMemoryAuthoring(
  root: string,
): Promise<BundledMemoryAuthoring> {
  const text = await readBundledFile(
    join(root, skillPath),
    join(root, "web", skillPath),
  );
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  const header = z
    .object({
      name: z.literal("memory-authoring"),
      metadata: z.object({ revision: z.number().int().positive() }),
    })
    .safeParse(frontmatter ? parse(frontmatter[1]!) : null);

  if (!header.success || !storedText.safeParse(text).success)
    throw new MaisterError(
      "CONFIG",
      "The bundled memory-authoring skill is invalid",
    );

  return {
    release: packageMetadata.version,
    revision: header.data.metadata.revision,
    text,
  };
}

let bundledMemoryAuthoring: Promise<BundledMemoryAuthoring> | undefined;

export function loadBundledMemoryAuthoring(): Promise<BundledMemoryAuthoring> {
  bundledMemoryAuthoring ??= readBundledMemoryAuthoring(process.cwd()).catch(
    (error: unknown) => {
      bundledMemoryAuthoring = undefined;
      throw error;
    },
  );

  return bundledMemoryAuthoring;
}

async function readState(tx: SqlTransaction, lock = false) {
  const [row] = (
    await tx.execute(sql`
    SELECT knowledge_language,authoring_settings_revision,builtin_memory_authoring_revision_id,override_memory_authoring_revision_id
    FROM platform_runtime_settings WHERE id='singleton' ${lock ? sql`FOR UPDATE` : sql.empty()}
  `)
  ).rows;

  return row ? stateSchema.parse(row) : null;
}

export async function readMemoryAuthoringRevision(
  tx: SqlTransaction,
  revision: string,
): Promise<MemoryAuthoringGuide> {
  const [row] = (
    await tx.execute(sql`
    SELECT id AS revision,digest,source,content AS text
    FROM memory_authoring_revisions WHERE id=${revision}
  `)
  ).rows;
  const parsed = guideSchema.safeParse(row);

  if (!parsed.success || digest(parsed.data.text) !== parsed.data.digest)
    throw new MaisterError(
      "PRECONDITION",
      "The recorded memory-authoring revision is unavailable",
    );

  return parsed.data;
}

async function projectSettings(
  tx: SqlTransaction,
  state: z.infer<typeof stateSchema>,
): Promise<MemoryAuthoringSettings> {
  if (!state.builtin_memory_authoring_revision_id)
    throw new MaisterError(
      "PRECONDITION",
      "The current built-in authoring guide is unavailable",
    );
  const builtinAuthoringGuide = await readMemoryAuthoringRevision(
    tx,
    state.builtin_memory_authoring_revision_id,
  );
  const authoringGuide = state.override_memory_authoring_revision_id
    ? await readMemoryAuthoringRevision(
        tx,
        state.override_memory_authoring_revision_id,
      )
    : builtinAuthoringGuide;

  return {
    builtinAuthoringGuide,
    authoringGuide,
    knowledgeLanguage: state.knowledge_language,
    installationRevision: state.authoring_settings_revision,
  };
}

function builtInNumber(revision: string): number {
  const parsed = /^builtin:(\d+):[a-f0-9]{64}$/.exec(revision);

  if (!parsed || !Number.isSafeInteger(Number(parsed[1])))
    throw new MaisterError(
      "PRECONDITION",
      "The built-in authoring guide revision is invalid",
    );

  return Number(parsed[1]);
}

export async function activateBundledMemoryAuthoring(
  tx: SqlTransaction,
  bundle: BundledMemoryAuthoring,
): Promise<MemoryAuthoringSettings> {
  await tx.execute(sql`
    INSERT INTO platform_runtime_settings(id) VALUES('singleton') ON CONFLICT(id) DO NOTHING
  `);
  const state = await readState(tx, true);

  if (!state)
    throw new MaisterError(
      "PRECONDITION",
      "Platform runtime settings are unavailable",
    );
  const current = state.builtin_memory_authoring_revision_id;
  const sha = digest(bundle.text);
  const revision = `builtin:${bundle.revision}:${sha}`;

  if (current && builtInNumber(current) >= bundle.revision) {
    if (builtInNumber(current) === bundle.revision && current !== revision)
      throw new MaisterError(
        "CONFIG",
        "Increment the built-in skill revision when its text changes",
      );

    return projectSettings(tx, state);
  }
  await tx.execute(sql`
    INSERT INTO memory_authoring_revisions(id,source,digest,content,application_version)
    VALUES(${revision},'builtin',${sha},${bundle.text},${bundle.release}) ON CONFLICT(id) DO NOTHING
  `);
  const next =
    current === null
      ? state.authoring_settings_revision
      : state.authoring_settings_revision + 1;

  await tx.execute(sql`
    UPDATE platform_runtime_settings SET builtin_memory_authoring_revision_id=${revision},authoring_settings_revision=${next}
    WHERE id='singleton'
  `);
  await tx.execute(sql`
    INSERT INTO memory_authoring_decisions(installation_revision,action,revision_id)
    VALUES(${next},'activate_builtin',${revision})
  `);
  log.info(
    {
      installationRevision: next,
      revision,
      source: "builtin",
      hasOverride: !!state.override_memory_authoring_revision_id,
    },
    "memory authoring bundle activated",
  );

  return projectSettings(tx, {
    ...state,
    builtin_memory_authoring_revision_id: revision,
    authoring_settings_revision: next,
  });
}

/** Read installed settings without registering a release or taking a settings lock. */
export async function readInstalledMemoryAuthoringSettings(
  tx: SqlTransaction,
): Promise<MemoryAuthoringSettings> {
  const state = await readState(tx);

  if (!state)
    throw new MaisterError(
      "PRECONDITION",
      "Platform runtime settings are unavailable",
    );

  return projectSettings(tx, state);
}

/** Register the running release before opening Run or turn transactions. */
export async function readMemoryAuthoringSettings(
  db: SqlDatabase,
): Promise<MemoryAuthoringSettings> {
  const bundle = await loadBundledMemoryAuthoring();
  const state = await readState(db);
  const current = state?.builtin_memory_authoring_revision_id;

  if (
    state &&
    current &&
    (current === `builtin:${bundle.revision}:${digest(bundle.text)}` ||
      builtInNumber(current) > bundle.revision)
  )
    return projectSettings(db, state);

  return db.transaction((tx) => activateBundledMemoryAuthoring(tx, bundle));
}

export async function applyMemoryAuthoringPatch(
  tx: SqlTransaction,
  patch: MemoryAuthoringPatch,
  actorUserId: string,
): Promise<void> {
  const state = await readState(tx, true);
  const builtin = state?.builtin_memory_authoring_revision_id;

  if (!state || !builtin)
    throw new MaisterError(
      "PRECONDITION",
      "The current built-in authoring guide is unavailable",
    );
  if (patch.expectedInstallationRevision !== state.authoring_settings_revision)
    throw new MaisterError(
      "CONFLICT",
      "The installation authoring settings changed",
      {
        details: {
          reason: "stale_authoring_settings",
          currentRevision: state.authoring_settings_revision,
        },
      },
    );

  let override = state.override_memory_authoring_revision_id;
  const change = patch.skillChange;
  const language = patch.knowledgeLanguage ?? state.knowledge_language;

  if (change?.action === "publish") {
    const text = storedText.parse(change.text);

    override = `override:${randomUUID()}`;
    await tx.execute(sql`
      INSERT INTO memory_authoring_revisions(id,source,digest,content,application_version,builtin_base_id,created_by)
      VALUES(${override},'override',${digest(text)},${text},${packageMetadata.version},${builtin},${actorUserId})
    `);
  } else if (change?.action === "restore") {
    override = null;
  }
  if (
    override === state.override_memory_authoring_revision_id &&
    language === state.knowledge_language
  )
    return;

  const next = state.authoring_settings_revision + 1;

  await tx.execute(sql`
    UPDATE platform_runtime_settings SET authoring_settings_revision=${next},
      override_memory_authoring_revision_id=${override},knowledge_language=${language},updated_at=now()
    WHERE id='singleton'
  `);
  if (change) {
    await tx.execute(sql`
      INSERT INTO memory_authoring_decisions(installation_revision,action,revision_id,actor_user_id)
      VALUES(${next},${change.action},${override ?? builtin},${actorUserId})
    `);
  }
  log.info(
    {
      installationRevision: next,
      revision: override ?? builtin,
      action: change?.action ?? "language",
      actorUserId,
    },
    "memory authoring settings updated",
  );
}
