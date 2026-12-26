import "server-only";

import { requireLocalProjectPath } from "@/lib/project-source";

import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { Db } from "@/lib/execution-host/db";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type {
  StructuredAsk,
  StructuredAskQuestion,
  VersionedStructuredAsk,
  VersionedStructuredAskQuestion,
} from "@/lib/structured-ask";
import type { TokenActor } from "@/lib/tokens/verify";

import { and, eq, gt, ilike, inArray, or, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  requireActiveUserById,
  requireProjectActionForUser,
} from "@/lib/authz";
import { visibleScratchQuestion } from "@/lib/queries/hitl-visibility";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import {
  assertRunKnowledgeDisclosure,
  authorizeRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import {
  hitlRequests,
  projectMembers,
  projects,
  runs,
  tasks,
  users,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  lockProjectReadGrant,
  lockProjectWriteGrant,
} from "@/lib/project-action-authority";
import {
  listEnabledRunnerSummaries,
  listLaunchableFlowSummaries,
} from "@/lib/queries/project-catalog";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import {
  projectUnresolvedStructuredAsk,
  publicStructuredAskAnswers,
  structuredAskDeclaration,
  structuredAskResponseSchema,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";
import {
  isUnavailableReferenceSource,
  readRunRepositoryFiles,
} from "@/lib/runs/external-worktree";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { postgresTextSchema } from "@/lib/text-schema";
import { tokenHasScope } from "@/lib/tokens/scopes";
import {
  visibleRemoteBranches,
  repositoryUnavailable,
} from "@/lib/execution-host/project-repository-view";
import { listVisibleProjectBranches } from "@/lib/scratch-runs/project-git-visibility";

const log = pino({
  name: "structured-ask-options",
  level: process.env.LOG_LEVEL ?? "info",
});

export type StructuredAskOption = { id: string; label: string };
export type StructuredAskLookupLabels = Record<string, Record<string, string>>;
type Reader =
  { kind: "session"; id: string } | { kind: "token"; actor: TokenActor };
type Lookup = Extract<StructuredAskQuestion, { type: "lookup" }>;
type Selectors = { runId: string; hitlRequestId: string; questionId: string };

const inputSchema = z.strictObject({
  q: z.string().max(128),
  limit: z.coerce.number().int().min(1).max(50),
  cursor: z.string().min(1).max(2048).optional(),
});
const cursorSchema = z.strictObject({
  scope: z.string().length(64),
  after: z.string().optional(),
  sourceCursor: z.string().optional(),
});

function readCursor(
  cursor: string | undefined,
  scope: string,
): z.infer<typeof cursorSchema> {
  if (cursor === undefined) return { scope };

  let value: unknown;

  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new MaisterError("CONFIG", "Invalid lookup cursor");
  }
  const parsed = cursorSchema.safeParse(value);

  if (!parsed.success || parsed.data.scope !== scope)
    throw new MaisterError(
      "CONFIG",
      "Lookup cursor does not match the request",
    );

  return parsed.data;
}

function encodeCursor(value: z.infer<typeof cursorSchema>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "Lookup question is unavailable", {
    details: { reason: "structured_ask_lookup_unavailable" },
  });
}

function userId(reader: Reader): string {
  if (reader.kind === "session") return reader.id;
  const actor = reader.actor;

  if (
    actor.publicCredential !== "P" ||
    actor.tokenKind !== "user" ||
    actor.projectId !== null ||
    actor.ownerUserId === null
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Lookup requires a global personal token",
    );

  return actor.ownerUserId;
}

const scopeByCatalog = {
  projects: "projects:read",
  users: "projects:read",
  tasks: "tasks:read",
  branches: "hitl:lookup:repo",
  repo_files: "hitl:lookup:repo",
  flows: "flows:read",
  runners: "runners:read",
  brain_records: "knowledge:read",
} as const;

function choiceUnavailable(): never {
  throw new MaisterError(
    "NEEDS_INPUT",
    "A lookup selection is no longer available",
    {
      details: { reason: "structured_ask_option_unavailable" },
    },
  );
}

/** Recheck submitted IDs on the locked request before the owner writes its answer. */
export async function authorizeRunStructuredAskSelections(
  tx: Db,
  attribution: HumanAnswerAttribution,
  run: LookupScope,
  schema: unknown,
  response: unknown,
): Promise<ReadonlyMap<string, readonly StructuredAskOption[]>> {
  const selections = new Map<string, readonly StructuredAskOption[]>();
  const declaration = structuredAskDeclaration(schema);

  if (declaration === undefined) return selections;
  const form = versionedStructuredAskSchema.parse(declaration);
  const { answers } = structuredAskResponseSchema.parse(response);
  const catalogs = form.sections
    .flatMap<StructuredAskQuestion>(({ questions }) => questions.filter(
      (question): question is Lookup => question.type === "lookup",
    ))
    .filter(
      (question): question is Lookup =>
        question.type === "lookup" &&
        question.source.kind === "server" &&
        Object.hasOwn(answers, question.id),
    );

  if (!catalogs.length) return selections;

  const { ownerUserId: responder } = attribution;
  const recipient =
    attribution.answeredVia === "personal_token"
      ? { kind: "token" as const, tokenId: attribution.tokenId }
      : { kind: "user" as const, userId: responder };
  const credential =
    recipient.kind === "token"
      ? await lockCurrentNativeKnowledgeToken(tx, recipient.tokenId)
      : null;
  const [user] = await tx
    .select({ role: users.role })
    .from(users)
    .where(
      and(
        eq(users.id, responder),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    )
    .for("share");

  if (!user) choiceUnavailable();
  const projectId = run.projectId;
  const brainOwner = lookupBrainOwner(run);

  if (projectId && !(await lockProjectReadGrant(tx, projectId, responder)))
    choiceUnavailable();
  if (recipient.kind === "user" && run.id)
    await authorizeRunKnowledgeDisclosure(tx, recipient, run.id);

  for (const { id, source } of catalogs) {
    if (source.kind !== "server") continue;
    const { catalog } = source;

    if (
      credential &&
      (credential.owner_user_id !== responder ||
        !tokenHasScope(credential.scopes ?? [], scopeByCatalog[catalog]))
    )
      choiceUnavailable();
    const value = answers[id];
    const ids = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : typeof value === "string"
        ? [value]
        : [];

    if (!ids.length) continue;
    if (
      !projectId &&
      catalog !== "projects" &&
      catalog !== "runners" &&
      catalog !== "brain_records"
    )
      choiceUnavailable();
    if (catalog === "tasks" && projectId) {
      const available = await tx
        .select({ id: tasks.id, label: tasks.title })
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), inArray(tasks.id, ids)))
        .for("share");

      if (available.length !== ids.length) choiceUnavailable();
      selections.set(id, available);
      continue;
    }
    if (catalog === "projects") {
      for (const project of [...ids].sort()) {
        if (
          (run.sourceProjectIds && !run.sourceProjectIds.includes(project)) ||
          !(await lockProjectReadGrant(tx, project, responder))
        )
          choiceUnavailable();
      }
      const names = await tx
        .select({ id: projects.id, label: projects.name })
        .from(projects)
        .where(inArray(projects.id, ids));

      if (names.length !== ids.length) choiceUnavailable();
      selections.set(id, names);
      continue;
    }
    if (catalog === "brain_records") {
      if (!brainOwner) choiceUnavailable();
      const visible: StructuredAskOption[] = [];

      for (const recordId of [...ids].sort()) {
        try {
          const option = await readExactBrainOption(
            tx,
            recipient,
            brainOwner,
            recordId,
          );

          if (!option) choiceUnavailable();
          visible.push(option);
        } catch (error) {
          if (isRunKnowledgeUnavailable(error)) choiceUnavailable();
          throw error;
        }
      }
      selections.set(id, visible);
      continue;
    }
    if (
      (catalog === "branches" || catalog === "repo_files") &&
      (!projectId ||
        !(await lockProjectWriteGrant(tx, projectId, responder, [
          "readRepoFiles",
        ])))
    )
      choiceUnavailable();
    const options = await readCatalog(tx, catalog, {
      responder,
      recipient,
      role: user.role,
      projectId,
      q: "",
      limit: ids.length,
      runId: run.id,
    }).catch((error: unknown) => {
      if (
        isMaisterError(error) &&
        error.details?.reason === "structured_ask_lookup_unavailable"
      )
        choiceUnavailable();
      throw error;
    });
    const available = new Set(options.map((option) => option.id));

    if (ids.some((selected) => !available.has(selected))) choiceUnavailable();
    selections.set(
      id,
      options.filter((option) => ids.includes(option.id)),
    );
  }

  return selections;
}

type LookupScope = {
  id?: string;
  projectId: string | null;
  companyId?: string | null;
  sourceProjectIds?: readonly string[];
};

function lookupBrainOwner({ projectId, companyId }: LookupScope) {
  if (projectId) return { kind: "project" as const, projectId };

  return companyId ? { kind: "company" as const, companyId } : null;
}

async function readExactBrainOption(
  db: Db,
  recipient: KnowledgeRecipient,
  owner: NonNullable<ReturnType<typeof lookupBrainOwner>>,
  recordId: string,
): Promise<StructuredAskOption | null> {
  const { record } = await readKnowledgeRecord(db, recipient, { recordId });
  const matches =
    owner.kind === "project"
      ? record.owner.kind === "project" &&
        record.owner.projectId === owner.projectId
      : record.owner.kind === "company" &&
        record.owner.companyId === owner.companyId;

  return matches ? { id: recordId, label: record.title } : null;
}

export async function readVisibleStructuredAskChoices(
  db: Db,
  reader: HumanAnswerAttribution,
  scope: LookupScope,
  form: VersionedStructuredAsk,
  answers: Record<string, unknown>,
): Promise<ReadonlyMap<string, readonly StructuredAskOption[]>> {
  const result = new Map<string, readonly StructuredAskOption[]>();
  const lookupIds = form.sections
    .flatMap<VersionedStructuredAskQuestion>(({ questions }) => questions)
    .filter(
      (question) =>
        question.type === "lookup" && question.source.kind === "server",
    )
    .map(({ id }) => id);

  for (const id of lookupIds) {
    if (!Object.hasOwn(answers, id)) continue;
    try {
      const resolved = await db.transaction((tx) =>
        authorizeRunStructuredAskSelections(tx, reader, scope, form, {
          answers: { [id]: answers[id] },
        }),
      );

      if (resolved.has(id)) result.set(id, resolved.get(id)!);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        !(
          error.details?.reason === "structured_ask_option_unavailable" ||
          error.details?.reason === "structured_ask_lookup_unavailable" ||
          isRunKnowledgeUnavailable(error)
        )
      )
        throw error;
    }
  }

  return result;
}

/** Resolve display values independently of any stored delivery envelope. */
export async function projectStructuredAskAnswer(
  db: Db,
  reader: HumanAnswerAttribution,
  scope: LookupScope,
  form: VersionedStructuredAsk,
  rawResponse: unknown,
): Promise<{
  response: { answers: Record<string, unknown> };
  lookupLabels: StructuredAskLookupLabels;
} | null> {
  const display = publicStructuredAskAnswers(form, rawResponse);

  if (!display) return null;
  const raw = (rawResponse as { answers: Record<string, unknown> }).answers;
  const options = await readVisibleStructuredAskChoices(
    db,
    reader,
    scope,
    form,
    raw,
  );
  const answers = { ...display.response.answers };

  for (const id of options.keys()) answers[id] = raw[id];

  return {
    response: { answers },
    lookupLabels: Object.fromEntries(
      [...options].map(([id, values]) => [
        id,
        Object.fromEntries(
          values.map(({ id: value, label }) => [value, label.slice(0, 256)]),
        ),
      ]),
    ),
  };
}

export async function projectStructuredAskDefaults(
  db: Db, reader: HumanAnswerAttribution, scope: LookupScope,
  source: StructuredAsk, definition?: StructuredAsk,
): Promise<StructuredAsk>;
export async function projectStructuredAskDefaults(
  db: Db, reader: HumanAnswerAttribution, scope: LookupScope,
  source: VersionedStructuredAsk, definition?: VersionedStructuredAsk,
): Promise<VersionedStructuredAsk>;
export async function projectStructuredAskDefaults(
  db: Db,
  reader: HumanAnswerAttribution,
  scope: LookupScope,
  source: VersionedStructuredAsk,
  definition = projectUnresolvedStructuredAsk(source),
): Promise<VersionedStructuredAsk> {
  const suggestions = source.sections
    .flatMap<VersionedStructuredAskQuestion>(({ questions }) => questions)
    .filter(
      (question): question is Lookup =>
        question.type === "lookup" && question.source.kind === "server",
    );
  const safeDefaults = new Map<
    string,
    {
      defaultValue?: Lookup["defaultValue"];
      recommended?: Lookup["recommended"];
    }
  >();

  for (const question of suggestions) {
    const values: {
      defaultValue?: Lookup["defaultValue"];
      recommended?: Lookup["recommended"];
    } = {};

    for (const key of ["defaultValue", "recommended"] as const) {
      const value = question[key];

      if (value === undefined) continue;
      const visible = await readVisibleStructuredAskChoices(
        db,
        reader,
        scope,
        source,
        { [question.id]: value },
      );

      if (visible.has(question.id)) values[key] = value;
    }
    if (Object.keys(values).length) safeDefaults.set(question.id, values);
  }

  return safeDefaults.size
    ? ({
        ...definition,
        sections: definition.sections.map((section) => ({
          ...section,
          questions: section.questions.map((question) =>
            question.type === "lookup"
              ? { ...question, ...safeDefaults.get(question.id) }
              : question,
          ),
        })),
      } as VersionedStructuredAsk)
    : definition;
}

function requireCatalogScope(reader: Reader, question: Lookup): void {
  if (reader.kind === "session" || question.source.kind === "static") return;
  if (
    !tokenHasScope(reader.actor.scopes, scopeByCatalog[question.source.catalog])
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Required lookup catalog grant is missing",
    );
}

export async function readRunStructuredAskOptions(
  db: Db,
  reader: Reader,
  selectors: Selectors,
  query: URLSearchParams,
): Promise<{ items: StructuredAskOption[]; nextCursor: string | null }> {
  const responder = userId(reader);
  const owner = await requireActiveUserById(responder);
  const [row] = await db
    .select({
      schema: hitlRequests.schema,
      projectId: runs.projectId,
      companyId: runs.companyId,
      runKind: runs.runKind,
      scratchSource: hitlRequests.scratchQuestionSource,
      scratchReadyAt: hitlRequests.scratchQuestionReadyAt,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(
      and(
        eq(runs.id, selectors.runId),
        eq(hitlRequests.id, selectors.hitlRequestId),
        visibleScratchQuestion(responder),
      ),
    );

  if (
    !row ||
    (!row.projectId && !row.companyId) ||
    (row.scratchSource && !row.scratchReadyAt)
  )
    unavailable();
  const { projectId, companyId } = row;
  const recipient =
    reader.kind === "session"
      ? { kind: "user" as const, userId: responder }
      : { kind: "token" as const, tokenId: reader.actor.tokenId };
  const authorize = async (): Promise<void> => {
    if (projectId && row.runKind === "scratch")
      await authorizeProjectScratchRun(
        db,
        selectors.runId,
        responder,
        "readScratchRun",
      );
    else if (projectId)
      await requireProjectActionForUser(responder, projectId, "readBoard");
    else await assertCompanyRunReadAccess(db, responder, selectors.runId);
    await assertRunKnowledgeDisclosure(db, recipient, selectors.runId);
  };

  await authorize();

  return readStructuredAskOptionPage(db, {
    reader,
    role: owner.role,
    schema: row.schema,
    query,
    projectId,
    companyId,
    key: selectors.hitlRequestId,
    questionId: selectors.questionId,
    runId: selectors.runId,
    authorize,
  });
}

export async function readStructuredAskOptionPage(
  db: Db,
  input: {
    reader: Reader;
    role: Selection["role"];
    schema: unknown;
    query: URLSearchParams;
    projectId: string | null;
    companyId?: string | null;
    sourceProjectIds?: readonly string[];
    key: string;
    questionId: string;
    runId?: string;
    authorize?: () => Promise<void>;
  },
): Promise<{ items: StructuredAskOption[]; nextCursor: string | null }> {
  const startedAt = performance.now();
  const {
    reader,
    role,
    schema,
    query,
    projectId,
    companyId,
    key,
    questionId,
    runId,
    sourceProjectIds,
  } = input;
  const parsed = inputSchema.safeParse({
    q: query.get("q")?.trim() ?? "",
    limit: query.get("limit") ?? 20,
    cursor: query.get("cursor") ?? undefined,
  });

  if (!parsed.success) throw new MaisterError("CONFIG", "Invalid lookup query");
  const { q, limit } = parsed.data;
  const responder = userId(reader);
  const recipient =
    reader.kind === "session"
      ? { kind: "user" as const, userId: responder }
      : { kind: "token" as const, tokenId: reader.actor.tokenId };
  const form = versionedStructuredAskSchema.safeParse(structuredAskDeclaration(schema));

  if (!form.success) unavailable();
  const question = form.data.sections
    .flatMap<VersionedStructuredAskQuestion>((section) => section.questions)
    .find(
      (field): field is Lookup =>
        field.type === "lookup" && field.id === questionId,
    );

  if (!question) unavailable();
  const { source } = question;

  requireCatalogScope(reader, question);
  const selected = query.getAll("selectedId");
  const exact = z
    .array(
      postgresTextSchema.refine(
        (id) => Boolean(id.trim()) && Array.from(id).length <= 256,
      ),
    )
    .max(32)
    .safeParse(selected);

  if (
    !exact.success ||
    (selected.length &&
      ["q", "cursor", "limit"].some((name) => query.has(name)))
  )
    throw new MaisterError("CONFIG", "Invalid selected lookup IDs");

  const scope = contentDigest({
    key,
    questionId,
    runId: runId ?? null,
    recipient,
    projectId,
    companyId: companyId ?? null,
    sourceProjectIds: sourceProjectIds ?? null,
    q,
    source,
  });
  const cursor = readCursor(parsed.data.cursor, scope);

  const finish = async (
    items: StructuredAskOption[],
    nextCursor: string | null,
  ) => {
    await input.authorize?.();
    if (
      projectId &&
      source.kind === "server" &&
      ["branches", "repo_files"].includes(source.catalog)
    )
      await requireProjectActionForUser(responder, projectId, "readRepoFiles");
    log.debug(
      {
        runId,
        questionOwnerId: key,
        catalog: source.kind === "server" ? source.catalog : "static",
        count: items.length,
        durationMs: Math.round(performance.now() - startedAt),
      },
      "lookup page resolved",
    );

    return { items, nextCursor };
  };

  if (selected.length) {
    const ids = [...new Set(selected)];
    let candidates: readonly StructuredAskOption[];

    if (source.kind === "static") {
      candidates = source.options;
    } else if (source.catalog === "brain_records") {
      const owner = lookupBrainOwner(input);

      if (!owner) unavailable();
      const visible: StructuredAskOption[] = [];

      for (const id of ids) {
        try {
          const option = await readExactBrainOption(db, recipient, owner, id);

          if (option) visible.push(option);
        } catch (error) {
          if (!isRunKnowledgeUnavailable(error)) throw error;
        }
      }
      candidates = visible;
    } else {
      candidates = await readCatalog(db, source.catalog, {
        responder,
        recipient,
        role,
        projectId,
        q: "",
        runId,
        sourceProjectIds,
        limit: ids.length,
        ids,
      });
    }
    const byId = new Map(candidates.map((option) => [option.id, option]));
    const items = ids.flatMap((id) => {
      const option = byId.get(id);

      return option ? [option] : [];
    });

    return finish(items, null);
  }

  if (source.kind === "server" && source.catalog === "brain_records") {
    const owner = lookupBrainOwner(input);

    if (!owner) unavailable();
    const page = await searchKnowledge(db, recipient, {
      owner,
      q,
      limit,
      cursor: cursor.sourceCursor,
    });

    return finish(
      page.items.map(({ id, title }) => ({ id, label: title })),
      page.nextCursor
        ? encodeCursor({ scope, sourceCursor: page.nextCursor })
        : null,
    );
  }

  const candidates =
    source.kind === "static"
      ? source.options
      : await readCatalog(db, source.catalog, {
          responder,
          recipient,
          role,
          projectId,
          q,
          after: cursor.after,
          limit: limit + 1,
          runId,
          sourceProjectIds,
        });
  const search = q.toLowerCase();
  const items = candidates
    .filter(
      (option) =>
        (cursor.after === undefined || option.id > cursor.after) &&
        ((source.kind === "server" && source.catalog === "tasks") ||
          option.label.toLowerCase().includes(search)),
    )
    .toSorted((left, right) =>
      left.id < right.id ? -1 : left.id === right.id ? 0 : 1,
    );
  const page = items.slice(0, limit);
  const last = page.at(-1);

  return finish(
    page,
    last && items.length > limit
      ? encodeCursor({ scope, after: last.id })
      : null,
  );
}

type Catalog = keyof typeof scopeByCatalog;
type Selection = {
  responder: string;
  recipient: KnowledgeRecipient;
  role: Awaited<ReturnType<typeof requireActiveUserById>>["role"];
  projectId: string | null;
  sourceProjectIds?: readonly string[];
  q: string;
  after?: string;
  ids?: string[];
  limit: number;
  runId?: string;
};

async function readCatalog(
  db: Db,
  catalog: Catalog,
  selection: Selection,
): Promise<StructuredAskOption[]> {
  const {
    responder,
    recipient,
    role,
    projectId,
    q,
    after,
    ids,
    limit,
    runId,
    sourceProjectIds,
  } = selection;

  if (!projectId && catalog !== "projects" && catalog !== "runners")
    unavailable();
  switch (catalog) {
    case "brain_records":
      throw new MaisterError(
        "CONFIG",
        "Brain records require their authorized native search",
      );
    case "projects": {
      const visible = await getVisibleProjects(responder, role, db);

      return visible
        .filter(({ id }) => !sourceProjectIds || sourceProjectIds.includes(id))
        .map(({ id, name }) => ({ id, label: name }));
    }
    case "users":
      if (!projectId) unavailable();

      return db
        .select({
          id: users.id,
          label: sql<string>`coalesce(${users.name}, ${users.id})`,
        })
        .from(users)
        .innerJoin(projectMembers, eq(projectMembers.userId, users.id))
        .where(
          and(
            eq(projectMembers.projectId, projectId),
            eq(users.accountStatus, "active"),
            eq(users.mustChangePassword, false),
            inArray(projectMembers.role, ["member", "admin", "owner"]),
          ),
        );
    case "tasks":
      if (!projectId) unavailable();

      return db
        .select({ id: tasks.id, label: tasks.title })
        .from(tasks)
        .where(
          and(
            eq(tasks.projectId, projectId),
            after === undefined ? undefined : gt(tasks.id, after),
            ids
              ? inArray(tasks.id, ids)
              : or(
                  ilike(tasks.title, `%${q.replace(/[\\%_]/g, "\\$&")}%`),
                  eq(tasks.id, q),
                ),
          ),
        )
        .orderBy(tasks.id)
        .limit(limit);
    case "runners": {
      const enabled = await listEnabledRunnerSummaries(db);

      return enabled.map(({ id, adapter, model }) => ({
        id,
        label: `${adapter} · ${model}`,
      }));
    }
    case "flows": {
      if (!projectId) unavailable();
      const enabled = await listLaunchableFlowSummaries(projectId, db);

      return enabled.map(({ id, ref, metadata }) => ({
        id,
        label: metadata?.title ?? ref,
      }));
    }
    case "branches": {
      if (!projectId) unavailable();
      await requireProjectActionForUser(responder, projectId, "readRepoFiles");
      const [project] = await db
        .select({ repo: projects.repoPath, sourceKind: projects.sourceKind })
        .from(projects)
        .where(eq(projects.id, projectId));

      if (!project) unavailable();

      if (project.sourceKind === "remote") {
        const { branches } = await visibleRemoteBranches(db, {
          projectId,
          actorId: responder,
          viewerUserId: null,
        }).catch((error: unknown) => {
          if (repositoryUnavailable(error)) unavailable();
          throw error;
        });
        return branches.map((name) => ({ id: name, label: name }));
      }
      return (
        await listVisibleProjectBranches({
          db,
          projectId,
          repoPath: requireLocalProjectPath(project.repo, "services/structured-ask-options"),
          viewerUserId: null,
        })
      ).map((name) => ({ id: name, label: name }));
    }
    case "repo_files": {
      if (!projectId || !runId) unavailable();
      await requireProjectActionForUser(responder, projectId, "readRepoFiles");
      const [run] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)));

      if (!run) unavailable();
      const files = await readRunRepositoryFiles(db, run, recipient).catch(
        (error: unknown) => {
          if (isUnavailableReferenceSource(error)) unavailable();
          throw error;
        },
      );

      return files.map((path) => ({ id: path, label: path }));
    }
  }
}
