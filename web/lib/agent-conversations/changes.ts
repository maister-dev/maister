import "server-only";

import type {
  ChangeOwner,
  ChangeContext,
  ChangeDraft,
  ChangeIntent,
  ChangeReceipt,
} from "./change-contract";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { lockVaultReview } from "@/lib/agent-memory-vault/review";
import { lockVaultSources } from "@/lib/agent-memory-vault/source-redaction-fence";
import { retryDigest } from "@/lib/agents/retry-digest";
import { requireProjectActionForUser } from "@/lib/authz";
import { projectAgentConversationChangeReceipts as receipts } from "@/lib/db/schema";
import {
  PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY,
  PROJECT_AGENT_CONVERSATION_WRITER_SETTING,
} from "@/lib/db/writer-capability";
import { redactUntrustedRepairText } from "@/lib/flows/graph/repair-feedback";

import { changeIntentSchema, confirmChangeSchema } from "./change-contract";
import { answerV1 } from "./answer";
import { exportedChangeClosure } from "./change-origin";
import { readAuthorizedThread } from "./citations";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope, taskExceptionId } from "./inputs";
import { signPreviewProof, verifyPreviewProof } from "./preview-proof";
import { applyPromptChange, previewPromptChange } from "./prompt-change";
import {
  previewPromotionChange,
  applyPromotionChange,
  readPromotionChangeReceipt,
} from "./promotion-change";
import { sourceSummary } from "./receipts";
import { retrySourceContention } from "./retry-contention";
import {
  applyVaultChange,
  previewVaultChange,
  vaultChangeError,
} from "./vault-change";

const log = pino({
  name: "private-agent-change",
  level: process.env.LOG_LEVEL ?? "info",
});
const namespace = "maister.project-agent-conversation.change.v1";

async function authorizeOrigin(tx: ExecutionDbTransaction, owner: ChangeOwner) {
  const { userId, projectId, agentId, turnId } = owner;
  const { thread, history, packets } = await readAuthorizedThread(tx, owner);
  const { agentLinkId } = thread;
  const turn = history.find((row) => row.runId === turnId);
  const packet = packets.get(turnId);

  if (!turn || !packet)
    throw conversationRefusal("conversation_resource_not_found");
  await requireProjectActionForUser(userId, projectId, "editSettings", tx);
  if (thread.archivedAt) throw conversationRefusal("conversation_archived");
  if (turn.disposition !== "answered" || !turn.releasedAt)
    throw conversationRefusal("turn_not_active");
  if (taskExceptionId(conversationEnvelope.parse(turn.requestEnvelope).scope))
    throw conversationRefusal("source_not_exportable");
  const {
    rows: [link],
  } = await tx.execute<{ slug: string }>(sql`
    SELECT p.slug FROM projects p JOIN agent_project_links l ON l.project_id=p.id
      JOIN agents a ON a.id=l.agent_id
    WHERE p.id=${projectId} AND l.agent_id=${agentId} AND l.id=${agentLinkId}
      AND l.enabled AND a.enabled AND a.quarantined_at IS NULL AND p.archived_at IS NULL`);

  if (!link) throw conversationRefusal("attachment_changed");
  const prior = history.filter((row) => row.ordinal <= turn.ordinal);
  const sourceClosure = exportedChangeClosure.parse({
    version: 1,
    userId,
    agentId,
    projectId,
    agentLinkId,
    packets: prior.flatMap((row) => {
      const { scope, references } = conversationEnvelope.parse(
        row.requestEnvelope,
      );

      if (taskExceptionId(scope)) return [];

      return [
        { scope, references, manifest: packets.get(row.runId)!.manifest },
      ];
    }),
  });
  const restrictions = [
    ...new Map(
      sourceClosure.packets
        .flatMap((p) => p.manifest.restrictions)
        .map((ref) => [retryDigest(ref), ref]),
    ).values(),
  ];

  if (restrictions.length > 128)
    throw conversationRefusal("context_budget_exceeded");
  const ctx: ChangeContext = {
    ...owner,
    agentLinkId,
    slug: link.slug,
    sources: packet.sources,
    restrictions,
  };
  const protectedQuestions = prior.map(
    (row) => conversationEnvelope.parse(row.requestEnvelope).question,
  );
  const protectedAnswerText = prior.flatMap((row) => {
    const answer =
      row.answerPayload === null ? null : answerV1.parse(row.answerPayload);

    return answer
      ? [
          ...[
            ...answer.facts,
            ...answer.rationale,
            ...answer.interpretations,
          ].map((entry) => entry.text),
          ...answer.missingEvidence,
          ...[answer.generalAdvice, answer.clarification].filter(
            (v): v is string => v !== null,
          ),
        ]
      : [];
  });
  const transferableExcerpts = prior.flatMap((row) =>
    packets
      .get(row.runId)!
      .sources.filter(
        (source) =>
          source.excerpt !== null &&
          ![
            "human_answer",
            "transcript",
            "tool_activity",
            "instructions",
          ].includes(source.kind),
      )
      .map((source) => source.excerpt!),
  );
  const protectedSources = prior.flatMap((row) =>
    packets
      .get(row.runId)!
      .sources.filter((source) =>
        [
          "human_answer",
          "transcript",
          "tool_activity",
          "instructions",
        ].includes(source.kind),
      ),
  );

  return {
    ctx,
    sourceClosure,
    protectedQuestions,
    protectedAnswerText,
    transferableExcerpts,
    protectedSources,
    version: thread.version,
  };
}

type Origin = Awaited<ReturnType<typeof authorizeOrigin>>;

function checkExport(origin: Origin, intent: ChangeIntent) {
  const { ctx } = origin;
  const selected = intent.sourceHandles.map((handle) => {
    const source = ctx.sources.find((value) => value.handle === handle);

    if (!source) throw conversationRefusal("conversation_resource_not_found");
    if (
      !source.excerpt ||
      ["human_answer", "transcript", "tool_activity"].includes(source.kind)
    )
      throw conversationRefusal("source_not_exportable");

    return sourceSummary(source);
  });

  return selected;
}

function checkExportBytes(
  origin: Origin,
  intent: ChangeIntent,
  diff: ChangeDraft,
): void {
  const { ctx } = origin;
  const copy = intent.action === "prompt_restore" ? null : diff.after;
  const outgoing = [copy, "path" in intent ? intent.path : null].filter(
    (s): s is string => s !== null,
  );
  const protectedExcerpts = origin.protectedSources.flatMap((source) => {
    if (!source.excerpt) return [];
    // Only the same project's verified current instructions can survive an edit.
    // Match the full revision even when the retained excerpt is only a prefix.
    if (
      intent.action === "prompt_replace" &&
      source.kind === "instructions" &&
      source.provenance === "retained_persona" &&
      source.revision === diff.instructions?.currentSha256 &&
      diff.before !== null &&
      (source.truncated
        ? diff.before.startsWith(source.excerpt)
        : diff.before === source.excerpt)
    )
      return [];

    return [source.excerpt];
  });
  // Verbatim quotes from transferable sources or from the verified target base
  // (or an already-approved immutable vault revision being promoted) are not
  // private conversation prose and must not block legitimate edits/promotions.
  const isTransferableOrTargetBase = (content: string): boolean =>
    intent.action === "promote" ||
    (diff.before !== null && diff.before.includes(content)) ||
    origin.transferableExcerpts.some((excerpt) => excerpt.includes(content));
  const forbidden = [
    ctx.turnId,
    ctx.conversationId,
    ...(intent.action === "promote" ? [] : origin.protectedQuestions),
    ...origin.protectedAnswerText.filter(
      (content) => !isTransferableOrTargetBase(content),
    ),
    ...protectedExcerpts,
  ];

  if (
    outgoing.some(
      (value) =>
        redactUntrustedRepairText(value) !== value ||
        forbidden.some(
          (content) =>
            value === content ||
            (content.length >= 8 && value.includes(content)),
        ),
    )
  )
    throw conversationRefusal("source_not_exportable");
}

async function draft(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: ChangeIntent,
): Promise<ChangeDraft> {
  switch (intent.action) {
    case "prompt_replace":
    case "prompt_restore":
      return previewPromptChange(tx, ctx, intent);
    case "promote":
      return previewPromotionChange(tx, ctx, intent).catch(vaultChangeError);
    default:
      return previewVaultChange(tx, ctx, intent).catch(vaultChangeError);
  }
}

async function apply(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: ChangeIntent,
  operationKey: string,
): Promise<ChangeReceipt> {
  switch (intent.action) {
    case "prompt_replace":
    case "prompt_restore":
      return applyPromptChange(tx, ctx, intent, operationKey);
    case "promote":
      return applyPromotionChange(tx, ctx, intent, operationKey).catch(
        vaultChangeError,
      );
    default:
      return applyVaultChange(tx, ctx, intent, operationKey).catch(
        vaultChangeError,
      );
  }
}

async function review(
  tx: ExecutionDbTransaction,
  origin: Origin,
  intent: ChangeIntent,
) {
  const transferableSources = checkExport(origin, intent);
  const diff = await draft(tx, origin.ctx, intent);

  checkExportBytes(origin, intent, diff);
  const {
    rows: [profile],
  } = await tx.execute(sql`
    SELECT l.link_revision,l.runner_override_id,pin.package_install_id,i.resolved_revision
    FROM projects p JOIN agent_project_links l ON l.project_id=p.id JOIN agents a ON a.id=l.agent_id
    LEFT JOIN project_package_attachments pin ON pin.project_id=p.id AND pin.package_name=a.package_name
    LEFT JOIN package_installs i ON i.id=pin.package_install_id
    WHERE l.id=${origin.ctx.agentLinkId} AND p.id=${origin.ctx.projectId} AND l.agent_id=${origin.ctx.agentId}
    AND (pin.id IS NULL OR (i.package_status='Installed' AND i.trust_status IN ('trusted','trusted_by_policy')))
    FOR SHARE OF p,l,a NOWAIT`);

  if (!profile) throw conversationRefusal("attachment_changed");
  const value = { intent, ...diff, transferableSources };
  const binding = {
    profile,
    sourceClosure: origin.sourceClosure,
    turnId: origin.ctx.turnId,
    conversationId: origin.ctx.conversationId,
    version: String(origin.version),
    value,
  };

  return { value, binding };
}

/** Lock the native resource before taking Run source locks. Never promote a vault lock while reading a Run. */
async function recheckOrigin(
  tx: ExecutionDbTransaction,
  origin: Origin,
): Promise<void> {
  const ctx = origin.ctx;
  const current = await tx.execute(sql`
    SELECT 1 FROM projects p JOIN agent_project_links l ON l.project_id=p.id JOIN agents a ON a.id=l.agent_id
    JOIN project_members m ON m.project_id=p.id JOIN users u ON u.id=m.user_id
    WHERE p.id=${ctx.projectId} AND l.id=${ctx.agentLinkId} AND m.user_id=${ctx.userId}
    FOR SHARE OF p,l,a,m,u NOWAIT`);

  if (!current.rows.length)
    throw conversationRefusal("conversation_resource_not_found");
  const fresh = await authorizeOrigin(tx, ctx);

  if (
    retryDigest(fresh.sourceClosure) !== retryDigest(origin.sourceClosure) ||
    fresh.version !== origin.version
  )
    throw conversationRefusal("preview_mismatch");
}

export async function previewProjectAgentChange(
  db: Db,
  owner: ChangeOwner,
  input: ChangeIntent,
) {
  const intent = changeIntentSchema.parse(input);

  return retrySourceContention(async () => {
    const origin = await db.transaction((tx) => authorizeOrigin(tx, owner));

    return db.transaction(async (tx) => {
      await lockVaultSources(tx);
      const { value, binding } = await review(tx, origin, intent);

      await recheckOrigin(tx, origin);
      log.debug(
        { action: intent.action },
        "Previewed private project agent change",
      );

      return { ...value, ...signPreviewProof(namespace, binding) };
    });
  }, "binding_changed");
}

async function replay(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  existing: typeof receipts.$inferSelect,
): Promise<ChangeReceipt> {
  const {
    destinationKind: destination,
    destinationId: id,
    destinationRevision: revision,
  } = existing;

  if (destination === "vault") {
    const { enabled, proposal, applied } = await lockVaultReview(
      tx,
      id,
      ctx.userId,
    ).catch(vaultChangeError);

    if (
      !enabled ||
      proposal.author.kind !== "human" ||
      proposal.author.userId !== ctx.userId
    )
      throw conversationRefusal("conversation_resource_not_found");

    return {
      destination,
      id,
      state: proposal.state,
      revision: applied[0]?.id ?? revision,
    };
  }
  if (destination === "project_instructions" && id === ctx.agentLinkId)
    return { destination, id, state: "applied", revision };
  if (destination === "brain" || destination === "knowledge_add")
    return readPromotionChangeReceipt(tx, ctx, id).catch(vaultChangeError);
  throw conversationRefusal("unsupported_scope");
}

async function declareProjectAgentConversationWriter(
  tx: ExecutionDbTransaction,
): Promise<void> {
  await tx.execute(
    sql`SELECT set_config(${PROJECT_AGENT_CONVERSATION_WRITER_SETTING}, ${PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY}, true)`,
  );
}

export async function confirmProjectAgentChange(
  db: Db,
  owner: ChangeOwner,
  key: string,
  input: { intent: ChangeIntent; proof: string },
): Promise<{ receipt: ChangeReceipt; replayed: boolean }> {
  const request = confirmChangeSchema.parse(input);
  const { intent, proof } = request;
  const canonicalDigest = retryDigest(request);
  const operationKey = retryDigest([namespace, owner.turnId, key]);

  return retrySourceContention(async () => {
    const origin = await db.transaction((tx) => authorizeOrigin(tx, owner));

    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${operationKey},0))`,
      );
      await lockVaultSources(tx);
      const [existing] = await tx
        .select()
        .from(receipts)
        .where(
          and(
            eq(receipts.turnRunId, owner.turnId),
            eq(receipts.conversationId, owner.conversationId),
            eq(receipts.requestKey, key),
          ),
        );

      if (existing) {
        await recheckOrigin(tx, origin);
        if (existing.canonicalDigest !== canonicalDigest) {
          log.warn(
            { action: intent.action, reason: "changed_intent" },
            "Rejected changed confirmation replay",
          );
          throw conversationRefusal("idempotency_payload_mismatch");
        }
        const receipt = await replay(tx, origin.ctx, existing);

        log.info(
          { destination: receipt.destination },
          "Replayed private change receipt",
        );

        return { receipt, replayed: true };
      }
      const { binding } = await review(tx, origin, intent);

      verifyPreviewProof(namespace, proof, binding);
      const receipt = await apply(tx, origin.ctx, intent, operationKey);

      await recheckOrigin(tx, origin);
      const base = intent.base;

      await declareProjectAgentConversationWriter(tx);
      await tx.insert(receipts).values({
        id: randomUUID(),
        conversationId: owner.conversationId,
        turnRunId: owner.turnId,
        requestKey: key,
        canonicalDigest,
        actionKind: intent.action,
        sourceClosure: origin.sourceClosure,
        baseRevisionId:
          base && "expectedRevision" in base
            ? String(base.expectedRevision)
            : (base?.revisionId ?? null),
        baseHash:
          base && "priorPromptSha256" in base
            ? base.priorPromptSha256
            : (base?.contentSha256 ?? null),
        destinationId: receipt.id,
        destinationKind: receipt.destination,
        destinationRevision: receipt.revision,
      });
      log.info(
        {
          destination: receipt.destination,
          state: receipt.state,
          action: intent.action,
        },
        "Recorded reviewed project agent change",
      );

      return { receipt, replayed: false };
    });
  }, "binding_changed");
}
