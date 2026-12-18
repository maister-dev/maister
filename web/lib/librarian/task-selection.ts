import "server-only";

import type { getDb } from "@/lib/db/client";
import type { LibrarianOperationResult } from "./operations";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { lockLibrarianKnowledgeContext } from "./knowledge-authority";
import {
  fileSelector,
  readSelectionSource,
  selectionChanged,
} from "./task-selection-source";

import { projectRolesForActions } from "@/lib/authz";
import {
  librarianCards,
  librarianTaskSelections,
  projects,
  tasks,
} from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";
import { isMaisterError } from "@/lib/errors";
import {
  renderStatementPrompt,
  taskStatementSchema,
} from "@/lib/tasks/statement";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Selection = typeof librarianTaskSelections.$inferSelect;
const log = pino({
  name: "librarian.task-selection",
  level: process.env.LOG_LEVEL ?? "info",
});

export const taskFileProposalSchema = z.strictObject({
  action: z.literal("task_files"),
  sources: z.array(fileSelector).min(1).max(6),
  destination: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("create"),
      projectId: z.string().guid(),
      title: z.string().min(1),
      statement: taskStatementSchema,
      flowId: z.string().min(1).optional(),
    }),
    z.strictObject({
      kind: z.literal("update"),
      projectId: z.string().guid(),
      taskId: z.string().guid(),
      expectedRevision: z.number().int().nonnegative(),
      title: z.string().min(1).optional(),
      prompt: z.string().min(1).optional(),
    }),
  ]),
});
type Proposal = z.infer<typeof taskFileProposalSchema>;
type Origin = Pick<
  Selection,
  "conversationId" | "segmentId" | "turnId" | "ownerId" | "contextEpoch"
>;

export const createSelection = z.strictObject({
  selectionId: z.string().guid(),
  turnId: z.string().guid(),
});
export const updateSelection = createSelection.extend({
  expectedRevision: z.number().int().nonnegative(),
  expectedStatementRevision: z.number().int().nonnegative().nullable(),
  expectedManifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

function receipt(row: Selection) {
  const identity = { selectionId: row.id, turnId: row.turnId };

  return row.taskId === null
    ? identity
    : updateSelection.parse({
        ...identity,
        expectedRevision: row.taskRevision,
        expectedStatementRevision: row.statementRevision,
        expectedManifestDigest: row.manifestDigest,
      });
}

async function freeze(tx: Tx, owner: Origin, proposal: Proposal) {
  const destination = proposal.destination;
  const { projectId } = destination;
  const { rows: permitted } =
    await tx.execute(sql`SELECT id FROM librarian_turns
    WHERE id=${owner.turnId} AND (knowledge_access IS NULL OR (
      knowledge_access->>'state'='complete' AND knowledge_access->'restrictions' <@
      jsonb_build_array(jsonb_build_object('kind','project_visibility','projectId',${projectId}::text))
    )) FOR SHARE`);

  if (!permitted.length) selectionChanged();
  const [project] = await tx
    .select({
      slug: projects.slug,
      taskKey: projects.taskKey,
      archived: projects.archivedAt,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("share");

  if (!project || project.archived) selectionChanged();
  await tx.execute(
    sql`SELECT id FROM project_members WHERE project_id=${projectId} ORDER BY id FOR SHARE`,
  );
  const { rows: audience } =
    await tx.execute(sql`SELECT u.id,u.role,u.must_change_password,m.role AS membership FROM users u
    LEFT JOIN project_members m ON m.user_id=u.id AND m.project_id=${projectId}
    WHERE u.account_status='active' AND (m.id IS NOT NULL OR u.role='admin') ORDER BY u.id FOR SHARE OF u`);
  const actor = audience.find((row) => row.id === owner.ownerId);
  const allowed = projectRolesForActions([
    destination.kind === "create" ? "createTask" : "editTask",
  ]);

  if (
    !actor ||
    actor.must_change_password ||
    (actor.role !== "admin" &&
      !allowed.some((role) => role === actor.membership))
  )
    selectionChanged();
  const audienceDigest = contentDigest(audience);
  const sourceRefs: Awaited<ReturnType<typeof readSelectionSource>>[] = [];

  for (const selector of proposal.sources) {
    const ref = await readSelectionSource(tx, owner, selector);

    if (sourceRefs.some((file) => file.id === ref.id)) selectionChanged();
    sourceRefs.push(ref);
  }
  const target: Record<string, string> = {
    projectId,
    slug: project.slug,
    audience: String(audience.length),
  };
  let taskId = null,
    taskRevision = null,
    statementRevision = null,
    manifestDigest = null;

  if (destination.kind === "update") {
    const [task] = await tx
      .select({
        number: tasks.number,
        status: tasks.status,
        revision: tasks.revision,
        statementRevision: tasks.statementRevision,
      })
      .from(tasks)
      .where(
        and(eq(tasks.id, destination.taskId), eq(tasks.projectId, projectId)),
      )
      .for("share");

    if (
      !task ||
      task.status !== "Backlog" ||
      task.revision !== destination.expectedRevision
    )
      selectionChanged();
    taskId = destination.taskId;
    target.taskId = taskId;
    target.key = project.taskKey + "-" + task.number;
    taskRevision = task.revision;
    statementRevision = task.statementRevision;
    // Until the DFA D9 adapter lands only a legacy, empty manifest is representable.
    const { rows } =
      await tx.execute(sql`SELECT 1 FROM pg_attribute WHERE attrelid='dialogue_attachments'::regclass
      AND attname='task_id' AND NOT attisdropped`);

    if (rows.length) selectionChanged();
    manifestDigest = contentDigest([]);
  }
  const frozen = {
    projectId,
    audienceDigest,
    sourceRefs,
    taskId,
    taskRevision,
    statementRevision,
    manifestDigest,
  };
  const digest = contentDigest({ proposal, target, ...frozen });

  return { target, fields: { ...frozen, contentDigest: digest } };
}

// Only a complete imperative in the owner's own message can bypass clarification.
// Never infer consent from a proposed flag, a filename, a quoted answer or retrieved context.
function explicitCopy(
  body: string,
  proposal: Proposal,
  target: Record<string, string>,
): boolean {
  const [file] = proposal.sources;

  if (proposal.sources.length !== 1 || file.kind !== "composer") return false;
  const destination = proposal.destination;
  const en = ["first", "second", "third", "fourth", "fifth", "sixth"][
    file.position - 1
  ];
  const ru = ["первое", "второе", "третье", "четвёртое", "пятое", "шестое"][
    file.position - 1
  ];
  const instructions =
    destination.kind === "create"
      ? [
          `Create task "${destination.title}" in ${target.slug} with the ${en} image`,
          `Создай задачу «${destination.title}» в ${target.slug} и прикрепи ${ru} изображение`,
        ]
      : destination.title || destination.prompt
        ? []
        : [
            `Attach the ${en} image to ${target.key}`,
            `Прикрепи ${ru} изображение к ${target.key}`,
          ];

  return instructions.includes(body.trim().replace(/\.$/, ""));
}

export async function proposeTaskSelection(
  db: Db,
  input: {
    conversationId: string;
    segmentId: string;
    ownerUserId: string;
    turnId?: string;
    tokenId?: string;
    operationId?: string;
    recordCreated: (
      db: Db,
      cardId: string,
      selection?: ReturnType<typeof receipt>,
    ) => Promise<void>;
  },
  proposal: Proposal,
  expiresAt: Date,
) {
  const { tokenId, operationId } = input;

  if (!tokenId || !operationId) selectionChanged();

  return db.transaction(async (tx) => {
    const context = await lockLibrarianKnowledgeContext(
      tx,
      tokenId,
      "librarian:cards",
    );
    const { conversationId, segmentId, ownerId, contextEpoch, turnId } =
      context;

    if (
      ownerId !== input.ownerUserId ||
      turnId !== input.turnId ||
      conversationId !== input.conversationId ||
      segmentId !== input.segmentId
    )
      selectionChanged();
    await tx.execute(
      sql`SELECT id FROM projects WHERE id=${proposal.destination.projectId} FOR UPDATE`,
    );
    const { target, fields } = await freeze(tx, context, proposal);
    const previous = await tx
      .delete(librarianTaskSelections)
      .where(
        and(
          eq(librarianTaskSelections.turnId, turnId),
          eq(librarianTaskSelections.projectId, fields.projectId),
          sql`task_id IS NOT DISTINCT FROM ${fields.taskId}`,
          inArray(librarianTaskSelections.state, ["pending", "selected"]),
        ),
      )
      .returning({ cardId: librarianTaskSelections.cardId });

    if (previous.length)
      await tx
        .update(librarianCards)
        .set({ status: "superseded", decidedAt: new Date() })
        .where(
          inArray(
            librarianCards.id,
            previous.map((row) => row.cardId),
          ),
        );
    const {
      rows: [message],
    } = await tx.execute(
      sql`SELECT m.id,m.body,EXISTS(
        SELECT 1 FROM librarian_cards WHERE message_id=m.id AND payload->>'action'='task_files'
      ) AS reviewed FROM librarian_messages m JOIN librarian_turns t ON t.message_id=m.id WHERE t.id=${turnId}`,
    );
    const selected =
      !previous.length &&
      !message?.reviewed &&
      typeof message?.body === "string" &&
      explicitCopy(message.body, proposal, target);

    if (typeof message?.id !== "string") selectionChanged();
    const [card] = await tx
      .insert(librarianCards)
      .values({
        conversationId,
        segmentId,
        kind: "confirmation",
        messageId: message.id,
        status: selected ? "accepted" : "pending",
        target,
        targetRevision: fields.contentDigest,
        payload: proposal,
        payloadDigest: contentDigest(proposal),
        requiresOwner: true,
        expiresAt,
        decidedAt: selected ? new Date() : null,
      })
      .returning({ id: librarianCards.id });
    const [row] = await tx
      .insert(librarianTaskSelections)
      .values({
        conversationId,
        segmentId,
        turnId,
        contextEpoch,
        ownerId,
        operationId,
        cardId: card.id,
        ...fields,
        state: selected ? "selected" : "pending",
        expiresAt,
      })
      .returning();
    const selection = selected ? receipt(row) : undefined;

    await input.recordCreated(tx as unknown as Db, card.id, selection);
    log.info(
      {
        selectionId: row.id,
        source: proposal.sources.map((s) => s.kind),
        count: proposal.sources.length,
        state: row.state,
      },
      "task files reviewed",
    );

    return { cardId: card.id, expiresAt, selection };
  });
}

type Card = typeof librarianCards.$inferSelect;
async function reviewSelection(tx: Tx, row: Selection, card: Card) {
  if (
    row.state === "consumed" ||
    card.expiresAt <= new Date() ||
    row.expiresAt <= new Date() ||
    card.status !== (row.state === "pending" ? "pending" : "accepted") ||
    row.segmentId !== card.segmentId ||
    card.id !== row.cardId ||
    row.conversationId !== card.conversationId
  )
    selectionChanged();
  const proposal = taskFileProposalSchema.parse(card.payload);
  const { target, fields } = await freeze(tx, row, proposal);

  if (
    contentDigest(target) !== contentDigest(card.target) ||
    card.targetRevision !== fields.contentDigest ||
    row.contentDigest !== fields.contentDigest ||
    contentDigest(row.sourceRefs) !== contentDigest(fields.sourceRefs) ||
    row.audienceDigest !== fields.audienceDigest ||
    row.manifestDigest !== fields.manifestDigest ||
    row.taskRevision !== fields.taskRevision ||
    row.statementRevision !== fields.statementRevision ||
    row.projectId !== fields.projectId ||
    row.taskId !== fields.taskId
  )
    selectionChanged();

  const destination = proposal.destination;
  const proposedPrompt =
    destination.kind === "create"
      ? [
          destination.title,
          destination.flowId,
          renderStatementPrompt(destination.statement),
        ]
          .filter(Boolean)
          .join("\n")
      : [destination.title, destination.prompt].filter(Boolean).join("\n");

  return {
    target,
    proposedPrompt,
    files: fields.sourceRefs.map(({ name, mediaType, sizeBytes }) => ({
      name,
      mediaType,
      sizeBytes,
    })),
  };
}

export type TaskFilePreview = Awaited<ReturnType<typeof reviewSelection>>;
export async function taskFilePreview(
  db: Db,
  ownerId: string,
  cardId: string,
): Promise<TaskFilePreview | null> {
  try {
    return await db.transaction(async (tx) => {
      const [entry] = await tx
        .select({ row: librarianTaskSelections, card: librarianCards })
        .from(librarianTaskSelections)
        .innerJoin(
          librarianCards,
          eq(librarianTaskSelections.cardId, librarianCards.id),
        )
        .where(
          and(
            eq(librarianTaskSelections.ownerId, ownerId),
            eq(librarianCards.id, cardId),
            sql`EXISTS(SELECT 1 FROM librarian_conversations c WHERE c.id=${librarianTaskSelections.conversationId}
            AND c.context_epoch=${librarianTaskSelections.contextEpoch} AND c.user_id=${ownerId}
            AND c.current_segment_id=${librarianTaskSelections.segmentId} AND c.reset_state='none')`,
          ),
        );

      return entry ? reviewSelection(tx, entry.row, entry.card) : null;
    });
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "target_changed")
      return null;
    throw error;
  }
}

export async function replayTaskSelection(
  db: Db,
  tokenId: string,
  operationId: string,
): Promise<LibrarianOperationResult> {
  return db.transaction(async (tx) => {
    const context = await lockLibrarianKnowledgeContext(
      tx,
      tokenId,
      "librarian:cards",
    );
    const [entry] = await tx
      .select({ row: librarianTaskSelections, card: librarianCards })
      .from(librarianTaskSelections)
      .innerJoin(
        librarianCards,
        eq(librarianTaskSelections.cardId, librarianCards.id),
      )
      .where(eq(librarianTaskSelections.operationId, operationId))
      .for("share");

    if (
      !entry ||
      entry.row.turnId !== context.turnId ||
      entry.row.ownerId !== context.ownerId ||
      entry.row.contextEpoch !== context.contextEpoch ||
      entry.row.segmentId !== context.segmentId ||
      entry.row.conversationId !== context.conversationId
    )
      selectionChanged();
    await reviewSelection(tx, entry.row, entry.card);

    return {
      statusCode: 201,
      body: {
        cardId: entry.card.id,
        status: entry.row.state,
        ...(entry.row.state === "selected" && {
          selection: receipt(entry.row),
        }),
      },
    };
  });
}

export async function decideTaskSelection(
  db: Db,
  cardId: string,
  conversationId: string,
  ownerId: string,
  decision: "accept" | "reject",
): Promise<LibrarianOperationResult> {
  return db.transaction(async (tx) => {
    const {
      rows: [conversation],
    } =
      await tx.execute(sql`SELECT current_segment_id,context_epoch FROM librarian_conversations
      WHERE id=${conversationId} AND user_id=${ownerId} AND reset_state='none' FOR NO KEY UPDATE`);
    const [card] = await tx
      .select()
      .from(librarianCards)
      .where(
        and(
          eq(librarianCards.id, cardId),
          eq(librarianCards.conversationId, conversationId),
        ),
      )
      .for("update");

    if (
      !conversation ||
      !card ||
      card.segmentId !== conversation.current_segment_id
    )
      selectionChanged();
    if (decision === "reject" && card.status === "rejected")
      return { statusCode: 200, body: { cardId, status: "rejected" } };
    const [row] = await tx
      .select()
      .from(librarianTaskSelections)
      .where(
        and(
          eq(librarianTaskSelections.cardId, cardId),
          eq(librarianTaskSelections.ownerId, ownerId),
          sql`expires_at>clock_timestamp()`,
        ),
      )
      .for("update");

    if (
      !row ||
      row.contextEpoch !== conversation.context_epoch ||
      row.segmentId !== card.segmentId ||
      row.conversationId !== conversationId ||
      row.state === "consumed" ||
      card.expiresAt <= new Date() ||
      card.status !== (row.state === "pending" ? "pending" : "accepted")
    )
      selectionChanged();
    if (decision === "reject") {
      if (row.state !== "pending") selectionChanged();
      await tx
        .delete(librarianTaskSelections)
        .where(eq(librarianTaskSelections.id, row.id));
      await tx
        .update(librarianCards)
        .set({ status: "rejected", decidedAt: new Date() })
        .where(eq(librarianCards.id, cardId));

      return { statusCode: 200, body: { cardId, status: "rejected" } };
    }
    await tx.execute(
      sql`SELECT id FROM projects WHERE id=${row.projectId} FOR UPDATE`,
    );
    await reviewSelection(tx, row, card);
    if (row.state === "pending") {
      await tx
        .update(librarianTaskSelections)
        .set({ state: "selected" })
        .where(eq(librarianTaskSelections.id, row.id));
      await tx
        .update(librarianCards)
        .set({ status: "accepted", decidedAt: new Date() })
        .where(eq(librarianCards.id, cardId));
    }

    return {
      statusCode: 200,
      body: { cardId, status: "selected", selection: receipt(row) },
    };
  });
}
