import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ResultProfileMap } from "@/lib/run-results/types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  timestamp,
  unique,
  index,
  boolean,
  uniqueIndex,
  type AnyPgColumn,
  foreignKey,
  check,
  uuid,
  bigint,
  primaryKey,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { executionHosts } from "./execution-hosts";
import { platformAcpRunners } from "./platform";
import { projects, projectHostOperations } from "./projects";

import {
  dependencyKinds,
  type ProjectDependencyPin,
  dependencyAttemptStatuses,
  dependencyStages,
  type DependencyCheckpoint,
} from "@/lib/project-dependencies/types";

// Immutable, globally content-addressed Flow package revision (M10, ADR-021).
// One row per (flow_ref_id, resolved_revision); the system cache
// ~/.maister/flows/<id>@<sha>/ is shared across projects, so revisions are not
// project-scoped. `package_status` is the GLOBAL revision lifecycle; per-project
// enablement lives on `flows`.
export const flowRevisions = pgTable(
  "flow_revisions",
  {
    id: text("id").primaryKey(),
    flowRefId: text("flow_ref_id").notNull(),
    source: text("source").notNull(),
    versionLabel: text("version_label").notNull(),
    resolvedRevision: text("resolved_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    manifest: jsonb("manifest").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    engineMin: text("engine_min"),
    engineMax: text("engine_max"),
    defaultRunnerId: text("default_runner_id").references(
      () => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    contract: jsonb("contract"),
    installedPath: text("installed_path").notNull(),
    setupStatus: text("setup_status", {
      enum: ["not_required", "pending", "done", "failed"],
    })
      .notNull()
      .default("pending"),
    packageStatus: text("package_status", {
      enum: ["Discovered", "Installing", "Installed", "Failed", "Removed"],
    })
      .notNull()
      .default("Installing"),
    // Two-axis trust (§4.2): exec_trust gates setup.sh and MCP stdio spawn.
    // Default 'untrusted'; flipped to 'trusted' via POST trust-executable (T-B3).
    execTrust: text("exec_trust", { enum: ["untrusted", "trusted"] })
      .notNull()
      .default("untrusted"),
    installedAt: timestamp("installed_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // ADR-165 (0129): the package's NAMED agent result contracts, resolved at
    // install for EVERY member flow in the same statement that writes the
    // revision. A delegated agent child's `resultProfile` resolves against THIS
    // map on the parent run's PINNED revision. NULL = the package declares none.
    resultProfiles: jsonb("result_profiles").$type<ResultProfileMap>(),
  },
  (t) => ({
    uniqRefRevision: unique("flow_revisions_ref_revision_uq").on(
      t.flowRefId,
      t.resolvedRevision,
    ),
  }),
);

// Project-scoped enablement pointer for a Flow id. Keeps the denormalized
// source/version/revision/manifest/... columns as a cache of the CURRENTLY
// ENABLED revision (refreshed on enable/upgrade/rollback); runtime byte
// authority is `flow_revisions` via runs.flow_revision_id.
export const flows = pgTable(
  "flows",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    flowRefId: text("flow_ref_id").notNull(),
    source: text("source").notNull(),
    version: text("version").notNull(),
    revision: text("revision").notNull().default("unknown"),
    installedPath: text("installed_path").notNull(),
    manifest: jsonb("manifest").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    enabledRevisionId: text("enabled_revision_id").references(
      () => flowRevisions.id,
      { onDelete: "set null" },
    ),
    enablementState: text("enablement_state", {
      enum: [
        "Installed",
        "Enabled",
        "UpdateAvailable",
        "Deprecated",
        "Disabled",
        "Failed",
      ],
    })
      .notNull()
      .default("Installed"),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    versionBinding: text("version_binding", { enum: ["pinned", "latest"] })
      .notNull()
      .default("latest"),
    // ADR-088: membership in an attached package group (null = standalone).
    // Detach removes the group in its own transaction — no ON DELETE action.
    packageInstallId: text("package_install_id").references(
      () => packageInstalls.id,
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectId: unique("flows_project_id_uq").on(t.projectId, t.id),
    uniqFlowRefPerProject: unique("flows_project_ref_uq").on(
      t.projectId,
      t.flowRefId,
    ),
  }),
);

// M22 flow-graph layout: authored node positions live in the flow.yaml
// `presentation` section (ADR-064), NOT a DB store. The dropped
// `flow_graph_layouts` table (migration 0024) is reverted in migration 0030.

// M13 (ADR-040): Flow roles are project-scoped routing labels, not RBAC.
// Authorization still comes from project_members.role through authz.ts.
export const projectFlowRoles = pgTable(
  "project_flow_roles",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    roleRef: text("role_ref").notNull(),
    label: text("label").notNull(),
    description: text("description"),
    source: text("source", { enum: ["config", "flow", "system"] })
      .notNull()
      .default("config"),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRole: unique("project_flow_roles_project_key_uq").on(
      t.projectId,
      t.roleRef,
    ),
    idxProject: index("project_flow_roles_project_idx").on(t.projectId),
  }),
);

export type CapabilityKind =
  | "mcp"
  | "skill"
  | "rule"
  | "setting"
  | "restriction"
  | "tool"
  | "agent_definition"
  | "env_profile";

export type CapabilitySource = "platform" | "project" | "flow-package";

export type CapabilityEnforceability =
  "enforced" | "instructed" | "unsupported";

export type CapabilityAgent = AdapterId;

export type CapabilityAgents =
  CapabilityAgent[] | Partial<Record<CapabilityAgent, string>>;

export const capabilityRecords = pgTable(
  "capability_records",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    capabilityRefId: text("capability_ref_id").notNull(),
    kind: text("kind", {
      enum: [
        "mcp",
        "skill",
        "rule",
        "setting",
        "restriction",
        "tool",
        "agent_definition",
        "env_profile",
      ],
    }).notNull(),
    label: text("label").notNull(),
    source: text("source", {
      enum: ["platform", "project", "flow-package"],
    }).notNull(),
    version: text("version"),
    revision: text("revision"),
    agents: jsonb("agents").$type<CapabilityAgents>().notNull(),
    enforceability: text("enforceability", {
      enum: ["enforced", "instructed", "unsupported"],
    })
      .notNull()
      .default("instructed"),
    selectedByDefault: boolean("selected_by_default").notNull().default(true),
    selectable: boolean("selectable").notNull().default(true),
    material: jsonb("material")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    disabledAt: timestamp("disabled_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqCapabilityRefPerProject: unique("capability_records_project_ref_uq").on(
      t.projectId,
      t.source,
      t.kind,
      t.capabilityRefId,
    ),
    idxProjectKindSelectable: index("capability_records_project_kind_idx").on(
      t.projectId,
      t.kind,
      t.selectable,
    ),
  }),
);

export type AuthoredCapabilityKind = "rule" | "skill" | "flow";

export type AuthoredCapabilityLifecycle = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export const authoredCapabilities = pgTable(
  "authored_capabilities",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["rule", "skill", "flow"] }).notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    lifecycle: text("lifecycle", {
      enum: ["DRAFT", "PUBLISHED", "ARCHIVED"],
    })
      .notNull()
      .default("DRAFT"),
    draftVersion: integer("draft_version").notNull().default(1),
    currentDraftRevisionId: text("current_draft_revision_id"),
    currentPublishedRevisionId: text("current_published_revision_id"),
    sourceFlowRefId: text("source_flow_ref_id"),
    lockedByUserId: text("locked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lockedBySession: text("locked_by_session"),
    lockExpiresAt: timestamp("lock_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectKindSlug: unique(
      "authored_capabilities_project_kind_slug_uq",
    ).on(t.projectId, t.kind, t.slug),
    idxProjectKind: index("authored_capabilities_project_kind_idx").on(
      t.projectId,
      t.kind,
    ),
  }),
);

export const authoredCapabilityRevisions = pgTable(
  "authored_capability_revisions",
  {
    id: text("id").primaryKey(),
    capabilityId: text("capability_id")
      .notNull()
      .references(() => authoredCapabilities.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["rule", "skill", "flow"] }).notNull(),
    revisionNumber: integer("revision_number").notNull(),
    lifecycle: text("lifecycle", {
      enum: ["DRAFT", "PUBLISHED", "ARCHIVED"],
    })
      .notNull()
      .default("DRAFT"),
    draftVersion: integer("draft_version").notNull(),
    title: text("title").notNull(),
    body: jsonb("body").$type<Record<string, unknown>>().notNull().default({}),
    manifest: jsonb("manifest").$type<Record<string, unknown> | null>(),
    schemaVersion: integer("schema_version").notNull().default(1),
    contentHash: text("content_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    publishedAt: timestamp("published_at", {
      withTimezone: true,
      mode: "date",
    }),
    archivedAt: timestamp("archived_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    uniqCapabilityRevision: unique(
      "authored_capability_revisions_capability_revision_uq",
    ).on(t.capabilityId, t.revisionNumber),
    uniqActiveDraft: uniqueIndex(
      "authored_capability_revisions_active_draft_uq",
    )
      .on(t.capabilityId)
      .where(sql`${t.lifecycle} = 'DRAFT'`),
    idxCapabilityLifecycle: index(
      "authored_capability_revisions_capability_lifecycle_idx",
    ).on(t.capabilityId, t.lifecycle),
  }),
);

export const projectFlowRunnerDefaults = pgTable(
  "project_flow_runner_defaults",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    flowId: text("flow_id")
      .notNull()
      .references(() => flows.id, { onDelete: "cascade" }),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectFlow: unique("project_flow_runner_defaults_project_flow_uq").on(
      t.projectId,
      t.flowId,
    ),
  }),
);

export const flowRunnerRemaps = pgTable(
  "flow_runner_remaps",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    flowRevisionId: text("flow_revision_id")
      .notNull()
      .references(() => flowRevisions.id, { onDelete: "cascade" }),
    // M42 (ADR-114): per-slot binding key — `session:<name>` |
    // `consensus:<nodeId>:<participantId>` | `consensus:<nodeId>:synthesizer`.
    // Replaces the per-step (step_id, source_runner_id) key; slots are NEVER
    // deduped by intent.
    slotKey: text("slot_key").notNull(),
    mappedRunnerId: text("mapped_runner_id").references(
      () => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    status: text("status", { enum: ["Pending", "Mapped"] })
      .notNull()
      .default("Pending"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRevisionSlot: unique(
      "flow_runner_remaps_project_revision_slot_uq",
    ).on(t.projectId, t.flowRevisionId, t.slotKey),
    idxMappedRunner: index("flow_runner_remaps_mapped_runner_idx").on(
      t.mappedRunnerId,
    ),
  }),
);

// Immutable per-(project, capabilityRefId, resolvedRevision) capability bundle record.
// Mirrors flowRevisions in structure: one row per resolved git revision,
// globally content-addressed, project-scoped (capabilities live per project).
export const capabilityImports = pgTable(
  "capability_imports",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    capabilityRefId: text("capability_ref_id").notNull(),
    source: text("source").notNull(),
    versionTag: text("version_tag").notNull(),
    resolvedRevision: text("resolved_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    manifest: jsonb("manifest").notNull(),
    installedPath: text("installed_path").notNull(),
    setupStatus: text("setup_status", {
      enum: ["not_required", "pending", "done", "failed"],
    })
      .notNull()
      .default("pending"),
    packageStatus: text("package_status", {
      enum: ["Discovered", "Installing", "Installed", "Failed", "Removed"],
    })
      .notNull()
      .default("Installing"),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    // ADR-088: membership in an attached package group (null = standalone).
    packageInstallId: text("package_install_id").references(
      () => packageInstalls.id,
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRefRevision: unique(
      "capability_imports_project_ref_revision_uq",
    ).on(t.projectId, t.capabilityRefId, t.resolvedRevision),
  }),
);

// --- Package management (ADR-088, migration 0048) ---------------------------
// Platform catalog of package monorepo sources. `discovered` caches the last
// successful refresh ([{name, tags[]}]); failures keep the stale snapshot.
export const packageSources = pgTable("package_sources", {
  id: text("id").primaryKey(),
  // ADR-132: a git URL for kind 'git'; the ABSOLUTE host directory path for
  // kind 'local' (admin-registered, digest-as-version discovery).
  url: text("url").notNull().unique("package_sources_url_uq"),
  kind: text("kind", { enum: ["git", "local"] })
    .notNull()
    .default("git"),
  // ADR-132: per-source publish PR base (git sources only). NULL =
  // auto-detect the remote default branch, fallback "main".
  baseBranch: text("base_branch"),
  enabled: boolean("enabled").notNull().default(true),
  note: text("note"),
  discovered: jsonb("discovered")
    .$type<DiscoveredPackageEntry[]>()
    .notNull()
    .default([]),
  lastCheckedAt: timestamp("last_checked_at", {
    withTimezone: true,
    mode: "date",
  }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export type DiscoveredPackageEntry = {
  name: string;
  // packages/<dir> subdir in the source monorepo (may differ from name).
  dir: string;
  tags: string[];
  // ADR-132: `local-<digest12>` of the package dir's CURRENT bytes — local
  // sources only (digest-as-version; git sources keep tags).
  digestVersionLabel?: string;
};

// Immutable installed package revision (two-phase Installing → Installed).
// `manifest` holds the parsed maister-package.yaml plus the skills/agents
// inventory; `installed_path` is NEVER projected to clients.
export const packageInstalls = pgTable(
  "package_installs",
  {
    id: text("id").primaryKey(),
    sourceUrl: text("source_url").notNull(),
    name: text("name").notNull(),
    versionLabel: text("version_label").notNull(),
    resolvedRevision: text("resolved_revision").notNull(),
    manifest: jsonb("manifest").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    installedPath: text("installed_path").notNull(),
    packageStatus: text("package_status", {
      enum: ["Discovered", "Installing", "Installed", "Failed", "Removed"],
    })
      .notNull()
      .default("Installing"),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    // M39 Stream B (ADR-107, migration 0074): the back-edge from a cut install
    // to the centralized local package + working-dir commit it was cut from, so
    // a project's attached cut can detect a newer available cut at launch.
    sourceLocalPackageId: text("source_local_package_id").references(
      (): AnyPgColumn => localPackages.id,
      { onDelete: "set null" },
    ),
    sourceCommitSha: text("source_commit_sha"),
  },
  (t) => ({
    uniqSourceNameRevision: unique("package_installs_source_name_rev_uq").on(
      t.sourceUrl,
      t.name,
      t.resolvedRevision,
    ),
  }),
);

// Per-project package enablement: at most one attached version of a package
// name per project. Group membership rides flows.package_install_id +
// capability_imports.package_install_id (one attach/detach transaction).
export const projectPackageAttachments = pgTable(
  "project_package_attachments",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    packageInstallId: text("package_install_id")
      .notNull()
      .references(() => packageInstalls.id, { onDelete: "restrict" }),
    packageName: text("package_name").notNull(),
    attachedAt: timestamp("attached_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    scopeRevision: integer("scope_revision").notNull().default(1),
  },
  (t) => ({
    projectAttachment: unique("project_package_attachments_owner_id_uq").on(
      t.projectId,
      t.id,
    ),
    uniqProjectPackage: unique(
      "project_package_attachments_project_name_uq",
    ).on(t.projectId, t.packageName),
  }),
);

export const projectDependencyDeclarations = pgTable(
  "project_dependency_declarations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: dependencyKinds }).notNull(),
    logicalId: text("logical_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    generation: integer("generation").notNull().default(1),
    desired: jsonb("desired").$type<ProjectDependencyPin>().notNull(),
    effectiveAttachmentId: text("effective_attachment_id"),
    effectiveRevision: text("effective_revision"),
    effectiveGeneration: integer("effective_generation"),
  },
  (t) => ({
    owner: unique("dependency_head_owner_uq").on(t.projectId, t.id),
    attachmentOwner: foreignKey({
      name: "dependency_attachment_owner_fk",
      columns: [t.projectId, t.effectiveAttachmentId],
      foreignColumns: [
        projectPackageAttachments.projectId,
        projectPackageAttachments.id,
      ],
    }),
    attachment: unique("dependency_effective_attachment_uq").on(
      t.effectiveAttachmentId,
    ),
    flowNamespace: uniqueIndex("dependency_flow_namespace_uq")
      .on(t.projectId, t.logicalId)
      .where(sql`${t.kind} IN ('flow','package')`),
    importNamespace: uniqueIndex("dependency_import_namespace_uq")
      .on(t.projectId, t.logicalId)
      .where(sql`${t.kind} IN ('capability_import','package')`),
    shape: check(
      "dependency_head_shape",
      sql`
      ${t.kind} IN ('package','flow','capability_import') AND length(${t.logicalId}) > 0 AND ${t.ordinal} >= 0 AND ${t.generation} >= 1
      AND jsonb_typeof(${t.desired}) = 'object' AND ${t.desired} ?& ARRAY['source','version']
      AND jsonb_typeof(${t.desired}->'source') = 'string' AND length(${t.desired}->>'source') > 0
      AND jsonb_typeof(${t.desired}->'version') = 'string' AND length(${t.desired}->>'version') > 0
      AND (${t.effectiveGeneration} IS NULL) = (${t.effectiveRevision} IS NULL)
      AND (${t.effectiveGeneration} IS NULL OR ${t.effectiveGeneration} BETWEEN 1 AND ${t.generation})
      AND (${t.effectiveAttachmentId} IS NULL OR (${t.kind} = 'package' AND ${t.effectiveRevision} IS NOT NULL))`,
    ),
  }),
);

export const projectDependencyAttempts = pgTable(
  "project_dependency_attempts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id").notNull(),
    declarationId: text("declaration_id").notNull(),
    generation: integer("generation").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    desired: jsonb("desired").$type<ProjectDependencyPin>().notNull(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    status: text("status", { enum: dependencyAttemptStatuses })
      .notNull()
      .default("pending"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
    claimToken: text("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    stage: text("stage", { enum: dependencyStages }),
    reason: text("reason"),
    resolvedRevision: text("resolved_revision"),
    memberRef: text("member_ref"),
    retryOfAttemptId: text("retry_of_attempt_id"),
    checkpoint: jsonb("checkpoint")
      .$type<DependencyCheckpoint>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: foreignKey({
      name: "dependency_attempt_owner_fk",
      columns: [t.projectId, t.declarationId],
      foreignColumns: [
        projectDependencyDeclarations.projectId,
        projectDependencyDeclarations.id,
      ],
    }).onDelete("cascade"),
    identity: unique("dependency_attempt_number_uq").on(
      t.declarationId,
      t.generation,
      t.attemptNo,
    ),
    retryOwner: unique("dependency_attempt_owner_generation_uq").on(
      t.declarationId,
      t.generation,
      t.id,
    ),
    retrySource: foreignKey({
      name: "dependency_retry_owner_fk",
      columns: [t.declarationId, t.generation, t.retryOfAttemptId],
      foreignColumns: [t.declarationId, t.generation, t.id],
    }),
    retryReceipt: unique("dependency_retry_receipt_uq").on(t.retryOfAttemptId),
    claim: uniqueIndex("dependency_single_claim_uq")
      .on(t.declarationId)
      .where(sql`${t.status} = 'running'`),
    due: index("dependency_attempt_due_idx")
      .on(t.dueAt, t.projectId)
      .where(sql`${t.status} = 'pending'`),
    expired: index("dependency_attempt_expiry_idx")
      .on(t.leaseExpiresAt)
      .where(sql`${t.status} = 'running'`),
    shape: check(
      "dependency_attempt_shape",
      sql`
      ${t.generation} >= 1 AND ${t.attemptNo} >= 1
      AND ${t.status} IN ('pending','running','failed','succeeded','recovery_required')
      AND (${t.status} = 'running') = (${t.claimToken} IS NOT NULL)
      AND (${t.status} = 'running') = (${t.leaseExpiresAt} IS NOT NULL)
      AND (${t.stage} IS NULL OR ${t.stage} IN ('resolve','install','attach','setup','projection'))
      AND (${t.reason} IS NULL OR length(${t.reason}) BETWEEN 1 AND 512)
      AND (${t.status} NOT IN ('failed','recovery_required') OR (${t.reason} IS NOT NULL AND ${t.stage} IS NOT NULL))
      AND (${t.status} <> 'recovery_required' OR (${t.stage} = 'setup' AND ${t.memberRef} IS NOT NULL AND ${t.resolvedRevision} IS NOT NULL))`,
    ),
  }),
);

// Effective Flow rows and detach decisions commit together with their pending filesystem projections.
export const projectFlowLinkPublications = pgTable(
  "project_flow_link_publications",
  {
    operationId: text("operation_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    flowRefId: text("flow_ref_id").notNull(),
    workspaceRoot: text("workspace_root"),
    targetKind: text("target_kind", { enum: ["local_path", "host_managed"] })
      .notNull()
      .default("local_path"),
    parentOperationId: text("parent_operation_id"),
    executionHostId: text("execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    hostStoreId: text("host_store_id"),
    hostOperationId: uuid("host_operation_id").references(
      () => projectHostOperations.id,
      { onDelete: "restrict" },
    ),
    checkoutGeneration: integer("checkout_generation"),
    projectionRevision: bigint("projection_revision", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    action: text("action", { enum: ["publish", "detach"] }),
    pinDigest: text("pin_digest"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
    reason: text("reason"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.operationId, t.flowRefId] }),
    due: index("project_flow_link_publication_due_idx")
      .on(t.dueAt)
      .where(sql`${t.settledAt} IS NULL`),
    hostOperation: uniqueIndex("flow_link_host_operation")
      .on(t.hostOperationId)
      .where(sql`${t.hostOperationId} IS NOT NULL`),
    target: uniqueIndex("flow_link_projection_revision")
      .on(
        t.projectId,
        t.flowRefId,
        t.executionHostId,
        t.hostStoreId,
        t.projectionRevision,
      )
      .where(sql`${t.targetKind} = 'host_managed'`),
    intent: uniqueIndex("flow_link_parent_target")
      .on(t.parentOperationId, t.flowRefId, t.executionHostId, t.hostStoreId)
      .where(sql`${t.targetKind} = 'host_managed'`),
    shape: check(
      "flow_link_projection_scope",
      sql`(${t.projectionRevision} > 0 AND (
      (${t.targetKind} = 'local_path' AND ${t.workspaceRoot} <> '' AND
        num_nonnulls(${t.executionHostId}, ${t.hostStoreId}, ${t.hostOperationId}, ${t.checkoutGeneration},
          ${t.action}, ${t.pinDigest}, ${t.parentOperationId}, ${t.settledAt}) = 0)
      OR (${t.targetKind} = 'host_managed' AND ${t.workspaceRoot} IS NULL AND
        ${t.executionHostId} IS NOT NULL AND ${t.hostStoreId} <> '' AND ${t.parentOperationId} <> '' AND
        ${t.action} IN ('publish','detach') AND ${t.pinDigest} ~ '^[a-f0-9]{64}$' AND
        ((${t.hostOperationId} IS NULL AND ${t.checkoutGeneration} IS NULL)
          OR (${t.hostOperationId} IS NOT NULL AND ${t.checkoutGeneration} > 0)))
    )) IS TRUE`,
    ),
  }),
);

export const projectDependencySetupReceipts = pgTable(
  "project_dependency_setup_receipts",
  {
    materialKey: text("material_key").primaryKey(),
    physicalKey: text("physical_key"),
    executionHostId: text("execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    hostStoreId: text("host_store_id"),
    hostOperationId: uuid("host_operation_id").references(
      () => projectHostOperations.id,
      { onDelete: "restrict" },
    ),
    installGeneration: integer("install_generation"),
    scriptDigest: text("script_digest"),
    contentWitness: text("content_witness"),
    status: text("status", {
      enum: ["running", "succeeded", "failed"],
    }).notNull(),
    claimToken: text("claim_token").notNull(),
    ownerHost: text("owner_host"),
    ownerPid: integer("owner_pid"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    localResource: uniqueIndex("setup_local_resource")
      .on(t.physicalKey)
      .where(sql`${t.executionHostId} IS NULL`),
    hostResource: uniqueIndex("setup_host_resource")
      .on(t.executionHostId, t.hostStoreId, t.physicalKey)
      .where(sql`${t.executionHostId} IS NOT NULL AND ${t.status} = 'running'`),
    hostOperation: uniqueIndex("setup_host_operation")
      .on(t.hostOperationId)
      .where(sql`${t.hostOperationId} IS NOT NULL`),
    owner: check(
      "dependency_setup_owner",
      sql`(
      num_nonnulls(${t.executionHostId}, ${t.hostStoreId}, ${t.hostOperationId}, ${t.installGeneration}) = 0
      OR (${t.executionHostId} IS NOT NULL AND ${t.hostStoreId} <> '' AND ${t.hostOperationId} IS NOT NULL
        AND ${t.installGeneration} > 0 AND ${t.physicalKey} ~ '^[a-f0-9]{64}$'
        AND ${t.scriptDigest} ~ '^[a-f0-9]{64}$' AND ${t.contentWitness} ~ '^[a-f0-9]{64}$'
        AND ${t.ownerHost} IS NULL AND ${t.ownerPid} IS NULL)
    ) IS TRUE`,
    ),
    shape: check(
      "dependency_setup_shape",
      sql`${t.status} IN ('running','succeeded','failed') AND (${t.ownerPid} IS NULL OR ${t.ownerPid} > 0)`,
    ),
  }),
);

export const projectPackageMcpScopeOverrides = pgTable(
  "project_package_mcp_scope_overrides",
  {
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => projectPackageAttachments.id, { onDelete: "cascade" }),
    refId: text("ref_id").notNull(),
    scope: text("scope", { enum: ["package", "project"] }).notNull(),
  },
  (t) => ({
    identity: primaryKey({ columns: [t.attachmentId, t.refId] }),
    refCheck: check(
      "project_package_mcp_scope_ref_check",
      sql`length(${t.refId}) BETWEEN 1 AND 128 AND ${t.refId} ~ '^[A-Za-z0-9._-]+$' AND ${t.refId} <> '.' AND position('..' IN ${t.refId}) = 0`,
    ),
    validScope: check(
      "project_package_mcp_scope_valid",
      sql`${t.scope} IN ('package', 'project')`,
    ),
  }),
);

// Editable local package (Flow Studio Phase C, Variant B, ADR-096): a
// platform-scoped, git-backed working directory authored/forked artifacts live
// in and `cut version` installs from. `working_dir` is NEVER projected to
// clients. The lock columns mirror runs.keepalive_until for a session edit-lock.
export const localPackages = pgTable(
  "local_packages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    workingDir: text("working_dir").notNull(),
    status: text("status", { enum: ["active", "archived"] })
      .notNull()
      .default("active"),
    sourceInstallId: text("source_install_id").references(
      () => packageInstalls.id,
      { onDelete: "set null" },
    ),
    sourceRepoUrl: text("source_repo_url"),
    sourceRef: text("source_ref"),
    branchName: text("branch_name"),
    lastCutInstallId: text("last_cut_install_id").references(
      () => packageInstalls.id,
      { onDelete: "set null" },
    ),
    lockedByUserId: text("locked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lockedBySession: text("locked_by_session"),
    lockExpiresAt: timestamp("lock_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    // M36 (ADR-096): per-project default "virtual" local package for element-level
    // forks. project_id is NULL for named, platform-scoped local packages; a
    // default always names its owning project (CASCADE: a deleted project drops
    // its default). The partial-unique index enforces <=1 default per project.
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    isDefault: boolean("is_default").notNull().default(false),
    // M39 Stream B (ADR-113, migration 0074): the PR-to-source publish result —
    // the stable `maister/<pkg-slug>` branch last pushed and the opened PR URL.
    lastPushedBranch: text("last_pushed_branch"),
    lastPrUrl: text("last_pr_url"),
    // M39 Stream B (ADR-113, migration 0075): publish mutex. A non-null timestamp
    // means a publish of THIS package is in progress; a value older than the mutex
    // TTL is reclaimable so a crashed publish never wedges the package. Set by
    // acquirePublishLock, cleared by releasePublishLock (publish.ts critical section).
    publishingStartedAt: timestamp("publishing_started_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-132 (migration 0097): durable upstream-sync intent. Persisted in a tx
    // BEFORE the first merge disk write; cleared in the SAME tx that advances
    // the fork lineage (source_install_id/source_ref). NULL = no sync in flight;
    // pending + tree state is the single crash-window discriminant.
    syncState: jsonb("sync_state").$type<LocalPackageSyncState | null>(),
    // Canonical Studio Flow creation uses this private, durable operation
    // journal across the DB + filesystem + git boundary. It is never projected
    // to a client; a non-null value blocks concurrent package mutations until
    // recovery deterministically completes or reports a conflict.
    creationState: jsonb(
      "creation_state",
    ).$type<LocalPackageCreationState | null>(),
  },
  (t) => ({
    defaultPerProject: uniqueIndex("local_packages_default_per_project")
      .on(t.projectId)
      .where(sql`${t.isDefault}`),
  }),
);

// ADR-132: the sync_state jsonb contract — {targetInstallId, targetRef,
// conflictedFiles, startedAt(ISO)}. conflictedFiles empty = "syncing";
// non-empty = "conflicted"; the resolve marker scan is the UNION of these
// files' current bytes and the dirty set (the list is a display hint).
export type LocalPackageSyncState = {
  targetInstallId: string;
  targetRef: string;
  conflictedFiles: string[];
  startedAt: string;
};

export type LocalPackageCreationState = {
  operationId: string;
  kind: "create_package_with_flow" | "add_flow";
  phase: "claimed" | "scaffolded" | "git_initialized" | "recovery_required";
  flowId: string;
  manifestHash: string;
  flowHash: string;
  originalManifestHash?: string;
  startedAt: string;
};

export type LocalPackage = typeof localPackages.$inferSelect;

export type ProjectFlowRunnerDefault =
  typeof projectFlowRunnerDefaults.$inferSelect;

export type FlowRunnerRemap = typeof flowRunnerRemaps.$inferSelect;

export type Flow = typeof flows.$inferSelect;

export type FlowRevision = typeof flowRevisions.$inferSelect;

export type FlowEnablementState = Flow["enablementState"];

export type FlowTrustStatus = Flow["trustStatus"];

export type FlowPackageStatus = FlowRevision["packageStatus"];

export type FlowSetupStatus = FlowRevision["setupStatus"];

export type FlowRevisionExecTrust = FlowRevision["execTrust"];

export type ProjectFlowRole = typeof projectFlowRoles.$inferSelect;

export type CapabilityImport = typeof capabilityImports.$inferSelect;

export type CapabilityImportInsert = typeof capabilityImports.$inferInsert;

export type PackageSource = typeof packageSources.$inferSelect;

export type PackageInstall = typeof packageInstalls.$inferSelect;

export type ProjectPackageAttachment =
  typeof projectPackageAttachments.$inferSelect;
