import "server-only";

import { createHash, randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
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
import {
  productTaskMaterials,
  productTaskMaterialReceipts,
  productArtifactRevisions,
  projects,
  runMessages,
  runs,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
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

  const result = await db.transaction(async (tx) => {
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
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, input.runId),
          eq(runs.projectId, project.id),
          isNull(runs.companyId),
          isNull(runs.localPackageId),
        ),
      )
      .for("share");

    if (!run) throw new MaisterError("PRECONDITION", "Run unavailable");
    await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId: viewer.id },
      [run.id],
    );

    const key = JSON.stringify([viewer.id, project.id, input.intentKey]);

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 297312))`,
    );
    const requestDigest = digest(input);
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

    return {
      receiptId,
      taskId: destination.taskId,
      number: destination.number,
      taskKey: project.key,
      materialIds,
      created: input.destination.kind === "create",
      replayed: false,
    };
  });
  const fields = {
    projectId: project.id,
    taskId: result.taskId,
    receiptId: result.receiptId,
    count: result.materialIds.length,
  };

  if (result.replayed) audienceLog.debug(fields, "reviewed material replay");
  else audienceLog.info(fields, "reviewed material committed");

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

  return rows.map(({ governed, visibleRunId, ...row }) => {
    const neutral = { id: row.id, state: "unavailable" as const };

    if (
      !canRead ||
      !row.runId ||
      !visibleRunId ||
      !row.runKind ||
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
  });
}

export async function listProductHandoffTasks(projectId: string) {
  const viewer = await requireActiveSession();
  const db = getDb();

  return db.transaction(async (tx) => {
    if (
      !(await lockProjectWriteGrant(tx, projectId, viewer.id, ["editTask"]))
    ) {
      throw new MaisterError("UNAUTHORIZED", "Tasks unavailable");
    }

    return tx
      .select({ id: tasks.id, number: tasks.number, title: tasks.title })
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .orderBy(desc(tasks.number))
      .limit(25);
  });
}
