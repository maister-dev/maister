import "server-only";

import type { Owner } from "@/lib/company/types";
import type {
  KnowledgeDatabase,
  KnowledgeTransaction,
} from "./knowledge-access";
import type { KnowledgeRecordDto } from "./knowledge-read-types";
import type { KnowledgeAction, KnowledgePrincipal } from "./knowledge-types";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  authorizeKnowledge,
  knowledgeOwner,
  resolveKnowledgePrincipal,
} from "./knowledge-access";
import {
  additionalKnowledgeRestrictions,
  lockKnowledgeReadConsumer,
  lockKnowledgeWriteConsumer,
} from "./knowledge-disclosure";
import {
  bindWorkspaceSourceSelections,
  hasNewWorkspaceSources,
  knowledgeSourceSelectionSchema,
  prepareWorkspaceSourceSelections,
} from "./knowledge-workspace-sources";
import { writeKnowledgeRevision } from "./knowledge-proposals";
import {
  knowledgeOwnerActionPolicy,
  knowledgeReadPolicyCte,
  knowledgeSourceRestrictionsReadable,
} from "./knowledge-query-policy";
import { knowledgeRecordGrant } from "./knowledge-record-grant";
import { directKnowledgeRequiresReview } from "./knowledge-owner-selection";
import { readKnowledgeRecord } from "./knowledge-records";
import {
  authorizeKnowledgeRecordRead,
  parseKnowledgeRestrictions,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";
import { enqueueKnowledgeItemEmbedJob } from "./reindex";
import {
  knowledgeDeliveryKeySchema,
  knowledgeRevisionSchema,
} from "./knowledge-types";
import { knowledgeTimestamp } from "./knowledge-witnesses";
import { KNOWLEDGE_KINDS } from "./record-types";
import { getBrainSettings, isEmbeddingConfigured } from "./settings";
import {
  knowledgeActorSchema,
  knowledgeFreshnessSchema,
} from "./knowledge-read-types";
import { knowledgeDraftSchema } from "./knowledge-types";

import { installationCompany } from "@/lib/company/grants";
import { ownerSchema } from "@/lib/company/types";
import {
  isUniqueViolation,
  redactQueryError,
  queryErrorDiagnostics,
} from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { postgresTextSchema } from "@/lib/text-schema";
import { normalizeKnowledgePath } from "@/lib/knowledge-markdown/codec";
import {
  knowledgePageAliasSchema,
  knowledgePageTagSchema,
  retainedPageMetadataSchema,
} from "@/lib/knowledge-markdown/page-metadata-schema";
import {
  authoredPageFields,
  samePageList,
} from "@/lib/knowledge-markdown/page-fields";
import { MAX_PATH_BYTES } from "@/lib/knowledge-markdown/paths";

const log = pino({
  name: "brain:knowledge-direct",
  level: process.env.LOG_LEVEL ?? "info",
});

const reasonSchema = postgresTextSchema
  .min(1)
  .max(2000)
  .regex(/\S/, "An actionable reason is required");

const sourceSelectionsSchema = z
  .array(knowledgeSourceSelectionSchema)
  .max(64)
  .optional();
const knowledgePageFields = {
  path: postgresTextSchema.min(1).max(MAX_PATH_BYTES).nullable().optional(),
  tags: z.array(knowledgePageTagSchema).max(10).optional(),
  aliases: z.array(knowledgePageAliasSchema).max(20).optional(),
  frontmatter: postgresTextSchema.max(16000).optional(),
};

function normalizedPageFields(input: {
  path?: string | null;
  tags?: readonly string[];
  aliases?: readonly string[];
  frontmatter?: string;
}) {
  return {
    path:
      typeof input.path === "string"
        ? normalizeKnowledgePath(input.path)
        : input.path,
    tags: input.tags ? [...new Set(input.tags)] : undefined,
    aliases: input.aliases ? [...new Set(input.aliases)] : undefined,
    frontmatter: input.frontmatter,
  };
}

function readRetainedFreshness(value: unknown) {
  const stored = z
    .object({
      state: knowledgeFreshnessSchema.shape.state,
      applicability: knowledgeFreshnessSchema.shape.applicability,
      observedAt: z.string().nullable(),
      sourceAt: z.string().nullable(),
      capturedAt: z.string(),
    })
    .safeParse(value);

  if (!stored.success)
    throw new MaisterError(
      "CONFIG",
      "The retained knowledge freshness is invalid",
    );

  const capturedAt = knowledgeTimestamp(stored.data.capturedAt);

  if (capturedAt === null)
    throw new MaisterError(
      "CONFIG",
      "The retained knowledge freshness has no capture time",
    );

  return {
    ...stored.data,
    observedAt:
      stored.data.observedAt === null
        ? null
        : knowledgeTimestamp(stored.data.observedAt),
    sourceAt:
      stored.data.sourceAt === null
        ? null
        : knowledgeTimestamp(stored.data.sourceAt),
    capturedAt,
  };
}

export const directKnowledgeCreateSchema = z
  .object({
    owner: ownerSchema,
    kind: z.enum(KNOWLEDGE_KINDS),
    title: postgresTextSchema.min(1).max(256),
    content: postgresTextSchema.min(1).max(32000),
    basis: z.enum(["observed", "inferred", "unknown"]).optional(),
    ...knowledgePageFields,
    sourceSelections: sourceSelectionsSchema,
    idempotencyKey: knowledgeDeliveryKeySchema,
  })
  .strict();

export const directKnowledgeUpdateSchema = z
  .object({
    expectedRevision: knowledgeRevisionSchema,
    title: postgresTextSchema.min(1).max(256).optional(),
    content: postgresTextSchema.min(1).max(32000).optional(),
    ...knowledgePageFields,
    sourceSelections: sourceSelectionsSchema,
    reason: reasonSchema,
    idempotencyKey: knowledgeDeliveryKeySchema,
  })
  .strict();

export const knowledgeFreshnessInputSchema = z
  .object({
    state: z.enum(["stale", "current"]),
    expectedRevision: knowledgeRevisionSchema,
    reason: reasonSchema,
    idempotencyKey: knowledgeDeliveryKeySchema,
  })
  .strict();

export type DirectKnowledgeCreateInput = z.infer<
  typeof directKnowledgeCreateSchema
>;
export type DirectKnowledgeUpdateInput = z.infer<
  typeof directKnowledgeUpdateSchema
>;
export type KnowledgeFreshnessInput = z.infer<
  typeof knowledgeFreshnessInputSchema
>;

export type DirectKnowledgeWriteResult = Readonly<{
  record: KnowledgeRecordDto;
  duplicate: boolean;
}>;

export type KnowledgeStatusDto = Readonly<{
  retrievalMode: "hybrid" | "lexical-only";
  indexedCount: number;
  chunkCount: number;
  lastIndexedAt: string | null;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
}>;

function assertHumanDirectPrincipal(
  principal: KnowledgePrincipal,
  operation: string,
): asserts principal is Extract<KnowledgePrincipal, { kind: "user" }> {
  if (principal.kind !== "user") {
    log.warn(
      {
        principalKind: principal.kind,
        operation,
        reason: "human_only_direct_authoring",
      },
      `[KnowledgeDirect.${operation}] rejected non-user principal`,
    );
    throw new MaisterError(
      "UNAUTHORIZED",
      "Direct knowledge authoring requires an authenticated human user",
      { details: { reason: "human_only_direct_authoring" } },
    );
  }
}

export async function authorizeDirectEdit(
  tx: KnowledgeTransaction,
  principal: Extract<KnowledgePrincipal, { kind: "user" }>,
  owner: Owner,
  kind: DirectKnowledgeCreateInput["kind"],
  restrictedRecordId?: string,
) {
  await authorizeKnowledge(tx, principal, owner, "knowledge:read");
  const proposeAuth = await authorizeKnowledge(
    tx,
    principal,
    owner,
    "knowledge:propose",
  );

  const requiresReview = directKnowledgeRequiresReview(owner, kind);

  if (requiresReview) {
    await authorizeKnowledge(tx, principal, owner, "knowledge:review");
  }
  if (restrictedRecordId) {
    await assertRestrictedRecordActions(
      tx,
      restrictedRecordId,
      proposeAuth.actor,
      requiresReview
        ? ["knowledge:propose", "knowledge:review"]
        : ["knowledge:propose"],
    );
  }

  return proposeAuth;
}

async function assertRestrictedRecordActions(
  tx: KnowledgeTransaction,
  recordId: string,
  actor: { kind: "user" | "agent"; id: string },
  actions: readonly KnowledgeAction[],
): Promise<void> {
  for (const action of actions) {
    const [grant] = (
      await tx.execute(
        sql`SELECT ${knowledgeRecordGrant(sql`${recordId}`, actor, action)} AS allowed`,
      )
    ).rows;

    if (grant?.allowed !== true)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current restricted record edit authority is required",
      );
  }
}

export async function enqueuePostCommitEmbed(
  db: KnowledgeDatabase,
  owner: Owner,
  operation: string,
): Promise<void> {
  try {
    await enqueueKnowledgeItemEmbedJob(db, owner);
  } catch (error) {
    log.warn(
      {
        ownerKind: owner.kind,
        ...queryErrorDiagnostics(error),
      },
      `[KnowledgeDirect.${operation}] failed to enqueue post-commit knowledge embed job`,
    );
  }
}

function ownerColumns(owner: Owner): {
  projectId: string | null;
  companyId: string | null;
  ownerId: string;
} {
  return owner.kind === "project"
    ? { projectId: owner.projectId, companyId: null, ownerId: owner.projectId }
    : { projectId: null, companyId: owner.companyId, ownerId: owner.companyId };
}

function handleContentHashConflict(
  error: unknown,
  userId: string,
  ownerKind: Owner["kind"],
  operation: string,
): never {
  if (
    isUniqueViolation(error, "brain_items_project_path_unique") ||
    isUniqueViolation(error, "brain_items_company_path_unique")
  ) {
    log.debug(
      { ownerKind, operation, reason: "knowledge_path_conflict" },
      "knowledge path already in use",
    );
    throw new MaisterError("CONFLICT", "The knowledge path is already in use", {
      details: { reason: "knowledge_path_conflict" },
    });
  }
  if (
    isUniqueViolation(error, "brain_items_active_hash_uq") ||
    isUniqueViolation(error, "brain_items_company_active_hash_uq")
  ) {
    log.warn(
      { userId, ownerKind, reason: "duplicate_content_hash" },
      `[KnowledgeDirect.${operation}] duplicate active content_hash refused`,
    );
    throw new MaisterError(
      "CONFLICT",
      "An active knowledge record with identical content already exists",
      { details: { reason: "duplicate_content_hash" } },
    );
  }

  throw error;
}

export async function createDirectKnowledgeRecord(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: DirectKnowledgeCreateInput,
  afterWrite: (owner: Owner) => void | Promise<void> = (owner) =>
    enqueuePostCommitEmbed(db, owner, "create"),
): Promise<DirectKnowledgeWriteResult> {
  assertHumanDirectPrincipal(principal, "create");

  const parsed = directKnowledgeCreateSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid direct knowledge creation input");

  const data = parsed.data;
  const basis = data.basis ?? "observed";
  const page = normalizedPageFields(data);
  const tags = page.tags ?? [];
  const digest = contentDigest({
    action: "create",
    owner: data.owner,
    kind: data.kind,
    title: data.title,
    content: data.content,
    basis,
    tags,
    ...(page.path !== undefined ? { path: page.path } : {}),
    ...(page.aliases !== undefined ? { aliases: page.aliases } : {}),
    ...(page.frontmatter !== undefined
      ? { frontmatter: page.frontmatter }
      : {}),
    ...(data.sourceSelections === undefined
      ? {}
      : {
          sourceSelections: data.sourceSelections.map(
            ({ label: _label, ...selection }) => selection,
          ),
        }),
  });

  log.debug(
    {
      userId: principal.userId,
      ownerKind: data.owner.kind,
      kind: data.kind,
    },
    "[KnowledgeDirect.create] creating direct knowledge record",
  );

  let result: DirectKnowledgeWriteResult;

  try {
    result = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      await lockKnowledgeWriteConsumer(tx, principal);

      if (data.owner.kind === "company") {
        const canonicalCompanyId = await installationCompany(tx);

        if (data.owner.companyId !== canonicalCompanyId) {
          log.warn(
            {
              userId: principal.userId,
              ownerKind: "company",
              reason: "company_grant_required",
            },
            "[KnowledgeDirect.create] non-canonical companyId refused",
          );
          throw new MaisterError(
            "UNAUTHORIZED",
            "An explicit current company grant is required",
            { details: { reason: "company_grant_required" } },
          );
        }
      }

      const authority = await authorizeDirectEdit(
        tx,
        principal,
        data.owner,
        data.kind,
      );
      const principalKey = `${authority.actor.kind}:${authority.actor.id}`;
      const { projectId, companyId, ownerId } = ownerColumns(data.owner);

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`knowledge-direct:${data.owner.kind}:${ownerId}:${principalKey}`},0))`,
      );

      const prior = (
        await tx.execute(
          sql`SELECT record_id, revision, request_digest FROM brain_direct_write_deliveries WHERE project_id IS NOT DISTINCT FROM ${projectId} AND company_id IS NOT DISTINCT FROM ${companyId} AND principal_key=${principalKey} AND delivery_key=${data.idempotencyKey} LIMIT 1`,
        )
      ).rows[0];

      if (prior) {
        if (prior.request_digest !== digest) {
          log.warn(
            {
              userId: principal.userId,
              ownerKind: data.owner.kind,
              reason: "idempotency_payload_mismatch",
            },
            "[KnowledgeDirect.create] idempotency key payload mismatch",
          );
          throw new MaisterError(
            "CONFLICT",
            "Direct knowledge delivery key already names different input",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }

        const existing = await readKnowledgeRecord(tx, principal, {
          recordId: String(prior.record_id),
          revision: Number(prior.revision),
        });

        return { record: existing.record, duplicate: true };
      }

      const recordId = randomUUID();
      const now = new Date().toISOString();

      const { bindings, restrictions } = await prepareWorkspaceSourceSelections(
        tx,
        {
          owner: data.owner,
          principal,
          selections: data.sourceSelections ?? [],
        },
      );

      try {
        await writeKnowledgeRevision(tx, {
          principal,
          owner: data.owner,
          draft: {
            title: data.title,
            kind: data.kind,
            assertion: data.content,
            basis,
            evidence: [],
            missingEvidence: [],
            limitations: [],
          },
          links: [],
          proposalId: null,
          attribution: authority.actor,
          reviewer: authority.actor,
          recordId,
          revision: 1,
          priorRevision: null,
          restrictions,
          provenance: "human_direct",
          confidence: 1.0,
          ...page,
          ...authoredPageFields(data),
          freshness: {
            state: "current",
            applicability: basis === "observed" ? "known" : "unknown",
            observedAt: basis === "observed" ? now : null,
            sourceAt: null,
            capturedAt: now,
          },
          originatingWork: null,
        });
      } catch (error) {
        handleContentHashConflict(
          error,
          principal.userId,
          data.owner.kind,
          "create",
        );
      }

      if (bindings.length)
        await bindWorkspaceSourceSelections(tx, {
          recordId,
          revision: 1,
          bindings,
        });

      await tx.execute(
        sql`INSERT INTO brain_direct_write_deliveries(project_id,company_id,principal_key,delivery_key,request_digest,record_id,revision) VALUES(${projectId},${companyId},${principalKey},${data.idempotencyKey},${digest},${recordId},${1})`,
      );

      const created = await readKnowledgeRecord(tx, principal, {
        recordId,
        revision: 1,
      });

      log.info(
        {
          recordId,
          revision: 1,
          provenance: "human_direct",
          ownerKind: data.owner.kind,
          kind: data.kind,
        },
        "[KnowledgeDirect.create] direct knowledge record created",
      );

      return { record: created.record, duplicate: false };
    });
  } catch (error) {
    throw redactQueryError(error);
  }

  if (!result.duplicate) {
    await afterWrite(result.record.owner);
  }

  return result;
}

export async function updateDirectKnowledgeRecord(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  recordId: string,
  input: DirectKnowledgeUpdateInput,
  afterWrite: (owner: Owner) => void | Promise<void> = (owner) =>
    enqueuePostCommitEmbed(db, owner, "update"),
  editedLinkOccurrences?: ReadonlySet<number>,
): Promise<DirectKnowledgeWriteResult> {
  assertHumanDirectPrincipal(principal, "update");

  if (!postgresTextSchema.min(1).max(128).safeParse(recordId).success)
    throw new MaisterError("CONFIG", "Invalid knowledge record identity");

  const parsed = directKnowledgeUpdateSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid direct knowledge update input");

  const data = parsed.data;
  const page = normalizedPageFields(data);
  const digest = contentDigest({
    action: "update",
    recordId,
    expectedRevision: data.expectedRevision,
    ...(data.title !== undefined ? { title: data.title } : {}),
    ...(data.content !== undefined ? { content: data.content } : {}),
    tags: page.tags ?? null,
    reason: data.reason,
    ...(page.path !== undefined ? { path: page.path } : {}),
    ...(page.aliases !== undefined ? { aliases: page.aliases } : {}),
    ...(page.frontmatter !== undefined
      ? { frontmatter: page.frontmatter }
      : {}),
    ...(data.sourceSelections?.length && {
      sourceSelections: data.sourceSelections.map(
        ({ label: _label, ...selection }) => selection,
      ),
    }),
  });

  log.debug(
    {
      userId: principal.userId,
      recordId,
      expectedRevision: data.expectedRevision,
    },
    "[KnowledgeDirect.update] updating direct knowledge record",
  );

  let result: DirectKnowledgeWriteResult;

  try {
    result = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      await lockKnowledgeWriteConsumer(tx, principal);

      const row = (
        await tx.execute(
          sql`SELECT * FROM brain_items WHERE id=${recordId} FOR UPDATE`,
        )
      ).rows[0];

      if (!row) throw unavailableKnowledgeReference();
      await authorizeKnowledgeRecordRead(tx, principal, recordId);

      const owner = knowledgeOwner(row);
      const kind = String(row.kind) as DirectKnowledgeCreateInput["kind"];
      const authority = await authorizeDirectEdit(
        tx,
        principal,
        owner,
        kind,
        row.visibility === "restricted" ? recordId : undefined,
      );

      const principalKey = `${authority.actor.kind}:${authority.actor.id}`;
      const { projectId, companyId, ownerId } = ownerColumns(owner);

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`knowledge-direct:${owner.kind}:${ownerId}:${principalKey}`},0))`,
      );

      // Idempotency MUST run before expectedRevision CAS so replays succeed after revision advances.
      const prior = (
        await tx.execute(
          sql`SELECT record_id, revision, request_digest FROM brain_direct_write_deliveries WHERE project_id IS NOT DISTINCT FROM ${projectId} AND company_id IS NOT DISTINCT FROM ${companyId} AND principal_key=${principalKey} AND delivery_key=${data.idempotencyKey} LIMIT 1`,
        )
      ).rows[0];

      if (prior) {
        if (prior.request_digest !== digest) {
          log.warn(
            {
              userId: principal.userId,
              recordId,
              reason: "idempotency_payload_mismatch",
            },
            "[KnowledgeDirect.update] idempotency key payload mismatch",
          );
          throw new MaisterError(
            "CONFLICT",
            "Direct knowledge delivery key already names different input",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }

        const existing = await readKnowledgeRecord(tx, principal, {
          recordId: String(prior.record_id),
          revision: Number(prior.revision),
        });

        return { record: existing.record, duplicate: true };
      }

      const currentRevision = Number(row.current_revision);

      if (currentRevision !== data.expectedRevision) {
        log.warn(
          {
            userId: principal.userId,
            recordId,
            expectedRevision: data.expectedRevision,
            currentRevision,
            reason: "stale_record_revision",
          },
          "[KnowledgeDirect.update] stale record revision CAS failure",
        );
        throw new MaisterError(
          "CONFLICT",
          "Knowledge record revision is stale",
          {
            details: {
              reason: "stale_record_revision",
              currentRevision,
            },
          },
        );
      }

      const priorRevRow = (
        await tx.execute(
          sql`SELECT basis, provenance, attribution, freshness, limitations, missing_evidence, proposal_id, assertion AS content, tags, aliases, frontmatter FROM brain_record_revisions WHERE record_id=${recordId} AND revision=${currentRevision}`,
        )
      ).rows[0];
      const basis = (
        priorRevRow?.basis === "observed" ||
        priorRevRow?.basis === "inferred" ||
        priorRevRow?.basis === "unknown"
          ? priorRevRow.basis
          : "unknown"
      ) as "observed" | "inferred" | "unknown";
      const content = data.content ?? row.content;
      const title = data.title ?? row.title;

      if (
        typeof content !== "string" ||
        typeof title !== "string" ||
        !priorRevRow
      )
        throw new MaisterError(
          "CONFIG",
          "The retained knowledge revision is invalid",
        );
      const metadataOnly = content === row.content;
      const priorRestrictions = parseKnowledgeRestrictions(
        row.source_restrictions,
      );
      const { bindings, restrictions: inherited } =
        await prepareWorkspaceSourceSelections(tx, {
          owner,
          principal,
          selections: data.sourceSelections ?? [],
          recordId,
        });
      const restrictions = inherited.length
        ? additionalKnowledgeRestrictions(owner, [
            ...(priorRestrictions ?? []),
            ...inherited,
          ])
        : priorRestrictions;
      const priorPage = retainedPageMetadataSchema.parse(priorRevRow);
      const fields = authoredPageFields(data, priorPage);
      const retainDelivery = (revision: number) =>
        tx.execute(
          sql`INSERT INTO brain_direct_write_deliveries(project_id,company_id,principal_key,delivery_key,request_digest,record_id,revision)
          VALUES(${projectId},${companyId},${principalKey},${data.idempotencyKey},${digest},${recordId},${revision})`,
        );

      if (
        metadataOnly &&
        title === row.title &&
        (page.path === undefined || (page.path?.path ?? null) === row.path) &&
        (fields.frontmatter === undefined ||
          fields.frontmatter === (priorPage.frontmatter ?? "")) &&
        (fields.tags === undefined ||
          samePageList(fields.tags, priorPage.tags)) &&
        (fields.aliases === undefined ||
          samePageList(fields.aliases, priorPage.aliases)) &&
        !editedLinkOccurrences?.size &&
        contentDigest(restrictions) === contentDigest(priorRestrictions) &&
        !(await hasNewWorkspaceSources(
          tx,
          recordId,
          currentRevision,
          data.sourceSelections ?? [],
        ))
      ) {
        await retainDelivery(currentRevision);
        const { record } = await readKnowledgeRecord(tx, principal, {
          recordId,
          revision: currentRevision,
        });

        log.debug(
          { recordId, revision: currentRevision },
          "[FIX] unchanged knowledge page kept its revision",
        );

        return { record, duplicate: true };
      }
      if (currentRevision === 2147483647)
        throw new MaisterError(
          "CONFLICT",
          "Knowledge record revision is exhausted",
        );
      const nextRevision = currentRevision + 1;
      const now = new Date().toISOString();

      const retainedProvenance = z
        .enum([
          "submitted",
          "human_direct",
          "legacy_migration",
          "legacy_writer",
        ])
        .parse(priorRevRow.provenance);
      const draftMetadata = metadataOnly
        ? {
            missingEvidence: knowledgeDraftSchema.shape.missingEvidence.parse(
              priorRevRow.missing_evidence,
            ),
            limitations: knowledgeDraftSchema.shape.limitations.parse(
              priorRevRow.limitations,
            ),
          }
        : { missingEvidence: [], limitations: [] };

      try {
        await writeKnowledgeRevision(tx, {
          principal,
          owner,
          draft: {
            title,
            kind,
            assertion: content,
            basis,
            evidence: [],
            ...draftMetadata,
          },
          links: [],
          proposalId:
            metadataOnly && typeof priorRevRow.proposal_id === "string"
              ? priorRevRow.proposal_id
              : null,
          attribution: metadataOnly
            ? knowledgeActorSchema.parse(priorRevRow.attribution)
            : authority.actor,
          reviewer: authority.actor,
          recordId,
          revision: nextRevision,
          priorRevision: currentRevision,
          editReason: data.reason,
          restrictions,
          provenance: metadataOnly ? retainedProvenance : "human_direct",
          confidence: 1.0,
          ...page,
          ...fields,
          ...(metadataOnly ? { preservePriorEvidence: true } : {}),
          freshness: metadataOnly
            ? readRetainedFreshness(priorRevRow.freshness)
            : {
                state: "current",
                applicability: basis === "observed" ? "known" : "unknown",
                observedAt: basis === "observed" ? now : null,
                sourceAt: null,
                capturedAt: now,
              },
          originatingWork: null,
        });
      } catch (error) {
        handleContentHashConflict(
          error,
          principal.userId,
          owner.kind,
          "update",
        );
      }

      if (bindings.length)
        await bindWorkspaceSourceSelections(tx, {
          recordId,
          revision: nextRevision,
          bindings,
        });

      await retainDelivery(nextRevision);

      const updated = await readKnowledgeRecord(tx, principal, {
        recordId,
        revision: nextRevision,
      });

      log.info(
        {
          recordId,
          revision: nextRevision,
          provenance: "human_direct",
          ownerKind: owner.kind,
          kind,
        },
        "[KnowledgeDirect.update] direct knowledge record updated",
      );

      return { record: updated.record, duplicate: false };
    });
  } catch (error) {
    throw redactQueryError(error);
  }

  if (!result.duplicate) {
    await afterWrite(result.record.owner);
  }

  return result;
}

export async function updateKnowledgeFreshness(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  recordId: string,
  input: KnowledgeFreshnessInput,
): Promise<KnowledgeRecordDto> {
  assertHumanDirectPrincipal(principal, "freshness");

  if (!postgresTextSchema.min(1).max(128).safeParse(recordId).success)
    throw new MaisterError("CONFIG", "Invalid knowledge record identity");

  const parsed = knowledgeFreshnessInputSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError(
      "CONFIG",
      "Invalid knowledge freshness override input",
    );

  const data = parsed.data;
  const digest = contentDigest({
    recordId,
    expectedRevision: data.expectedRevision,
    state: data.state,
    reason: data.reason,
  });

  log.debug(
    {
      userId: principal.userId,
      recordId,
      expectedRevision: data.expectedRevision,
      state: data.state,
    },
    "[KnowledgeDirect.freshness] updating non-destructive freshness override",
  );

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      await lockKnowledgeWriteConsumer(tx, principal);

      const row = (
        await tx.execute(
          sql`SELECT id, project_id, company_id, current_revision, visibility FROM brain_items WHERE id=${recordId} FOR SHARE`,
        )
      ).rows[0];

      if (!row) throw unavailableKnowledgeReference();
      await authorizeKnowledgeRecordRead(tx, principal, recordId);

      const owner = knowledgeOwner(row);
      let authority;

      for (const action of ["knowledge:review", "knowledge:propose"] as const) {
        try {
          const candidate = await authorizeKnowledge(
            tx,
            principal,
            owner,
            action,
          );

          if (row.visibility === "restricted")
            await assertRestrictedRecordActions(tx, recordId, candidate.actor, [
              action,
            ]);
          authority = candidate;
          break;
        } catch (error) {
          if (!isMaisterError(error) || error.code !== "UNAUTHORIZED")
            throw error;
        }
      }
      if (!authority) {
        log.warn(
          { recordId, ownerKind: owner.kind, principalKind: principal.kind },
          "Knowledge freshness change refused",
        );
        throw new MaisterError(
          "UNAUTHORIZED",
          "Current edit or review authority is required on this record",
        );
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`knowledge-freshness:${recordId}`},0))`,
      );

      const prior = (
        await tx.execute(
          sql`SELECT record_revision, request_digest FROM brain_freshness_overrides WHERE record_id=${recordId} AND idempotency_key=${data.idempotencyKey} LIMIT 1`,
        )
      ).rows[0];

      if (prior) {
        if (prior.request_digest !== digest) {
          log.warn(
            {
              userId: principal.userId,
              recordId,
              reason: "idempotency_payload_mismatch",
            },
            "[KnowledgeDirect.freshness] idempotency key payload mismatch",
          );
          throw new MaisterError(
            "CONFLICT",
            "Freshness override delivery key already names different input",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }

        return (
          await readKnowledgeRecord(tx, principal, {
            recordId,
            revision: Number(prior.record_revision),
          })
        ).record;
      }

      const currentRevision = Number(row.current_revision);

      if (currentRevision !== data.expectedRevision) {
        log.warn(
          {
            userId: principal.userId,
            recordId,
            expectedRevision: data.expectedRevision,
            currentRevision,
            reason: "stale_record_revision",
          },
          "[KnowledgeDirect.freshness] stale record revision CAS failure",
        );
        throw new MaisterError(
          "CONFLICT",
          "Knowledge record revision is stale",
          {
            details: {
              reason: "stale_record_revision",
              currentRevision,
            },
          },
        );
      }

      await tx.execute(
        sql`INSERT INTO brain_freshness_overrides(id,record_id,record_revision,state,reason,actor,idempotency_key,request_digest) VALUES(${randomUUID()},${recordId},${currentRevision},${data.state},${data.reason},${JSON.stringify(authority.actor)}::jsonb,${data.idempotencyKey},${digest})`,
      );

      const updated = await readKnowledgeRecord(tx, principal, {
        recordId,
        revision: currentRevision,
      });

      log.info(
        {
          recordId,
          revision: currentRevision,
          state: data.state,
        },
        "[KnowledgeDirect.freshness] freshness override recorded",
      );

      return updated.record;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}

export async function getKnowledgeStatus(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  options: Readonly<{ projectId?: string }> = {},
): Promise<KnowledgeStatusDto> {
  if (
    options.projectId !== undefined &&
    !postgresTextSchema.min(1).max(128).safeParse(options.projectId).success
  )
    throw new MaisterError("CONFIG", "Invalid project identity");

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      await lockKnowledgeReadConsumer(tx, principal);

      const identity = await resolveKnowledgePrincipal(
        tx,
        principal,
        "knowledge:read",
      );

      if (options.projectId !== undefined) {
        await authorizeKnowledge(
          tx,
          principal,
          { kind: "project", projectId: options.projectId },
          "knowledge:read",
        );
      }

      const settings = await getBrainSettings(
        tx as unknown as Parameters<typeof getBrainSettings>[0],
      );
      const retrievalMode = isEmbeddingConfigured(settings)
        ? "hybrid"
        : "lexical-only";
      const itemScope =
        options.projectId !== undefined
          ? sql`i.status='active' AND (i.expires_at IS NULL OR i.expires_at > now()) AND i.project_id=${options.projectId}`
          : sql`i.status='active' AND (i.expires_at IS NULL OR i.expires_at > now())`;
      const policy = knowledgeReadPolicyCte(identity, itemScope);
      const ownerReadable = knowledgeOwnerActionPolicy(
        identity,
        sql`s.project_id`,
        sql`s.company_id`,
        "knowledge:read",
      );
      const projectFilter =
        options.projectId === undefined
          ? sql`true`
          : sql`s.project_id=${options.projectId}`;
      const sourceFilter = sql`(${projectFilter}) AND s.enabled AND s.chunker_id <> 'native_submission'
        AND (${ownerReadable}) AND (${knowledgeSourceRestrictionsReadable(identity, sql`s.source_restrictions`)})`;

      const row = (
        await tx.execute(sql`
          ${policy}
          SELECT
            (SELECT count(*)::integer FROM knowledge_readable_records) AS indexed_count,
            (SELECT count(*)::integer FROM brain_chunks c JOIN brain_sources s ON s.id=c.source_id WHERE ${sourceFilter}) AS chunk_count,
            GREATEST(
              (SELECT max(s.last_indexed_at) FROM brain_sources s WHERE ${sourceFilter}),
              (SELECT max(e.embedded_at) FROM brain_embeddings e JOIN knowledge_readable_records r ON r.id=e.item_id)
            ) AS last_indexed_at
        `)
      ).rows[0];

      const status: KnowledgeStatusDto = {
        retrievalMode,
        indexedCount: Number(row?.indexed_count ?? 0),
        chunkCount: Number(row?.chunk_count ?? 0),
        lastIndexedAt:
          row?.last_indexed_at != null
            ? knowledgeTimestamp(row.last_indexed_at)
            : null,
        embeddingModel: settings.embeddingModel,
        embeddingDimensions: settings.embeddingDimensions,
      };

      log.debug(
        {
          retrievalMode: status.retrievalMode,
          indexedCount: status.indexedCount,
          chunkCount: status.chunkCount,
          projectScoped: options.projectId !== undefined,
        },
        "[KnowledgeDirect.status] computed authorized knowledge status",
      );

      return status;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}
