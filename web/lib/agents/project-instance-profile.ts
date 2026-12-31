import "server-only";

import type {
  AgentRouteWhenSource,
  ParsedAgentDefinition,
} from "./definition";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "./capability-controls-schema";
import type { RunnerCatalogEntry } from "@/lib/acp-runners/resolve";
import type { ContextRepoDecl } from "@/lib/context-mounts/types";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type {
  AgentExecutionPolicyRecommendation,
  AgentWorkspace,
  McpConfigOverlay,
} from "@/lib/db/schema";
import type {
  ResolvedSelectedSkill,
  SelectedSkillDriftEntry,
} from "@/lib/capabilities/selected-skills";
import type { CapabilityCatalogRecord } from "@/lib/capabilities/types";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";

import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  agentSelectedSkillPinsSchema,
  agentToolAuthorityOverrideSchema,
  nativeSubagentPolicySchema,
} from "./capability-controls-schema";
import { resolveAgentConfig } from "./config";
import { resolveEffectiveRouteWhen } from "./definition";
import { resolveEffectiveAgentDefinition, splitQualifiedAgentId } from "./effective";
import { resolveAgentLaunchExecutionPolicy } from "./execution-policy";
import { runnerCatalogEntry } from "./runner-catalog";
import { resolveAgentMcpAuthorityView } from "./tool-authority";

import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { resolveAgentRunner } from "@/lib/acp-runners/resolve";
import {
  agentProjectLinks,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
} from "@/lib/db/schema";
import {
  canonicalSelectedSkillPins,
  canonicalToolAuthorityOverride,
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "@/lib/tasks/agent-attachment-digest";
import { resolveAgentSelectedSkills } from "@/lib/capabilities/selected-skills";
import {
  agentMcpTargets,
  eligibleAgentMcpRecord,
  matchesAgentMcpTarget,
  mcpTargetSchema,
  type AgentMcpTarget,
} from "@/lib/capabilities/mcp-targets";
import { withBoundPlatformMcpRecords } from "@/lib/capabilities/bound-platform-mcps";
import {
  loadSelectableCapabilities,
  type McpBindingInput,
} from "@/lib/capabilities/resolver";
import {
  loadProjectMcpBindings,
  loadProjectMcpOverlays,
} from "@/lib/mcp/binding-service";
import {
  capabilityRefIdSchema,
  packageManifestMcpSchema,
} from "@/lib/config.schema";
import { type Db } from "@/lib/execution-host/db";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { packageMcpMaterial } from "@/lib/packages/mcp-material";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import { postgresTextSchema } from "@/lib/text-schema";
import {
  inlineSkillSchema,
  QUALIFICATION_SKILL,
} from "@/lib/capabilities/inline-skill";

import { WORKSPACE_INPUT_MAX_FILES } from "../../../runtime/workspace-input-policy";
import { ADDRESSED_PACKAGE_SKILL_SLUG } from "../../../runtime/package-skill-tree";
import { packageSkillAlias } from "../../../runtime/package-names";

const log = pino({ name: "project-agent-profile" });

export const promptOverrideSchema = postgresTextSchema
  .transform((value) => value.replace(/\r\n?/g, "\n"))
  .pipe(
    z
      .string()
      .max(65536)
      .refine((value) => value.trim().length > 0),
  );

export const additionalMcpRefsSchema = z
  .array(capabilityRefIdSchema)
  .max(64)
  .refine(
    (refs) => new Set(refs).size === refs.length,
    "MCP references must be unique",
  );

const linkProfileSchema = z.object({
  revision: z.number().int().positive(),
  promptOverride: promptOverrideSchema.nullable(),
  additionalMcpRefs: additionalMcpRefsSchema,
});

export type ProjectAgentProfile = z.infer<typeof linkProfileSchema>;

export const projectAgentProfileSnapshotSchema = z
  .object({
    version: z.literal(1),
    skillNamespaceVersion: z.literal(1).optional(),
    agentId: z.string().min(1),
    projectId: z.string().min(1),
    packageInstallId: z.string().min(1),
    prompt: postgresTextSchema,
    promptSha256: z.string().regex(/^[a-f0-9]{64}$/),
    promptOrigin: z.enum(["package", "project"]),
    packageMcpRefs: z.array(capabilityRefIdSchema),
    addressedQualificationSkill: inlineSkillSchema.optional(),
    addressedPackageSkills: z
      .array(
        z
          .object({
            slug: z.string().max(128).regex(ADDRESSED_PACKAGE_SKILL_SLUG),
            treeDigest: z.string().regex(/^[a-f0-9]{64}$/),
            projection: z
              .object({
                version: z.literal(1),
                packageName: z.string().min(1),
                alias: z.string().min(1).max(63),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(WORKSPACE_INPUT_MAX_FILES)
      .optional(),
    mcpTargets: z.array(mcpTargetSchema),
    additionalMcpRefs: additionalMcpRefsSchema,
    sharedMcps: z.array(
      z
        .object({
          refId: capabilityRefIdSchema,
          installId: z.string().min(1),
          attachmentId: z.string().min(1),
        })
        .strict(),
    ),
    linkRevision: z.number().int().positive(),
    // ADR-255 (P6/T31): optional sparse fields preserving v1 snapshot readers.
    attachmentLinkRevision: z.number().int().positive().optional(),
    selectedSkillPins: agentSelectedSkillPinsSchema.nullable().optional(),
    toolAuthorityOverride: agentToolAuthorityOverrideSchema
      .nullable()
      .optional(),
    nativeSubagentPolicy: nativeSubagentPolicySchema.optional(),
    attachmentDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .refine(
    (snapshot) =>
      snapshot.addressedQualificationSkill === undefined ||
      snapshot.addressedPackageSkills?.some(({ slug, projection }) =>
        slug === QUALIFICATION_SKILL &&
        (!projection || snapshot.agentId.startsWith(`${projection.packageName}:`)),
      ),
    "Inline qualification instructions require a selected package skill",
  )
  .refine(
    (snapshot) =>
      snapshot.addressedPackageSkills?.every(({ slug, treeDigest, projection }) =>
        snapshot.skillNamespaceVersion === 1
          ? projection !== undefined &&
            (snapshot.selectedSkillPins == null
              ? snapshot.agentId.startsWith(`${projection.packageName}:`)
              : snapshot.selectedSkillPins.some(
                (pin) =>
                  pin.packageName === projection.packageName &&
                  pin.slug === slug && pin.treeDigest === treeDigest,
              )) &&
            projection.alias === packageSkillAlias(projection.packageName, slug)
          : projection === undefined,
      ) ?? true,
    "Package skill projection does not match the captured launch owner",
  )
  .refine(
    (snapshot) =>
      snapshot.promptSha256 ===
      createHash("sha256").update(snapshot.prompt).digest("hex"),
    "Persona digest mismatch",
  );

export type ProjectAgentProfileSnapshot = z.infer<
  typeof projectAgentProfileSnapshotSchema
>;

export async function readProjectAgentProfile(
  db: SqlTransaction,
  projectId: string,
  agentId: string,
): Promise<ProjectAgentProfile | null> {
  const result = await db.execute(sql`
    SELECT l.schedules_revision AS revision, l.prompt_override AS "promptOverride",
           ARRAY(SELECT a.ref_id FROM agent_project_mcp_additions a
                 WHERE a.link_id = l.id ORDER BY a.ref_id) AS "additionalMcpRefs"
    FROM agent_project_links l WHERE l.project_id = ${projectId} AND l.agent_id = ${agentId}
  `);

  if (!result.rows[0]) return null;
  const profile = linkProfileSchema.safeParse(result.rows[0]);

  if (!profile.success)
    throw new MaisterError("CONFIG", "Invalid stored agent instance profile");

  return profile.data;
}

/** Call only after repository-file read authorization. Package adoption can change divergence without a link edit. */
export async function readDivergentAgentIds(
  db: Db,
  projectId: string,
  visibleIds: readonly string[],
  readDefinition: (agentId: string) => ReturnType<typeof resolveEffectiveAgentDefinition>,
): Promise<Set<string>> {
  if (!visibleIds.length) return new Set();
  const { rows } =
    await db.execute(sql`SELECT agent_id,prompt_override FROM agent_project_links
    WHERE project_id=${projectId} AND prompt_override IS NOT NULL AND agent_id IN (${sql.join(
      visibleIds.map((id) => sql`${id}`),
      sql`, `,
    )})`);
  const diverged = new Set<string>();

  for (const row of rows) {
    const { agent_id: agentId, prompt_override: prompt } = z
      .object({ agent_id: z.string(), prompt_override: promptOverrideSchema })
      .parse(row);

    try {
      const effective = await readDefinition(agentId);

      if (effective.parsed.prompt.replace(/\r\n?/g, "\n") !== prompt)
        diverged.add(agentId);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        !["PRECONDITION", "CONFIG"].includes(error.code)
      )
        throw error;
    }
  }

  return diverged;
}

export function applyProjectAgentProfile(
  definition: ParsedAgentDefinition,
  profile: ProjectAgentProfile | null,
): {
  prompt: string;
  mcpRefs: string[];
} {
  return {
    prompt: profile?.promptOverride ?? definition.prompt,
    mcpRefs: [
      ...new Set([
        ...(definition.capabilityProfile?.mcps ?? []),
        ...(profile?.additionalMcpRefs ?? []),
      ]),
    ],
  };
}

/** A package-owned target must still be supplied by an installed, trusted release attached to this project. */
const trustedAgentMcpOwner = sql`(c.source <> 'flow-package' OR c.material->>'packageInstallId' IS NULL OR EXISTS (
  SELECT 1 FROM project_package_attachments a JOIN package_installs i ON i.id=a.package_install_id
  WHERE a.project_id=c.project_id AND i.id=c.material->>'packageInstallId'
    AND i.package_status='Installed' AND i.trust_status IN ('trusted','trusted_by_policy')
))`;

export async function availableAgentMcpCatalog(
  db: SqlTransaction,
  projectId: string,
): Promise<CapabilityCatalogRecord[]> {
  const [catalog, eligible] = await Promise.all([
    loadSelectableCapabilities(projectId, db),
    db.execute(sql`
    SELECT c.id FROM capability_records c WHERE c.project_id=${projectId} AND c.kind='mcp' AND ${trustedAgentMcpOwner}
    `),
  ]);
  const allowed = new Set(eligible.rows.map((row) => row.id));

  return withBoundPlatformMcpRecords(
    db,
    projectId,
    catalog.filter((row) => row.kind === "mcp" && allowed.has(row.id)),
  );
}

/** A package adoption can replace the projection ID and material while the original release stays authorized. */
export async function resolveRetainedAgentMcpCatalog(input: {
  db: SqlTransaction;
  projectId: string;
  refs: readonly string[];
  targets: readonly AgentMcpTarget[];
  bindings: readonly McpBindingInput[];
  overlays: ReadonlyMap<string, McpConfigOverlay>;
}): Promise<{ catalog: CapabilityCatalogRecord[]; selectedMcpIds: string[] }> {
  const { db, projectId, refs, targets, bindings, overlays } = input;
  const catalog = await availableAgentMcpCatalog(db, projectId);
  const retainedByRef = new Map(
    targets.map((target) => [target.refId, target]),
  );
  const bindingByRef = new Map(
    bindings.map((binding) => [binding.refId, binding]),
  );
  const selected = new Set(
    agentMcpTargets(refs, catalog, bindings, overlays)
      .filter((target) =>
        matchesAgentMcpTarget(
          retainedByRef.get(target.refId),
          target,
          bindingByRef.get(target.refId),
        ),
      )
      .map((target) => target.refId),
  );
  const drifted = targets.flatMap((target) => {
    const { refId, revision } = target;

    if (
      target.source !== "flow-package" ||
      !revision ||
      !refs.includes(refId) ||
      selected.has(refId)
    )
      return [];
    const binding = bindingByRef.get(refId);
    const current = eligibleAgentMcpRecord(refId, catalog, binding);
    const installId = current?.material.packageInstallId;

    if (current?.source !== "flow-package" || typeof installId !== "string")
      return [];
    if (current.id === target.recordId && current.revision === revision)
      return [];

    return [{ target, current, installId, revision, binding }];
  });

  if (!drifted.length) return { catalog, selectedMcpIds: [...selected] };
  const { rows } = await db.execute(sql`
    SELECT a.package_install_id AS "currentId", retained.id, retained.resolved_revision AS revision,
      retained.manifest->'spec'->'mcps' AS mcps
    FROM project_package_attachments a
    JOIN package_installs active ON active.id=a.package_install_id
    JOIN package_installs retained ON retained.name=a.package_name
    WHERE a.project_id=${projectId}
      AND a.package_install_id=ANY(${sql.param(drifted.map(({ installId }) => installId))}::text[])
      AND retained.resolved_revision=ANY(${sql.param(drifted.map(({ revision }) => revision))}::text[])
      AND active.package_status='Installed' AND active.trust_status IN ('trusted','trusted_by_policy')
      AND retained.package_status='Installed' AND retained.trust_status IN ('trusted','trusted_by_policy')
  `);
  const restored = new Map<string, CapabilityCatalogRecord>();

  for (const { target, current, installId, revision, binding } of drifted) {
    for (const row of rows) {
      if (
        row.currentId !== installId ||
        row.revision !== revision ||
        typeof row.id !== "string" ||
        !Array.isArray(row.mcps)
      )
        continue;
      const mcp = row.mcps
        .map((entry) => packageManifestMcpSchema.parse(entry))
        .find((entry) => entry.id === target.refId);

      if (!mcp?.transport) continue;
      const candidate = {
        ...current,
        revision,
        material: packageMcpMaterial(mcp, row.id),
      };
      const [proof] = agentMcpTargets(
        [target.refId],
        [candidate],
        bindings,
        overlays,
      );

      if (
        !proof ||
        !matchesAgentMcpTarget(
          { ...target, recordId: current.id },
          proof,
          binding,
        )
      )
        continue;
      restored.set(current.id, candidate);
      selected.add(target.refId);
      log.debug(
        {
          projectId,
          refId: target.refId,
          retainedInstallId: row.id,
          activeInstallId: installId,
          revision,
        },
        "Restored retained agent MCP after package projection change",
      );
      break;
    }
  }

  return {
    catalog: catalog.map((record) => restored.get(record.id) ?? record),
    selectedMcpIds: [...selected].sort((a, b) => a.localeCompare(b)),
  };
}

/** Connected means a live project/package capability or the active target of this project's binding. */
export async function connectedAgentMcpRefs(
  db: SqlTransaction,
  projectId: string,
): Promise<string[]> {
  const [catalog, bindings] = await Promise.all([
    availableAgentMcpCatalog(db, projectId),
    loadProjectMcpBindings(projectId, db),
  ]);

  return [...new Set(catalog.map((row) => row.capabilityRefId))]
    .filter((ref) => {
      const binding = bindings.find((row) => row.refId === ref);
      const record = eligibleAgentMcpRecord(ref, catalog, binding);

      return !!record && (record.source !== "platform" || !!binding);
    })
    .map((ref) => capabilityRefIdSchema.parse(ref))
    .sort();
}

type AgentAuthorityLink = Pick<
  typeof agentProjectLinks.$inferSelect,
  | "id"
  | "projectId"
  | "agentId"
  | "toolAuthorityOverride"
  | "nativeSubagentPolicy"
>;

/** Admission and Resume must evaluate the same live grants before session allocation. */
export async function resolveCurrentAgentMcps(
  db: Db,
  link: AgentAuthorityLink,
  declaredRequired: readonly string[],
  additionalRefs?: readonly string[],
): Promise<string[]> {
  const [scopes, additions, connected] = await Promise.all([
    readPackageMcpScopes(db, link.projectId),
    additionalRefs ?? loadTaskAgentAttachmentAdditionalMcpRefs(db, link.id),
    connectedAgentMcpRefs(db, link.projectId),
  ]);
  const connectedRefs = new Set(connected);

  return resolveAgentMcpAuthorityView({
    declaredRequired,
    sharedWithAgents: scopes
      .filter((scope) => scope.sharedWithAgents)
      .map((scope) => scope.refId),
    additionalRefs: additions,
    toolAuthorityOverride: link.toolAuthorityOverride,
    platformFacade: { enabled: false, scopes: [] },
    connectedRefs,
    mode: "enforce",
  }).effectiveExternalMcps;
}

/** Reapply withholding to retained targets, including profiles captured before P6. */
export function retainedAgentExternalMcps(
  profile: ProjectAgentProfileSnapshot,
): string[] {
  const grantedTargets = new Set(
    profile.mcpTargets.map((target) => target.refId),
  );
  const admitted = resolveAgentMcpAuthorityView({
    declaredRequired: profile.packageMcpRefs,
    sharedWithAgents: profile.sharedMcps.map((scope) => scope.refId),
    additionalRefs: profile.additionalMcpRefs,
    toolAuthorityOverride: profile.toolAuthorityOverride ?? null,
    platformFacade: { enabled: false, scopes: [] },
    connectedRefs: grantedTargets,
    mode: "inspect",
  });
  return admitted.effectiveExternalMcps.filter((ref) => grantedTargets.has(ref));
}

/** The original ACP session can retain even servers which were optional at launch. */
export function requiredAgentResumeMcps(profile: ProjectAgentProfileSnapshot): string[] {
  return [...new Set([...profile.packageMcpRefs, ...retainedAgentExternalMcps(profile)])];
}

/** Use the same binding, overlay and retained package resolution as prompt materialization. */
export async function retainedAgentMcpTargetsCurrent(
  db: Db,
  profile: ProjectAgentProfileSnapshot,
): Promise<boolean> {
  const refs = requiredAgentResumeMcps(profile);

  if (!refs.length) return true;
  const { projectId, mcpTargets: targets } = profile;
  const [bindings, overlays] = await Promise.all([
    loadProjectMcpBindings(projectId, db),
    loadProjectMcpOverlays(projectId, db),
  ]);
  const { selectedMcpIds } = await resolveRetainedAgentMcpCatalog({
    db, projectId, refs, targets, bindings, overlays,
  });

  return refs.every((ref) => selectedMcpIds.includes(ref));
}

type RetainedAgentGrants = Pick<ProjectAgentProfileSnapshot,
  "agentId" | "projectId" | "packageMcpRefs" | "selectedSkillPins" |
  "toolAuthorityOverride" | "nativeSubagentPolicy"
> & { effectiveExternalMcps: readonly string[]; linkId?: string };

/** Check the specific retained grants before materializing a new or resumed session. */
export async function assertCurrentAgentGrants(db: Db, grants: RetainedAgentGrants): Promise<void> {
  const [link] = await db.select().from(agentProjectLinks).where(and(
    eq(agentProjectLinks.projectId, grants.projectId),
    eq(agentProjectLinks.agentId, grants.agentId),
    eq(agentProjectLinks.enabled, true),
  ));

  if (!link || (grants.linkId && link.id !== grants.linkId))
    throw new MaisterError("PRECONDITION", "The admitted agent attachment is no longer enabled", {
      details: { reason: "resumed_link_revoked" },
    });
  await assertRetainedAgentGrants(db, link, grants);
}

export async function assertAgentResumeAuthority(
  db: Db,
  link: AgentAuthorityLink & Pick<typeof agentProjectLinks.$inferSelect, "selectedSkillPins">,
  profile: ProjectAgentProfileSnapshot,
): Promise<void> {
  await assertRetainedAgentGrants(db, link, {
    ...profile,
    effectiveExternalMcps: retainedAgentExternalMcps(profile),
  });
  if (!(await retainedAgentMcpTargetsCurrent(db, profile)))
    throw new MaisterError("PRECONDITION", "A retained agent MCP target changed or is unavailable", {
      details: { reason: "agent_mcp_target_unavailable" },
    });
}

/** A retained link can still list pins after the provider attachment, trust or files changed. */
export async function assertRetainedAgentSkillPins(
  db: SqlTransaction,
  profile: Pick<ProjectAgentProfileSnapshot, "projectId" | "agentId" | "packageInstallId" | "selectedSkillPins">,
): Promise<void> {
  if (!profile.selectedSkillPins?.length) return;
  await resolveAgentSelectedSkills(db, {
    projectId: profile.projectId,
    agentId: profile.agentId,
    providerPackageName: splitQualifiedAgentId(profile.agentId).packageName,
    providerPackageInstallId: profile.packageInstallId,
    declaredSkills: undefined,
    selectedSkillPins: profile.selectedSkillPins,
    mode: "enforce",
  });
}

/** A retained profile limits execution even when the live link gains additional grants. */
async function assertRetainedAgentGrants(
  db: Db,
  link: AgentAuthorityLink & Pick<typeof agentProjectLinks.$inferSelect, "selectedSkillPins">,
  profile: RetainedAgentGrants,
): Promise<void> {
  const frozen = profile.toolAuthorityOverride;
  const current = link.toolAuthorityOverride;
  const permitted = new Set(
    await resolveCurrentAgentMcps(db, link, profile.packageMcpRefs),
  );
  const currentServers = current?.allowedMcpServers;
  const revokedMcp = profile.effectiveExternalMcps.some((ref) => !permitted.has(ref)) ||
    (currentServers !== undefined && (!frozen?.allowedMcpServers ||
      frozen.allowedMcpServers.some((server) => !currentServers.includes(server))));
  const allowedPins = canonicalSelectedSkillPins(link.selectedSkillPins);
  const admittedPins = canonicalSelectedSkillPins(profile.selectedSkillPins ?? null);
  // Inheritance is an open set. Switching modes cannot prove that every retained
  // skill still belongs to the current package, release, bundle and tree.
  const revokedSkill = allowedPins === null
    ? Boolean(admittedPins?.length)
    : admittedPins === null || admittedPins.some(
        (pin) => !allowedPins.some((live) => JSON.stringify(live) === JSON.stringify(pin)),
      );
  const currentTools = current?.allowedTools;
  const revokedTool =
    currentTools !== undefined &&
    (!frozen?.allowedTools ||
      frozen.allowedTools.some((tool) => !currentTools.includes(tool)));

  if (
    link.projectId !== profile.projectId ||
    link.agentId !== profile.agentId ||
    revokedMcp ||
    revokedSkill ||
    revokedTool ||
    (current?.strictEnforcement && !frozen?.strictEnforcement) ||
    (link.nativeSubagentPolicy === "forbidden" &&
      profile.nativeSubagentPolicy !== "forbidden")
  ) {
    log.warn(
      {
        projectId: link.projectId,
        agentId: link.agentId,
        linkId: link.id,
        revokedMcp,
        revokedSkill,
        revokedTool,
      },
      "[FIX:P11] Agent grants changed since admission",
    );
    throw new MaisterError(
      "PRECONDITION",
      "The admitted agent grants are no longer authorized",
      {
        details: { reason: "resumed_link_revoked" },
      },
    );
  }
}

export type EffectiveRunnerOrigin =
  | "launch_override"
  | "link_override"
  | "agent_definition"
  | "project_default"
  | "platform_default";

export type EffectiveProjectAgentProfile = Readonly<{
  profileVersion: 2;
  projectId: string;
  agentId: string;
  linkId: string;
  packageName: string;
  packageInstallId: string;
  resolvedRevision: string | null;
  versionLabel: string;
  revisions: Readonly<{
    linkRevision: number;
    schedulesRevision: number;
  }>;
  enabled: boolean;
  taskParticipation: AgentTaskParticipation;
  maxConcurrentRuns: number | null;
  runner: Readonly<{
    resolvedRunnerId: string | null;
    adapter: string | null;
    model: string | null;
    origin: EffectiveRunnerOrigin | null;
    linkOverrideId: string | null;
    definitionRunnerId: string | null;
    recommendedRunnerId: string | null;
    unavailableReason: string | null;
  }>;
  prompt: Readonly<{
    effectivePrompt: string;
    sha256: string;
    origin: "package" | "project";
    override: string | null;
    diverged: boolean;
  }>;
  config: Readonly<{
    resolved: Record<string, unknown>;
    overrides: Record<string, unknown> | null;
    origins: Record<string, "instance_override" | "package_default">;
  }>;
  branchBase: Readonly<{
    effective: string;
    origin: "link_override" | "recommended" | "project_default";
    override: string | null;
  }>;
  workspace: Readonly<{
    effective: AgentWorkspace;
    origin: "launch_override" | "agent_definition";
    definitionWorkspace: AgentWorkspace;
    workspaceRef: string | null;
  }>;
  executionPolicy: Readonly<{
    effective: ExecutionPolicy;
    override: AgentExecutionPolicyRecommendation | null;
    recommended: AgentExecutionPolicyRecommendation | null;
    origin:
      | "instance_override"
      | "agent_recommended"
      | "project_default"
      | "platform_default";
  }>;
  knowledge: Readonly<{
    canReadBrain: boolean;
    canWriteBrain: boolean;
    memoryEnabled: boolean;
    memoryWritePolicy: "auto" | "review";
    crossProjectReach: boolean;
    contextRepos: ContextRepoDecl[] | null;
  }>;
  routeWhen: Readonly<{
    effective: string | null;
    source: AgentRouteWhenSource;
    definitionRouteWhen: string | null;
    override: string | null;
  }>;
  skills: Readonly<{
    mode:
      | "inherited_all"
      | "inherited_empty"
      | "inherited_declared"
      | "explicit_pinned";
    declaredSkills: readonly string[] | undefined;
    selectedSkillPins: AgentSelectedSkillPin[] | null;
    resolved: readonly ResolvedSelectedSkill[];
    drift: readonly SelectedSkillDriftEntry[];
  }>;
  mcps: Readonly<{
    declaredRequired: string[];
    sharedRefs: string[];
    additionalRefs: string[];
    withheldOptionalRefs: string[];
    effectiveRefs: string[];
  }>;
  toolAuthority: Readonly<{
    override: AgentToolAuthorityOverride | null;
    origin: "link_override" | "inherited";
  }>;
  nativeSubagentPolicy: Readonly<{
    policy: NativeSubagentPolicy;
    origin: "link_override" | "inherited";
  }>;
  attachmentDigest: string;
}>;

function mapRunnerTierToOrigin(tier: string): EffectiveRunnerOrigin {
  switch (tier) {
    case "launchOverride":
      return "launch_override";
    case "agentLinkOverride":
      return "link_override";
    case "agentDefault":
      return "agent_definition";
    case "projectDefault":
      return "project_default";
    default:
      return "platform_default";
  }
}

/**
 * ADR-255 (P6/T31): unified effective project-agent profile projection shared
 * by admin preview, reviewed external binding, task preview, preflight, and
 * launch acceptance. Explicitly distinguishes `linkRevision` from
 * `schedulesRevision` and carries the execution-relevant `attachmentDigest`.
 */
export async function resolveEffectiveProjectAgentProfile(
  db: Db,
  input: {
    projectId: string;
    agentId: string;
    launchOverrideRunnerId?: string | null;
    launchOverrideWorkspace?: AgentWorkspace | null;
    catalog?: readonly RunnerCatalogEntry[];
  },
): Promise<EffectiveProjectAgentProfile> {
  const { projectId, agentId } = input;
  const [projectRows, linkRows, runtimeRows] = await Promise.all([
    db.select().from(projects).where(eq(projects.id, projectId)),
    db
      .select()
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.projectId, projectId),
          eq(agentProjectLinks.agentId, agentId),
        ),
      ),
    db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton")),
  ]);
  const project = projectRows[0];

  if (!project || project.archivedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `Project ${projectId} is missing or archived`,
    );
  }
  const link = linkRows[0];

  if (!link) {
    throw new MaisterError(
      "PRECONDITION",
      `Agent ${agentId} is not attached to project ${projectId}`,
    );
  }

  const [effective, additionalMcpRefs, packageMcpScopes, connectedList] =
    await Promise.all([
      resolveEffectiveAgentDefinition({ projectId, agentId }, db),
      loadTaskAgentAttachmentAdditionalMcpRefs(db, link.id),
      readPackageMcpScopes(db, projectId),
      connectedAgentMcpRefs(db, projectId),
    ]);

  const effectiveWorkspace: AgentWorkspace =
    input.launchOverrideWorkspace ?? effective.parsed.workspace;
  const workspaceOrigin: "launch_override" | "agent_definition" =
    input.launchOverrideWorkspace != null
      ? "launch_override"
      : "agent_definition";

  const platformRuntime = runtimeRows[0];
  let resolvedRunnerId: string | null = null;
  let runnerAdapter: string | null = null;
  let runnerModel: string | null = null;
  let runnerOrigin: EffectiveRunnerOrigin | null = null;
  let unavailableReason: string | null = null;

  if (!platformRuntime?.defaultRunnerId) {
    unavailableReason = "platform default ACP runner is not configured";
  } else {
    const runners =
      input.catalog ??
      (project.sourceKind === "remote"
        ? await loadAddressedRunnerCatalog(db)
        : (await db.select().from(platformAcpRunners)).map(runnerCatalogEntry));

    try {
      const resolution = resolveAgentRunner({
        launchOverrideRunnerId: input.launchOverrideRunnerId,
        link: { runnerOverrideId: link.runnerOverrideId },
        agent: {
          runnerId: effective.parsed.runner,
          mode: effective.parsed.mode,
          workspace: effectiveWorkspace,
        },
        project: { defaultRunnerId: project.defaultRunnerId },
        platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
        runners,
      });

      resolvedRunnerId = resolution.runnerId;
      runnerAdapter = resolution.runnerSnapshot.adapter;
      runnerModel = resolution.runnerSnapshot.model;
      runnerOrigin = mapRunnerTierToOrigin(resolution.runnerResolutionTier);
    } catch (error) {
      if (isMaisterError(error)) {
        unavailableReason = error.message;
      } else {
        throw error;
      }
    }
  }

  const normalizedPackagePrompt = effective.parsed.prompt.replace(
    /\r\n?/g,
    "\n",
  );
  const effectivePrompt = link.promptOverride ?? effective.parsed.prompt;
  const promptOrigin: "package" | "project" =
    link.promptOverride === null ? "package" : "project";
  const promptDiverged =
    link.promptOverride !== null &&
    link.promptOverride !== normalizedPackagePrompt;

  const resolvedConfig = resolveAgentConfig(
    effective.parsed.config,
    link.config,
  );
  const configOrigins: Record<string, "instance_override" | "package_default"> =
    {};

  for (const param of effective.parsed.config ?? []) {
    configOrigins[param.key] =
      link.config != null &&
      Object.prototype.hasOwnProperty.call(link.config, param.key) &&
      link.config[param.key] !== undefined
        ? "instance_override"
        : "package_default";
  }

  let branchBaseEffective: string;
  let branchBaseOrigin: "link_override" | "recommended" | "project_default";

  if (link.branchBase) {
    branchBaseEffective = link.branchBase;
    branchBaseOrigin = "link_override";
  } else if (effective.parsed.recommended?.branch_base) {
    branchBaseEffective = effective.parsed.recommended.branch_base;
    branchBaseOrigin = "recommended";
  } else {
    branchBaseEffective = project.mainBranch;
    branchBaseOrigin = "project_default";
  }

  const executionPolicyEffective = resolveAgentLaunchExecutionPolicy({
    instanceOverride: link.executionPolicyOverride,
    recommended: effective.parsed.recommended?.executionPolicy,
    projectDefault: project.executionPolicyDefault,
  });
  const executionPolicyOrigin:
    | "instance_override"
    | "agent_recommended"
    | "project_default"
    | "platform_default" = link.executionPolicyOverride
    ? "instance_override"
    : effective.parsed.recommended?.executionPolicy
      ? "agent_recommended"
      : project.executionPolicyDefault
        ? "project_default"
        : "platform_default";

  const effectiveRoute = resolveEffectiveRouteWhen({
    definitionRouteWhen: effective.parsed.routeWhen,
    linkRouteWhenOverride: link.routeWhenOverride,
  });

  const selectedSkillPins = canonicalSelectedSkillPins(link.selectedSkillPins);
  const declaredSkills = effective.parsed.capabilityProfile?.skills;
  const skillsResolution = await resolveAgentSelectedSkills(db, {
    projectId,
    agentId,
    providerPackageName: effective.packageName,
    providerPackageInstallId: effective.packageInstallId,
    declaredSkills,
    selectedSkillPins,
    mode: "inspect",
  });
  const skillsMode = skillsResolution.mode;

  const toolAuthorityOverride = canonicalToolAuthorityOverride(
    link.toolAuthorityOverride,
  );
  const nativeSubagentPolicy: NativeSubagentPolicy =
    link.nativeSubagentPolicy ?? "inherited";

  const declaredRequired = [
    ...new Set(effective.parsed.capabilityProfile?.mcps ?? []),
  ].sort((left, right) => left.localeCompare(right));
  const sharedWithAgents = packageMcpScopes
    .filter((entry) => entry.sharedWithAgents)
    .map((entry) => entry.refId);
  const connectedSet = new Set(connectedList);
  const mcpAuthority = resolveAgentMcpAuthorityView({
    declaredRequired,
    sharedWithAgents,
    additionalRefs: additionalMcpRefs.filter((ref) => connectedSet.has(ref)),
    toolAuthorityOverride,
    platformFacade: {
      enabled: effective.parsed.platformMcp,
      scopes: [],
    },
    connectedRefs: connectedSet,
    mode: "inspect",
  });
  const sharedRefs = mcpAuthority.shared;
  const withheldOptionalRefs = mcpAuthority.withheldOptional;
  const effectiveRefs = mcpAuthority.effectiveExternalMcps;

  const attachmentDigest = taskAgentAttachmentDigest(link, {
    additionalMcpRefs,
  });

  log.debug(
    {
      projectId,
      agentId,
      linkId: link.id,
      packageInstallId: effective.packageInstallId,
      linkRevision: link.linkRevision,
      schedulesRevision: link.schedulesRevision,
      runnerOrigin,
      promptOrigin,
      branchBaseOrigin,
      executionPolicyOrigin,
      skillsMode,
      toolAuthorityOrigin: toolAuthorityOverride ? "link_override" : "inherited",
      nativeSubagentPolicy,
      attachmentDigest,
    },
    "effective-project-agent-profile-resolved",
  );

  return {
    profileVersion: 2,
    projectId,
    agentId,
    linkId: link.id,
    packageName: effective.packageName,
    packageInstallId: effective.packageInstallId,
    resolvedRevision: effective.resolvedRevision ?? null,
    versionLabel: effective.versionLabel,
    revisions: {
      linkRevision: link.linkRevision,
      schedulesRevision: link.schedulesRevision,
    },
    enabled: link.enabled,
    taskParticipation: link.taskParticipation ?? "off",
    maxConcurrentRuns: link.maxConcurrentRuns ?? null,
    runner: {
      resolvedRunnerId,
      adapter: runnerAdapter,
      model: runnerModel,
      origin: runnerOrigin,
      linkOverrideId: link.runnerOverrideId,
      definitionRunnerId: effective.parsed.runner ?? null,
      recommendedRunnerId: effective.parsed.recommended?.runner ?? null,
      unavailableReason,
    },
    prompt: {
      effectivePrompt,
      sha256: createHash("sha256").update(effectivePrompt).digest("hex"),
      origin: promptOrigin,
      override: link.promptOverride,
      diverged: promptDiverged,
    },
    config: {
      resolved: resolvedConfig,
      overrides: link.config,
      origins: configOrigins,
    },
    branchBase: {
      effective: branchBaseEffective,
      origin: branchBaseOrigin,
      override: link.branchBase,
    },
    workspace: {
      effective: effectiveWorkspace,
      origin: workspaceOrigin,
      definitionWorkspace: effective.parsed.workspace,
      workspaceRef: effective.parsed.workspaceRef ?? null,
    },
    executionPolicy: {
      effective: executionPolicyEffective,
      override: link.executionPolicyOverride,
      recommended: effective.parsed.recommended?.executionPolicy ?? null,
      origin: executionPolicyOrigin,
    },
    knowledge: {
      canReadBrain: link.canReadBrain,
      canWriteBrain: link.canWriteBrain,
      memoryEnabled: link.memoryEnabled,
      memoryWritePolicy: link.memoryWritePolicy ?? "auto",
      crossProjectReach: link.crossProjectReach,
      contextRepos: link.contextRepos,
    },
    routeWhen: {
      effective: effectiveRoute.routeWhen,
      source: effectiveRoute.source,
      definitionRouteWhen: effective.parsed.routeWhen,
      override: link.routeWhenOverride,
    },
    skills: {
      mode: skillsMode,
      declaredSkills,
      selectedSkillPins,
      resolved: skillsResolution.resolved,
      drift: skillsResolution.drift,
    },
    mcps: {
      declaredRequired,
      sharedRefs,
      additionalRefs: additionalMcpRefs,
      withheldOptionalRefs,
      effectiveRefs,
    },
    toolAuthority: {
      override: toolAuthorityOverride,
      origin: toolAuthorityOverride ? "link_override" : "inherited",
    },
    nativeSubagentPolicy: {
      policy: nativeSubagentPolicy,
      origin: nativeSubagentPolicy === "inherited" ? "inherited" : "link_override",
    },
    attachmentDigest,
  };
}

/** Capture the same attachment and link generation under which admission commits. */
export async function captureProjectAgentProfile(
  tx: SqlTransaction,
  input: {
    projectId: string;
    agentId: string;
    packageName: string;
    packageInstallId: string;
    definition: ParsedAgentDefinition;
  },
): Promise<ProjectAgentProfileSnapshot> {
  const { projectId, agentId, packageInstallId, definition } = input;
  const { rows } = await tx.execute(sql`
    SELECT l.id,
           l.link_revision AS "attachmentLinkRevision",
           l.selected_skill_pins AS "selectedSkillPins",
           l.tool_authority_override AS "toolAuthorityOverride",
           l.native_subagent_policy AS "nativeSubagentPolicy"
    FROM project_package_attachments a
      JOIN agent_project_links l ON l.project_id = a.project_id
    WHERE a.project_id = ${projectId} AND a.package_name = ${input.packageName}
      AND a.package_install_id = ${packageInstallId} AND l.agent_id = ${agentId} AND l.enabled
    FOR SHARE OF a, l
  `);
  const profile = rows.length
    ? await readProjectAgentProfile(tx, projectId, agentId)
    : null;

  if (!profile)
    throw new MaisterError(
      "CONFLICT",
      "Agent attachment changed during launch",
    );
  const lockedLink = rows[0] as {
    id: string;
    attachmentLinkRevision: number;
    selectedSkillPins: AgentSelectedSkillPin[] | null;
    toolAuthorityOverride: AgentToolAuthorityOverride | null;
    nativeSubagentPolicy: NativeSubagentPolicy;
  };
  const sharedMcps = (await readPackageMcpScopes(tx, projectId))
    .filter((row) => row.sharedWithAgents)
    .map(({ refId, installId, attachmentId }) => ({
      refId,
      installId,
      attachmentId,
    }));
  const profileRefs = applyProjectAgentProfile(definition, profile);
  const refs = [...profileRefs.mcpRefs, ...sharedMcps.map((row) => row.refId)];
  const mcpTargets = refs.length
    ? agentMcpTargets(
        refs,
        ...(await Promise.all([
          availableAgentMcpCatalog(tx, projectId),
          loadProjectMcpBindings(projectId, tx),
          loadProjectMcpOverlays(projectId, tx),
        ])),
      )
    : [];

  const canonicalPins = canonicalSelectedSkillPins(lockedLink.selectedSkillPins);
  const canonicalAuthority = canonicalToolAuthorityOverride(
    lockedLink.toolAuthorityOverride,
  );
  const nativeSubagentPolicy = lockedLink.nativeSubagentPolicy ?? "inherited";

  return {
    version: 1,
    skillNamespaceVersion: 1,
    projectId,
    agentId,
    packageInstallId,
    prompt: profileRefs.prompt,
    promptSha256: createHash("sha256").update(profileRefs.prompt).digest("hex"),
    mcpTargets,
    promptOrigin: profile.promptOverride === null ? "package" : "project",
    packageMcpRefs: definition.capabilityProfile?.mcps ?? [],
    additionalMcpRefs: profile.additionalMcpRefs,
    sharedMcps,
    linkRevision: profile.revision,
    attachmentLinkRevision: Number(lockedLink.attachmentLinkRevision),
    ...(canonicalPins !== null ? { selectedSkillPins: canonicalPins } : {}),
    ...(canonicalAuthority !== null
      ? { toolAuthorityOverride: canonicalAuthority }
      : {}),
    ...(nativeSubagentPolicy !== "inherited" ? { nativeSubagentPolicy } : {}),
  };
}

export function retainedProjectAgentProfile(
  value: unknown,
  owner: { projectId: string; agentId: string; packageInstallId: string },
): ProjectAgentProfileSnapshot | null {
  if (value == null) return null;
  const result = projectAgentProfileSnapshotSchema.safeParse(value);

  if (
    !result.success ||
    result.data.projectId !== owner.projectId ||
    result.data.agentId !== owner.agentId ||
    result.data.packageInstallId !== owner.packageInstallId
  )
    throw new MaisterError(
      "CONFLICT",
      "Project agent profile does not match the captured launch owner",
    );

  return result.data;
}
