import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";

import {
  projectRolesForActions,
  requireActiveSession,
  requireProjectRoleForUser,
} from "@/lib/authz";
import {
  authorizeRunsKnowledgeDisclosure,
  readableKnowledgeRunIds,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  productTaskMaterials,
  productTaskMaterialReceipts,
  productArtifactRevisions,
  projects,
  runMessages,
  runs,
  scratchRuns,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import {
  escapeLike,
  parseTaskRef,
  TASK_SEARCH_PAGE_SIZE,
  TASK_SEARCH_QUERY_MAX,
} from "@/lib/queries/task-search";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import {
  authorizeProjectScratchRun,
  canViewerReadScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertScratchTaskShareConsent } from "@/lib/scratch-runs/visibility-service";
import { createTaskInTransaction } from "@/lib/services/tasks";

const audienceLog = pino({
  name: "product-task-material",
  level: process.env.LOG_LEVEL ?? "info",
});
const digest = (value: unknown): string =>
  createHash("sha256")
    .update(canonicalCommandJson(JSON.parse(JSON.stringify(value))))
    .digest("hex");
const transcriptRoles = ["assistant", "user"] as const;
const discussionMaxBytes = 30_000;

type DiscussionMessage = {
  id: string;
  role: (typeof transcriptRoles)[number];
  content: string;
};
const discussionSelection = {
  id: runMessages.id,
  role: runMessages.role,
  content: sql<string>`left(${runMessages.content}, ${discussionMaxBytes + 1})`,
};

function boundedDiscussion(
  rows: readonly {
    id: string;
    role: string;
    content: string;
  }[],
) {
  const messages = rows.flatMap<DiscussionMessage>((row) =>
    row.role === "user" || row.role === "assistant"
      ? [{ id: row.id, role: row.role, content: row.content }]
      : [],
  );
  const fits = (value: typeof messages) =>
    Buffer.byteLength(canonicalCommandJson(value), "utf8") <=
    discussionMaxBytes;
  const latest = messages.at(-1);

  if (!latest) return { messages: [], excerpt: false };
  if (!fits([latest])) {
    const characters = Array.from(latest.content);
    let low = 0;
    let high = characters.length;
    const prefix = (length: number) => ({
      ...latest,
      content: characters.slice(0, length).join("") + "…",
    });

    while (low < high) {
      const middle = Math.ceil((low + high) / 2);

      if (fits([prefix(middle)])) low = middle;
      else high = middle - 1;
    }

    return { messages: [prefix(low)], excerpt: true };
  }
  let first = messages.length - 1;

  while (first > 0 && fits(messages.slice(first - 1))) first--;

  return { messages: messages.slice(first), excerpt: first > 0 };
}

export const productTaskMaterialSchema = z
  .object({
    intentKey: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/),
    runId: z.string().uuid(),
    confirmShare: z.literal(true).optional(),
    revisionId: z.string().uuid().optional(),
    discussion: z
      .object({
        messageIds: z
          .array(z.string().min(1).max(128))
          .min(1)
          .max(20)
          .refine((ids) => new Set(ids).size === ids.length),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
    destination: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("create"),
          title: z.string().trim().min(1).max(200),
          description: z.string().max(10_000).optional(),
        })
        .strict(),
      z
        .object({ kind: z.literal("attach"), taskId: z.string().uuid() })
        .strict(),
    ]),
  })
  .strict()
  .refine(({ revisionId, discussion }) => Boolean(revisionId || discussion));

export type ProductTaskMaterialInput = z.infer<
  typeof productTaskMaterialSchema
>;

function transcriptScope(runId: string) {
  return and(
    eq(runMessages.runId, runId),
    inArray(runMessages.role, transcriptRoles),
  );
}

export async function productDiscussionSelection(runId: string) {
  const viewer = await requireActiveSession();

  await authorizeProjectScratchRun(
    getDb() as Db,
    runId,
    viewer.id,
    "readRepoFiles",
    { allowMissingScratchRowForNonScratch: true },
  );
  const access = await authorizePeekRun(viewer.id, runId);

  if (!access.canReadTranscript || !access.run.projectId)
    throw new MaisterError("UNAUTHORIZED", "Discussion unavailable");
  const rows = await getDb()
    .select(discussionSelection)
    .from(runMessages)
    .where(transcriptScope(runId))
    .orderBy(desc(runMessages.sequence), desc(runMessages.id))
    .limit(20);
  const { messages, excerpt } = boundedDiscussion(rows.reverse());

  if (!messages.length) return null;
  if (excerpt)
    audienceLog.debug(
      { runId, count: messages.length },
      "[FIX] bounded discussion selected",
    );

  return {
    messageIds: messages.map((row) => row.id),
    digest: digest(messages),
    count: messages.length,
    excerpt,
  };
}

export async function attachProductTaskMaterial(
  slug: string,
  input: ProductTaskMaterialInput,
) {
  const viewer = await requireActiveSession();
  const db = getDb();
  const [project] = await db
    .select({ id: projects.id, key: projects.taskKey })
    .from(projects)
    .where(and(eq(projects.slug, slug), isNull(projects.archivedAt)));

  if (!project) throw new MaisterError("PRECONDITION", "Project unavailable");

  let commitEvents: {
    promotedVisibility: boolean;
    fromVisibility: string;
    linkedTaskId: string | null;
  } | null = null;

  const write = async (tx: Db) => {
    commitEvents = null;

    // Inspect immutable project scope and runKind unlocked before taking any
    // project or run row locks so unauthorized callers fail closed without lock
    // contention or cross-project existence leaks.
    const [runMeta] = await tx
      .select({ id: runs.id, runKind: runs.runKind })
      .from(runs)
      .where(
        and(
          eq(runs.id, input.runId),
          eq(runs.projectId, project.id),
          isNull(runs.companyId),
          isNull(runs.localPackageId),
        ),
      );

    if (!runMeta) throw unavailableScratchRun();

    await authorizeProjectScratchRun(
      tx,
      runMeta.id,
      viewer.id,
      "readRepoFiles",
      { allowMissingScratchRowForNonScratch: true },
    );

    if (input.destination.kind === "create") {
      // Acquire the native task number allocator lock before taking a shared
      // project authorization lock. Two concurrent creates must not upgrade
      // shared locks on the same project row.
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, project.id))
        .for("no key update");
    }
    const action =
      input.destination.kind === "create" ? "createTask" : "editTask";

    if (
      !(await lockProjectWriteGrant(tx, project.id, viewer.id, [
        "readRepoFiles",
        action,
      ]))
    ) {
      throw new MaisterError("UNAUTHORIZED", "Task or source unavailable");
    }

    const [run] = await tx
      .select({ id: runs.id, runKind: runs.runKind })
      .from(runs)
      .where(
        and(
          eq(runs.id, runMeta.id),
          eq(runs.projectId, project.id),
          isNull(runs.companyId),
          isNull(runs.localPackageId),
        ),
      )
      .for(runMeta.runKind === "scratch" ? "no key update" : "share", {
        noWait: true,
      });

    if (!run) throw unavailableScratchRun();

    let lockedScratch:
      | Pick<
          typeof scratchRuns.$inferSelect,
          "runId" | "visibility" | "linkedTaskId" | "personalMemoryProtectedAt"
        >
      | undefined;

    if (run.runKind === "scratch") {
      const [scratchRow] = await tx
        .select({
          runId: scratchRuns.runId,
          visibility: scratchRuns.visibility,
          linkedTaskId: scratchRuns.linkedTaskId,
          personalMemoryProtectedAt: scratchRuns.personalMemoryProtectedAt,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, run.id))
        .for("update", { noWait: true });

      if (!scratchRow) throw unavailableScratchRun();
      lockedScratch = scratchRow;
    }

    await authorizeProjectScratchRun(tx, run.id, viewer.id, "readRepoFiles", {
      allowMissingScratchRowForNonScratch: true,
    });
    await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId: viewer.id },
      [run.id],
      { noWait: true },
    );

    const key = JSON.stringify([viewer.id, project.id, input.intentKey]);

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 297312))`,
    );
    const { confirmShare, ...materialIntent } = input;
    const requestDigest = digest(materialIntent);
    const [old] = await tx
      .select({
        id: productTaskMaterialReceipts.id,
        hash: productTaskMaterialReceipts.requestDigest,
        taskId: tasks.id,
        number: tasks.number,
        materialIds: productTaskMaterialReceipts.materialIds,
      })
      .from(productTaskMaterialReceipts)
      .innerJoin(tasks, eq(tasks.id, productTaskMaterialReceipts.taskId))
      .where(
        and(
          eq(productTaskMaterialReceipts.actorId, viewer.id),
          eq(productTaskMaterialReceipts.projectId, project.id),
          eq(productTaskMaterialReceipts.intentKey, input.intentKey),
        ),
      );

    if (old) {
      if (old.hash !== requestDigest)
        throw new MaisterError(
          "CONFLICT",
          "This intent already has different input",
        );

      return {
        receiptId: old.id,
        taskId: old.taskId,
        number: old.number,
        materialIds: old.materialIds,
        taskKey: project.key,
        created: false,
        replayed: true,
      };
    }

    if (lockedScratch)
      assertScratchTaskShareConsent({
        runId: run.id,
        viewerUserId: viewer.id,
        visibility: lockedScratch.visibility,
        personalMemoryProtectedAt: lockedScratch.personalMemoryProtectedAt,
        confirmShare,
      });
    const materials: Omit<
      typeof productTaskMaterials.$inferInsert,
      "taskId"
    >[] = [];

    if (input.revisionId) {
      const [revision] = await tx
        .select({
          id: productArtifactRevisions.id,
          artifactId: productArtifactRevisions.artifactId,
        })
        .from(productArtifactRevisions)
        .where(
          and(
            eq(productArtifactRevisions.id, input.revisionId),
            eq(productArtifactRevisions.runId, run.id),
          ),
        )
        .for("share");

      if (!revision?.artifactId)
        throw new MaisterError("PRECONDITION", "Revision unavailable");
      materials.push({
        id: randomUUID(),
        runId: run.id,
        revisionId: revision.id,
        kind: "artifact",
        fingerprint: digest(["artifact", run.id, revision.id]),
      });
    }
    if (input.discussion) {
      const rows = await tx
        .select(discussionSelection)
        .from(runMessages)
        .where(
          and(
            transcriptScope(run.id),
            inArray(runMessages.id, input.discussion.messageIds),
          ),
        )
        .orderBy(asc(runMessages.sequence), asc(runMessages.id))
        .for("share");
      const { messages } = boundedDiscussion(rows);
      const contentDigest = digest(messages);

      if (
        messages.length !== input.discussion.messageIds.length ||
        contentDigest !== input.discussion.digest
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Selected discussion changed. Select it again",
          { details: { reason: "discussion_selection_changed" } },
        );
      }
      materials.push({
        id: randomUUID(),
        runId: run.id,
        kind: "discussion",
        fingerprint: digest(["discussion", run.id, contentDigest]),
        discussion: messages,
      });
    }

    const destination =
      input.destination.kind === "create"
        ? await createTaskInTransaction(
            {
              title: input.destination.title,
              prompt: input.destination.description ?? "",
            },
            { projectId: project.id, actorUserId: viewer.id },
            tx,
          )
        : (
            await tx
              .select({ taskId: tasks.id, number: tasks.number })
              .from(tasks)
              .where(
                and(
                  eq(tasks.id, input.destination.taskId),
                  eq(tasks.projectId, project.id),
                ),
              )
              .for("update")
          )[0];

    if (!destination)
      throw new MaisterError("PRECONDITION", "Task unavailable");
    const materialIds: string[] = [];

    for (const material of materials) {
      const [inserted] = await tx
        .insert(productTaskMaterials)
        .values({ ...material, taskId: destination.taskId })
        .onConflictDoNothing({
          target: [
            productTaskMaterials.taskId,
            productTaskMaterials.fingerprint,
          ],
        })
        .returning({ id: productTaskMaterials.id });
      const id =
        inserted?.id ??
        (
          await tx
            .select({ id: productTaskMaterials.id })
            .from(productTaskMaterials)
            .where(
              and(
                eq(productTaskMaterials.taskId, destination.taskId),
                eq(productTaskMaterials.fingerprint, material.fingerprint),
              ),
            )
        )[0]?.id;

      if (!id) throw new MaisterError("CRASH", "Task material receipt missing");
      materialIds.push(id);
    }
    const receiptId = randomUUID();

    await tx.insert(productTaskMaterialReceipts).values({
      id: receiptId,
      actorId: viewer.id,
      projectId: project.id,
      intentKey: input.intentKey,
      requestDigest,
      taskId: destination.taskId,
      materialIds,
    });

    if (run.runKind === "scratch" && lockedScratch) {
      const now = new Date();
      const promotedVisibility = lockedScratch.visibility !== "project";
      const shouldLinkTask = lockedScratch.linkedTaskId === null;

      if (promotedVisibility || shouldLinkTask) {
        await tx
          .update(scratchRuns)
          .set({
            updatedAt: now,
            ...(promotedVisibility
              ? {
                  visibility: "project" as const,
                  visibilityChangedAt: now,
                  visibilityChangedBy: viewer.id,
                }
              : {}),
            ...(shouldLinkTask ? { linkedTaskId: destination.taskId } : {}),
          })
          .where(eq(scratchRuns.runId, run.id));

        commitEvents = {
          promotedVisibility,
          fromVisibility: lockedScratch.visibility,
          linkedTaskId: shouldLinkTask ? destination.taskId : null,
        };
      }
    }

    return {
      receiptId,
      taskId: destination.taskId,
      number: destination.number,
      taskKey: project.key,
      materialIds,
      created: input.destination.kind === "create",
      replayed: false,
    };
  };
  let result: Awaited<ReturnType<typeof write>>;

  for (let attempt = 1; ; attempt++) {
    try {
      result = await db.transaction(write);
      break;
    } catch (error) {
      if (pgErrorOf(error)?.code !== "55P03") throw error;
      audienceLog.warn(
        { projectId: project.id, runId: input.runId, attempt },
        "[FIX] task material waiting for execution write",
      );
      if (attempt === 5)
        throw new MaisterError("CONFLICT", "Execution is busy. Try again", {
          details: { reason: "run_write_busy" },
        });
      await delay(attempt * 50);
    }
  }
  const fields = {
    projectId: project.id,
    taskId: result.taskId,
    receiptId: result.receiptId,
    count: result.materialIds.length,
  };

  if (result.replayed) audienceLog.debug(fields, "reviewed material replay");
  else {
    audienceLog.info(fields, "reviewed material committed");
    const committed = commitEvents as {
      promotedVisibility: boolean;
      fromVisibility: string;
      linkedTaskId: string | null;
    } | null;

    if (committed?.promotedVisibility) {
      audienceLog.info(
        {
          runId: input.runId,
          projectId: project.id,
          actorUserId: viewer.id,
          fromVisibility: committed.fromVisibility,
          toVisibility: "project",
          trigger: "task_material",
        },
        "scratch_run.visibility.changed",
      );
    }
    if (committed?.linkedTaskId) {
      audienceLog.info(
        {
          runId: input.runId,
          projectId: project.id,
          actorUserId: viewer.id,
          taskId: committed.linkedTaskId,
          promotedVisibility: committed.promotedVisibility,
        },
        "scratch_run.task_linked",
      );
    }
  }

  return result;
}

export async function readProductTaskMaterials(
  taskId: string,
  projectId: string,
  userId: string,
) {
  const access = await requireProjectRoleForUser(userId, projectId, "viewer");
  const canRead = projectRolesForActions(["readRepoFiles"]).includes(
    access.role,
  );
  const db = getDb();
  const rows = await db
    .select({
      id: productTaskMaterials.id,
      runId: productTaskMaterials.runId,
      revisionId: productTaskMaterials.revisionId,
      kind: productTaskMaterials.kind,
      discussion: productTaskMaterials.discussion,
      runKind: runs.runKind,
      visibleRunId: runs.id,
      scratchRunId: scratchRuns.runId,
      scratchVisibility: scratchRuns.visibility,
      scratchCreatedByUserId: scratchRuns.createdByUserId,
      revisionTitle: productArtifactRevisions.title,
      revisionNumber: productArtifactRevisions.revision,
      governed: runDisclosureGovernedSql({
        id: runs.id,
        knowledgeAccess: runs.knowledgeAccess,
        resultContract: runs.resultContract,
      }),
    })
    .from(productTaskMaterials)
    .innerJoin(
      tasks,
      and(
        eq(tasks.id, productTaskMaterials.taskId),
        eq(tasks.projectId, projectId),
      ),
    )
    .leftJoin(
      runs,
      and(
        eq(runs.id, productTaskMaterials.runId),
        eq(runs.projectId, projectId),
        isNull(runs.companyId),
        isNull(runs.localPackageId),
      ),
    )
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .leftJoin(
      productArtifactRevisions,
      and(
        eq(productArtifactRevisions.id, productTaskMaterials.revisionId),
        eq(productArtifactRevisions.runId, runs.id),
        sql`${productArtifactRevisions.artifactId} IS NOT NULL`,
      ),
    )
    .where(eq(productTaskMaterials.taskId, taskId))
    .orderBy(desc(productTaskMaterials.createdAt))
    .limit(25);

  const readable = await readableKnowledgeRunIds(
    db,
    { kind: "user", userId },
    canRead
      ? rows.flatMap((row) =>
          row.governed && row.visibleRunId ? [row.visibleRunId] : [],
        )
      : [],
  );

  return rows.map(
    ({
      governed,
      visibleRunId,
      scratchRunId,
      scratchVisibility,
      scratchCreatedByUserId,
      ...row
    }) => {
      const neutral = { id: row.id, state: "unavailable" as const };
      const normalizedScratchVisibility =
        scratchVisibility === "private" || scratchVisibility === "project"
          ? scratchVisibility
          : null;
      const scratchUnavailable =
        row.runKind === "scratch" &&
        (!scratchRunId ||
          !canViewerReadScratchRun({
            visibility: normalizedScratchVisibility,
            createdByUserId: scratchCreatedByUserId,
            viewerUserId: userId,
          }));

      if (
        !canRead ||
        !row.runId ||
        !visibleRunId ||
        !row.runKind ||
        scratchUnavailable ||
        (governed && !readable.has(visibleRunId)) ||
        (row.kind === "artifact" && !row.revisionTitle)
      ) {
        return neutral;
      }
      const href = `/${row.runKind === "scratch" ? "scratch-runs" : "runs"}/${row.runId}`;

      return {
        ...row,
        state: "available" as const,
        href: row.revisionId
          ? `/product/shared/${row.runId}?artifact=${row.revisionId}`
          : href,
      };
    },
  );
}

export async function listProductHandoffTasks(projectSlug: string, query = "") {
  const viewer = await requireActiveSession();

  if (
    typeof projectSlug !== "string" ||
    typeof query !== "string" ||
    query.length > TASK_SEARCH_QUERY_MAX
  )
    throw new MaisterError("CONFIG", "Invalid task search");
  const db = getDb();

  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: projects.id, key: projects.taskKey })
      .from(projects)
      .where(eq(projects.slug, projectSlug));

    if (
      !project ||
      !(await lockProjectWriteGrant(tx, project.id, viewer.id, ["editTask"]))
    ) {
      return null;
    }
    const term = query.trim();
    const reference = parseTaskRef(term);

    return tx
      .select({ id: tasks.id, number: tasks.number, title: tasks.title })
      .from(tasks)
      .where(
        and(
          eq(tasks.projectId, project.id),
          term
            ? or(
                ilike(tasks.title, `%${escapeLike(term)}%`),
                reference &&
                  (!reference.key ||
                    reference.key === project.key?.toUpperCase())
                  ? eq(tasks.number, reference.number)
                  : undefined,
              )
            : undefined,
        ),
      )
      .orderBy(desc(tasks.number))
      .limit(TASK_SEARCH_PAGE_SIZE);
  });
}

export async function loadProductTaskHandoff(
  projectSlug: string,
  runId: string,
) {
  const tasks = await listProductHandoffTasks(projectSlug);

  if (!tasks) return undefined;

  return {
    projectSlug,
    runId,
    tasks,
    discussion: await productDiscussionSelection(runId),
  };
}
