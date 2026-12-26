import type { LivePreviewProfile } from "../../../../runtime/live-preview-profile";
import type { ImageRevisionAnchor } from "@/lib/media-review/image-anchor";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  bigint,
  timestamp,
  uniqueIndex,
  unique,
  foreignKey,
  check,
  uuid,
  index,
  primaryKey,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { executionHosts } from "./execution-hosts";
import { projects } from "./projects";
import { runs, executionAssignments } from "./runs-core";
import { executionRuntimeObjects } from "./execution-data-plane";
import { workspaces } from "./workspaces";
import { runMessages } from "./scratch-product";

export const mediaPublications = pgTable(
  "media_publications",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    producerScope: text("producer_scope").notNull(),
    intentKey: text("intent_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    sourceKind: text("source_kind", {
      enum: ["named_output", "workspace_capture", "responder_upload"],
    }).notNull(),
    sourceWitness: jsonb("source_witness")
      .$type<Record<string, unknown>>()
      .notNull(),
    reservedObjectId: text("reserved_object_id").notNull(),
    objectId: text("object_id"),
    generation: integer("generation"),
    sizeBytes: bigint("size_bytes", { mode: "bigint" }),
    sha256: text("sha256"),
    verifiedMediaType: text("verified_media_type"),
    storageProfile: text("storage_profile")
      .default("host-filesystem")
      .notNull(),
    state: text("state", { enum: ["pending", "available"] })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    producerIntent: uniqueIndex("media_publications_producer_intent_uq").on(
      t.runId,
      t.producerScope,
      t.intentKey,
    ),
    runOwner: unique("media_publications_run_id_uq").on(t.runId, t.id),
    reservedObject: unique("media_publications_reserved_object_uq").on(
      t.reservedObjectId,
    ),
    objectGeneration: foreignKey({
      name: "media_publications_object_generation_fk",
      columns: [t.runId, t.objectId, t.generation],
      foreignColumns: [
        executionRuntimeObjects.runId,
        executionRuntimeObjects.id,
        executionRuntimeObjects.generation,
      ],
    }).onDelete("cascade"),
    digest: check(
      "media_publications_request_digest_check",
      sql`${t.requestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    source: check(
      "media_publications_source_check",
      sql`jsonb_typeof(${t.sourceWitness}) = 'object' AND
        CASE ${t.sourceKind}
          WHEN 'named_output' THEN ${t.sourceWitness} ?| array['attemptId', 'turnId']
          WHEN 'workspace_capture' THEN ${t.sourceWitness} ?& array['workspaceId', 'workspaceGeneration', 'witness', 'path', 'side']
          WHEN 'responder_upload' THEN ${t.sourceWitness} ?& array['requestId', 'fieldId', 'responderId']
          ELSE false
        END`,
    ),
    seal: check(
      "media_publications_seal_check",
      sql`(${t.state} = 'pending' AND ${t.objectId} IS NULL AND ${t.generation} IS NULL
          AND ${t.sizeBytes} IS NULL AND ${t.sha256} IS NULL AND ${t.verifiedMediaType} IS NULL)
        OR (${t.state} = 'available' AND ${t.objectId} IS NOT NULL AND ${t.objectId} = ${t.reservedObjectId}
          AND ${t.generation} IS NOT NULL AND ${t.generation} >= 1
          AND ${t.sizeBytes} IS NOT NULL AND ${t.sizeBytes} >= 0
          AND ${t.sha256} IS NOT NULL AND ${t.sha256} ~ '^[0-9a-f]{64}$'
          AND ${t.verifiedMediaType} IS NOT NULL)`,
    ),
  }),
);

/** One pending retained capture owns its checkout until the original host settles it. */
export const retainedWorkspaceCaptures = pgTable(
  "retained_workspace_captures",
  {
    commandId: uuid("command_id").primaryKey(),
    claimId: text("claim_id").notNull().unique(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "cascade" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    hostStoreId: text("host_store_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    objectId: text("object_id")
      .notNull()
      .references(() => executionRuntimeObjects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    workspaceHandle: text("workspace_handle").notNull(),
    generation: integer("generation").notNull(),
    fence: bigint("fence", { mode: "number" }).notNull(),
    publicationId: text("publication_id").notNull().unique(),
    state: text("state", { enum: ["claimed", "uncertain", "sealed", "failed"] })
      .notNull()
      .default("claimed"),
    claimedAt: timestamp("claimed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => ({
    captureOwner: foreignKey({
      name: "retained_workspace_capture_publication_fk",
      columns: [t.runId, t.publicationId],
      foreignColumns: [mediaPublications.runId, mediaPublications.id],
    }).onDelete("cascade"),
    physicalFence: unique("retained_workspace_capture_fence").on(
      t.workspaceId,
      t.generation,
      t.fence,
    ),
    exclusive: uniqueIndex("retained_capture_active")
      .on(t.workspaceId)
      .where(sql`${t.settledAt} IS NULL`),
    pending: index("retained_capture_physical_pending")
      .on(t.executionHostId, t.workspaceHandle)
      .where(sql`${t.settledAt} IS NULL`),
    run: index("retained_capture_run").on(t.runId),
    object: index("retained_capture_object").on(t.objectId),
    assignment: index("retained_capture_assignment").on(t.assignmentId),
    actor: index("retained_capture_actor").on(t.actorUserId),
    host: index("retained_capture_host").on(t.executionHostId),
    shape: check(
      "retained_workspace_capture_shape",
      sql`
      ${t.commandId}::text = ${t.objectId} AND ${t.assignmentEpoch} > 0
      AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND length(${t.hostStoreId}) > 0
      AND ${t.claimId} ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND ${t.fence} BETWEEN 1 AND 9007199254740991 AND ${t.generation} > 0
      AND ${t.expiresAt} > ${t.claimedAt} AND ${t.expiresAt} <= ${t.claimedAt} + interval '5 minutes'
      AND ((${t.state} IN ('claimed', 'uncertain') AND ${t.settledAt} IS NULL)
        OR (${t.state} IN ('sealed', 'failed') AND ${t.settledAt} IS NOT NULL))
    `,
    ),
  }),
);

export const productGalleryFeedback = pgTable(
  "product_gallery_feedback",
  {
    id: text("id").primaryKey(),
    targetRunId: text("target_run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourcePublicationId: text("source_publication_id").references(
      () => mediaPublications.id,
      { onDelete: "set null" },
    ),
    sourceRunId: text("source_run_id").notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => runMessages.id, { onDelete: "cascade" }),
    imageAnchor: jsonb("image_anchor").$type<ImageRevisionAnchor>().notNull(),
    requestDigest: text("request_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    message: uniqueIndex("product_gallery_feedback_message_uq").on(t.messageId),
    publication: index("product_gallery_feedback_publication_idx").on(
      t.sourcePublicationId,
    ),
    shape: check(
      "product_gallery_feedback_shape_check",
      sql`${t.requestDigest} ~ '^[a-f0-9]{64}$'
      and (${t.imageAnchor}->>'kind' = 'image') is true
      and (${t.sourcePublicationId} is null or (${t.imageAnchor}->>'attachmentId' = ${t.sourcePublicationId}) is true)`,
    ),
  }),
);

export const mediaSharedLocations = pgTable(
  "media_shared_locations",
  {
    publicationId: text("publication_id").notNull(),
    livePublicationId: text("live_publication_id").references(
      () => mediaPublications.id,
      { onDelete: "set null" },
    ),
    profileId: text("profile_id").notNull(),
    priorProfileId: text("prior_profile_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    objectId: text("object_id").notNull(),
    generation: integer("generation").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    versionId: text("version_id"),
    state: text("state", {
      enum: ["queued", "available", "retiring", "retired"],
    }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    key: primaryKey({ columns: [t.publicationId, t.profileId] }),
    generation: index("media_shared_locations_generation_idx").on(
      t.objectId,
      t.generation,
    ),
    pending: index("media_shared_locations_next_attempt_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.state} <> 'retired'`),
    seal: check(
      "media_shared_locations_exact_seal_check",
      sql`${t.generation} > 0 and ${t.sizeBytes} between 0 and 26214400 and
      ${t.fingerprint} ~ '^[a-f0-9]{64}$' and ${t.sha256} ~ '^[a-f0-9]{64}$'
      and (${t.livePublicationId} is null or ${t.livePublicationId} = ${t.publicationId})
      and (${t.versionId} is null or length(${t.versionId}) between 1 and 1024)
      and (${t.state} not in ('available','retiring','retired') or ${t.versionId} is not null)`,
    ),
  }),
);

export const webPreviewBundles = pgTable(
  "web_preview_bundles",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    authorId: text("author_id").references(() => users.id, {
      onDelete: "set null",
    }),
    label: text("label").notNull(),
    intentKey: text("intent_key").notNull(),
    profile: text("profile", { enum: ["static", "interactive"] }).notNull(),
    entryPath: text("entry_path").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    intent: unique("web_preview_bundles_intent_uq").on(t.runId, t.intentKey),
    runOwner: unique("web_preview_bundles_run_id_uq").on(t.runId, t.id),
    shape: check(
      "web_preview_bundles_shape_check",
      sql`${t.profile} in ('static', 'interactive')
    and ${t.manifestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const webPreviewMembers = pgTable(
  "web_preview_members",
  {
    runId: text("run_id").notNull(),
    bundleId: text("bundle_id").notNull(),
    path: text("path").notNull(),
    publicationId: text("publication_id").notNull(),
    generation: integer("generation").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    mediaType: text("media_type").notNull(),
  },
  (t) => ({
    key: primaryKey({ columns: [t.bundleId, t.path] }),
    bundle: foreignKey({
      name: "web_preview_members_bundle_fk",
      columns: [t.runId, t.bundleId],
      foreignColumns: [webPreviewBundles.runId, webPreviewBundles.id],
    }).onDelete("cascade"),
    source: foreignKey({
      name: "web_preview_members_publication_fk",
      columns: [t.runId, t.publicationId],
      foreignColumns: [mediaPublications.runId, mediaPublications.id],
    }).onDelete("cascade"),
    shape: check(
      "web_preview_members_shape_check",
      sql`${t.generation} > 0
    and ${t.sizeBytes} between 0 and 8388608 and ${t.sha256} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const webPreviewSessions = pgTable(
  "web_preview_sessions",
  {
    id: text("id").primaryKey(),
    bundleId: text("bundle_id")
      .notNull()
      .references(() => webPreviewBundles.id, { onDelete: "cascade" }),
    reviewerId: text("reviewer_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    origin: text("origin").notNull(),
    embedderOrigin: text("embedder_origin").notNull(),
    exchangeDigest: text("exchange_digest").notNull(),
    exchangeExpiresAt: timestamp("exchange_expires_at", {
      withTimezone: true,
    }).notNull(),
    accessDigest: text("access_digest"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    expiry: index("web_preview_sessions_expiry_idx").on(t.expiresAt),
    shape: check(
      "web_preview_sessions_secrets_check",
      sql`${t.exchangeDigest} ~ '^[a-f0-9]{64}$'
    and (${t.accessDigest} is null or ${t.accessDigest} ~ '^[a-f0-9]{64}$')`,
    ),
  }),
);

export const livePreviewProfiles = pgTable(
  "live_preview_profiles",
  {
    id: text("id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    declaration: jsonb("declaration").$type<LivePreviewProfile>().notNull(),
    digest: text("digest").notNull(),
    approvedDigest: text("approved_digest"),
    approvedBy: text("approved_by").references(() => users.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    key: primaryKey({ columns: [t.projectId, t.id] }),
    approval: check(
      "live_preview_profiles_approval_check",
      sql`${t.digest} ~ '^[a-f0-9]{64}$'
    and (${t.approvedDigest} is null or ${t.approvedDigest} = ${t.digest})`,
    ),
  }),
);

export const livePreviewLeases = pgTable(
  "live_preview_leases",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    hostId: text("host_id")
      .notNull()
      .references(() => executionHosts.id),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => executionAssignments.id),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    workspaceId: text("workspace_id").notNull(),
    profileId: text("profile_id").notNull(),
    profileDigest: text("profile_digest").notNull(),
    profile: jsonb("profile").$type<LivePreviewProfile>().notNull(),
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    intentKey: text("intent_key").notNull(),
    state: text("state", {
      enum: ["starting", "ready", "stopping", "stopped", "failed"],
    }).notNull(),
    containerId: text("container_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    touchedAt: timestamp("touched_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    intent: unique("live_preview_leases_intent_uq").on(t.runId, t.intentKey),
    active: uniqueIndex("live_preview_leases_active_run_idx")
      .on(t.runId)
      .where(sql`${t.state} in ('starting', 'ready', 'stopping')`),
    host: index("live_preview_leases_host_idx").on(t.hostId, t.state),
    expiry: index("live_preview_leases_expiry_idx").on(t.expiresAt),
    shape: check(
      "live_preview_leases_incarnation_check",
      sql`${t.assignmentEpoch} > 0
    and ${t.state} in ('starting', 'ready', 'stopping', 'stopped', 'failed')
    and ${t.profileDigest} ~ '^[a-f0-9]{64}$'
    and (${t.state} <> 'ready' or ${t.containerId} ~ '^[a-f0-9]{64}$') is true`,
    ),
  }),
);

export const chunkedRecordings = pgTable(
  "chunked_recordings",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    intentKey: text("intent_key").notNull(),
    name: text("name").notNull(),
    generation: integer("generation").default(1).notNull(),
    sha256: text("sha256").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    intent: unique("chunked_recordings_run_intent_uq").on(t.runId, t.intentKey),
    owner: unique("chunked_recordings_run_id_uq").on(t.runId, t.id),
    shape: check(
      "chunked_recordings_seal_check",
      sql`${t.generation} = 1 and ${t.sizeBytes} > 8388608
    and ${t.sizeBytes} <= 262144000 and ${t.sha256} ~ '^[a-f0-9]{64}$' and ${t.manifestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const recordingChunks = pgTable(
  "recording_chunks",
  {
    runId: text("run_id").notNull(),
    recordingId: text("recording_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    publicationId: text("publication_id").notNull(),
    generation: integer("generation").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
  },
  (t) => ({
    key: primaryKey({ columns: [t.recordingId, t.ordinal] }),
    recording: foreignKey({
      name: "recording_chunks_recording_fk",
      columns: [t.runId, t.recordingId],
      foreignColumns: [chunkedRecordings.runId, chunkedRecordings.id],
    }).onDelete("cascade"),
    source: foreignKey({
      name: "recording_chunks_publication_fk",
      columns: [t.runId, t.publicationId],
      foreignColumns: [mediaPublications.runId, mediaPublications.id],
    }).onDelete("cascade"),
    shape: check(
      "recording_chunks_seal_check",
      sql`${t.ordinal} between 0 and 63 and ${t.generation} > 0
    and ${t.sizeBytes} between 1 and 4194304 and ${t.sha256} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);
