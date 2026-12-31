import "server-only";

import { reviewedVaultPrincipalPrefix } from "./reviewed-principal";

import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { KnowledgePrincipal } from "@/lib/brain/knowledge-types";
import type { ProjectAction } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";
import type { PrepareVaultAccess, VaultAccess, VaultRevision } from "./store";

import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import { prepareNativeVaultSources } from "@/lib/agents/native-memory-write";
import { projectRolesForActions } from "@/lib/authz";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import {
  agentMemoryInjections,
  agentMemoryVaults,
  agentProjectLinks,
  projects,
  projectMembers,
  runs,
  users,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { parseBoundRunId } from "@/lib/tokens/bound-run-id";

import { executionVaultWriteAdmission } from "./write-admission";
import { unavailableMemory } from "./store";
import { boundFlowVaultPersona } from "./node-attempt";
import { lockVaultCutover, requireVaultActive } from "./cutover";

type VaultProjectAction = Extract<
  ProjectAction,
  "readRepoFiles" | "editSettings"
>;

export async function loadProjectVaultAttachment(
  db: Db,
  projectId: string,
  agentId: string,
) {
  // Lock projects before agent_project_links to match lockBindingImpact and
  // lockPublicProjectAuthority; a joined FOR SHARE can lock agent_project_links
  // first and deadlock with concurrent binding reviews or updates.
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
    .for("share");

  if (!project) return undefined;
  const [attachment] = await db
    .select({
      linkId: agentProjectLinks.id,
      memoryEnabled: agentProjectLinks.memoryEnabled,
      enabled: agentProjectLinks.enabled,
      policy: agentProjectLinks.memoryWritePolicy,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.agentId, agentId),
      ),
    )
    .for("share");

  return attachment;
}

export async function canReadRetainedVaultSource(
  db: Db,
  userId: string,
  source: Extract<
    KnowledgeAccessRestriction,
    { kind: "agent_memory" | "agent_vault_revision_v1" }
  >,
): Promise<boolean> {
  try {
    await authorizeSourceRestrictions(db, { kind: "user", userId }, [source]);

    return true;
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "UNAUTHORIZED" ||
        error.details?.reason === "knowledge_reference_unavailable")
    )
      return false;
    throw error;
  }
}

/** A retrospective read must never create a vault or mint execution authority. */
export async function readExistingProjectVault(
  db: Db,
  input: Readonly<{
    userId: string;
    projectId: string;
    agentId: string;
    agentLinkId: string;
  }>,
): Promise<string | null> {
  if ((await lockVaultCutover(db)) === null) return null;
  const { userId, projectId, agentId, agentLinkId } = input;
  const link = await loadProjectVaultAttachment(db, projectId, agentId);

  if (!link?.enabled || !link.memoryEnabled || link.linkId !== agentLinkId)
    return null;
  if (
    !(await canReadRetainedVaultSource(db, userId, {
      kind: "agent_memory",
      projectId,
      agentId,
    }))
  )
    return null;
  const [vault] = await db
    .select({ id: agentMemoryVaults.id })
    .from(agentMemoryVaults)
    .where(
      and(
        eq(agentMemoryVaults.projectId, projectId),
        eq(agentMemoryVaults.agentId, agentId),
      ),
    )
    .for("share");

  return vault?.id ?? null;
}

export async function requireEnabledAttachment(
  db: Db,
  projectId: string,
  agentId: string,
): Promise<"auto" | "review"> {
  const attachment = await loadProjectVaultAttachment(db, projectId, agentId);

  if (!attachment) throw unavailableMemory();
  if (!attachment.enabled || !attachment.memoryEnabled)
    throw new MaisterError(
      "PRECONDITION",
      "Memory is disabled for this agent",
      {
        details: {
          reason: attachment.enabled
            ? "agent_memory_disabled"
            : "agent_memory_attachment_disabled",
        },
      },
    );

  return attachment.policy;
}

export async function ensureProjectVault(
  db: Db,
  projectId: string,
  agentId: string,
): Promise<string> {
  const existing = () =>
    db
      .select({ id: agentMemoryVaults.id })
      .from(agentMemoryVaults)
      .where(
        and(
          eq(agentMemoryVaults.projectId, projectId),
          eq(agentMemoryVaults.agentId, agentId),
        ),
      );
  const [vault] = await existing();

  if (vault) return vault.id;
  const [created] = await db
    .insert(agentMemoryVaults)
    .values({ projectId, agentId })
    .onConflictDoNothing()
    .returning({ id: agentMemoryVaults.id });

  if (created) return created.id;
  const [concurrent] = await existing();

  if (!concurrent)
    throw new MaisterError("CRASH", "Cannot resolve the project vault");

  return concurrent.id;
}

function withinProject(revision: VaultRevision, projectId: string): boolean {
  return revision.sourceProjectIds.every((sourceId) => sourceId === projectId);
}

function normalizedProjectRestrictions(
  revision: VaultRevision,
): KnowledgeAccessRestriction[] {
  return revision.sourceRestrictions.map((source) =>
    source.kind === "legacy_project_private"
      ? { kind: "project_context", projectId: source.projectId }
      : source,
  );
}

type HumanProjectVaultInput = Readonly<{
  userId: string;
  slug: string;
  agentId: string;
  action: VaultProjectAction;
}>;

async function authorizeHumanProjectVault(
  db: Db,
  input: HumanProjectVaultInput,
) {
  await requireVaultActive(db);
  const [user] = await db
    .select({ role: users.role })
    .from(users)
    .where(
      and(
        eq(users.id, input.userId),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    )
    .for("share");

  if (!user) throw new MaisterError("UNAUTHORIZED", "Current user required");
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.slug, input.slug), isNull(projects.archivedAt)))
    .for("share");

  if (!project) throw unavailableMemory();
  if (user.role !== "admin") {
    const [membership] = await db
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.projectId, project.id),
          eq(projectMembers.userId, input.userId),
          inArray(
            projectMembers.role,
            projectRolesForActions(["readRepoFiles", input.action]),
          ),
        ),
      )
      .for("share");

    if (!membership)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current project rights do not permit this vault operation",
      );
  }

  return project;
}

function humanProjectVaultAccess(
  userId: string,
  projectId: string,
  vaultId: string,
): VaultAccess {
  return {
    vaultId,
    principalKey: `user:${userId}`,
    actor: { kind: "human", userId: userId },
    sourceProjectIds: [projectId],
    sourceRestrictions: [],
    writeAdmission: "apply",
    async canRead(tx, revision) {
      if (!withinProject(revision, projectId)) return false;
      try {
        await authorizeSourceRestrictions(
          tx,
          { kind: "user", userId: userId },
          normalizedProjectRestrictions(revision),
        );

        return true;
      } catch (error) {
        if (isMaisterError(error) && error.code === "PRECONDITION")
          return false;
        throw error;
      }
    },
    capture: async () => {},
  };
}

/** Search an existing vault only. A conversation never provisions a new vault. */
export function prepareConversationVault(
  input: Parameters<typeof readExistingProjectVault>[1],
): PrepareVaultAccess {
  return async (db) => {
    const id = await readExistingProjectVault(db, input);

    if (!id) throw unavailableMemory();
    const human = humanProjectVaultAccess(input.userId, input.projectId, id);

    return {
      ...human,
      lock: "share",
      writeAdmission: "review_required",
      canRead: async (tx, revision) =>
        (await human.canRead(tx, revision)) &&
        (await canReadProjectExecutionRevision(
          tx,
          input.projectId,
          revision,
          null,
        )),
    };
  };
}

export function prepareHumanProjectVault(
  input: HumanProjectVaultInput,
): PrepareVaultAccess {
  return async (db) => {
    const project = await authorizeHumanProjectVault(db, input);

    await requireEnabledAttachment(db, project.id, input.agentId);
    const vaultId = await ensureProjectVault(db, project.id, input.agentId);

    return humanProjectVaultAccess(input.userId, project.id, vaultId);
  };
}

/** Resolve an existing note's base without creating a vault during a lookup. */
export function prepareExistingProjectVault(
  input: Omit<HumanProjectVaultInput, "action">,
): PrepareVaultAccess {
  return async (db) => {
    const project = await authorizeHumanProjectVault(db, {
      ...input,
      action: "readRepoFiles",
    });

    await requireEnabledAttachment(db, project.id, input.agentId);
    const [vault] = await db
      .select({ id: agentMemoryVaults.id })
      .from(agentMemoryVaults)
      .where(
        and(
          eq(agentMemoryVaults.projectId, project.id),
          eq(agentMemoryVaults.agentId, input.agentId),
        ),
      );

    if (!vault) throw unavailableMemory();

    return {
      ...humanProjectVaultAccess(input.userId, project.id, vault.id),
      lock: "share",
      writeAdmission: "review_required",
    };
  };
}

type ReviewedProjectVault = Omit<HumanProjectVaultInput, "action"> & {
  projectId: string;
  agentLinkId: string;
  sourceRestrictions: readonly KnowledgeAccessRestriction[];
};

async function requireReviewedVaultAccess(
  db: Db,
  input: ReviewedProjectVault,
): Promise<void> {
  const project = await authorizeHumanProjectVault(db, {
    ...input,
    action: "editSettings",
  });

  if (project.id !== input.projectId) throw unavailableMemory();
  const link = await loadProjectVaultAttachment(
    db,
    input.projectId,
    input.agentId,
  );

  if (
    !link?.enabled ||
    !link.memoryEnabled ||
    link.linkId !== input.agentLinkId
  )
    throw unavailableMemory();
  if (
    !input.sourceRestrictions.some(
      (source) =>
        source.kind === "project_context" && source.projectId === project.id,
    )
  )
    throw unavailableMemory();
  await authorizeSourceRestrictions(
    db,
    { kind: "user", userId: input.userId },
    [...input.sourceRestrictions],
  );
}

export { reviewedVaultPrincipalPrefix };

/** Bind review, history and Inbox discovery to the original, active project attachment. */
export function vaultReviewAttachmentPolicy(
  operationId: SQL,
  vaultId: SQL,
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM agent_memory_operations auth_op
    WHERE auth_op.id=${operationId} AND auth_op.vault_id=${vaultId}
      AND (NOT starts_with(auth_op.principal_key,${reviewedVaultPrincipalPrefix})
        OR EXISTS(
          SELECT 1 FROM agent_memory_vaults auth_vault JOIN agent_project_links auth_link
            ON auth_link.project_id=auth_vault.project_id AND auth_link.agent_id=auth_vault.agent_id
            JOIN agents auth_agent ON auth_agent.id=auth_link.agent_id
          WHERE auth_vault.id=auth_op.vault_id AND auth_link.enabled AND auth_link.memory_enabled
            AND auth_agent.enabled AND auth_agent.quarantined_at IS NULL
            AND auth_op.principal_key=(${reviewedVaultPrincipalPrefix}||auth_link.id)
        ))
  )`;
}

function reviewedVaultAccess(
  input: ReviewedProjectVault,
  vaultId: string,
): VaultAccess {
  return {
    ...humanProjectVaultAccess(input.userId, input.projectId, vaultId),
    principalKey: reviewedVaultPrincipalPrefix + input.agentLinkId,
    sourceRestrictions: input.sourceRestrictions,
    writeAdmission: "review_required",
  };
}

/** Preview never provisions storage and cannot issue a direct human write. */
export async function projectVaultReviewPreview(
  db: Db,
  input: ReviewedProjectVault,
): Promise<VaultAccess | null> {
  await requireReviewedVaultAccess(db, input);
  const [vault] = await db
    .select({ id: agentMemoryVaults.id })
    .from(agentMemoryVaults)
    .where(
      and(
        eq(agentMemoryVaults.projectId, input.projectId),
        eq(agentMemoryVaults.agentId, input.agentId),
      ),
    );

  return vault
    ? { ...reviewedVaultAccess(input, vault.id), lock: "share" }
    : null;
}

/** Only called from the confirmation transaction, independent of automatic agent write policy. */
export function prepareReviewedProjectVault(
  input: ReviewedProjectVault,
): PrepareVaultAccess {
  return async (db) => {
    await requireReviewedVaultAccess(db, input);

    return reviewedVaultAccess(
      input,
      await ensureProjectVault(db, input.projectId, input.agentId),
    );
  };
}

export async function authorizeRetainedProjectVault(
  db: Db,
  input: HumanProjectVaultInput,
  vaultId: string,
) {
  const project = await authorizeHumanProjectVault(db, input);
  const attachment = await loadProjectVaultAttachment(
    db,
    project.id,
    input.agentId,
  );

  if (!attachment) throw unavailableMemory();

  return {
    reviewer: humanProjectVaultAccess(input.userId, project.id, vaultId),
    enabled: attachment.enabled && attachment.memoryEnabled,
  };
}

export async function authorizeRetainedProjectVaultReview(
  db: Db,
  input: Omit<HumanProjectVaultInput, "action">,
  vaultId: string,
) {
  return authorizeRetainedProjectVault(
    db,
    { ...input, action: "editSettings" },
    vaultId,
  );
}

export function prepareProjectExecutionVault(
  actor: TokenActor,
  projectId: string,
  action:
    | "agent_memory:read"
    | "agent_memory:write"
    | "agent_memory:propose"
    | "index:compat:read",
): PrepareVaultAccess {
  return async (db) => {
    await requireVaultActive(db);
    if (
      (actor.tokenKind !== "agent" && actor.tokenKind !== "project") ||
      !actor.boundRunId ||
      actor.projectId !== projectId ||
      actor.companyId !== undefined
    )
      throw unavailableMemory();
    const token = await lockCurrentNativeKnowledgeToken(db, actor.tokenId);
    const runId = token.bound_run_id ?? parseBoundRunId(token.name);
    const scope =
      action === "index:compat:read" ? "agent_memory:write" : action;

    if (
      token.company_id !== null ||
      token.token_kind !== actor.tokenKind ||
      token.project_id !== projectId ||
      token.agent_id !== actor.agentId ||
      runId !== actor.boundRunId ||
      !tokenHasScope(token.scopes, scope)
    )
      throw unavailableMemory();
    const nodeAttemptId = token.knowledge_node_attempt_id ?? null;
    const agentId =
      token.token_kind === "agent"
        ? await currentStandalonePersona(db, runId, projectId, token.agent_id)
        : nodeAttemptId !== null && token.origin_kind === "orchestrator_run"
          ? await boundFlowVaultPersona(db, runId, nodeAttemptId, projectId)
          : null;

    if (
      agentId === null ||
      (token.token_kind === "agent" && nodeAttemptId !== null)
    )
      throw unavailableMemory();
    const currentPolicy = await requireEnabledAttachment(
      db,
      projectId,
      agentId,
    );
    const vaultId = await ensureProjectVault(db, projectId, agentId);
    const native = await prepareNativeVaultSources(db, {
      tokenId: token.id,
      runId,
      projectId,
      agentId,
      vaultId,
    });
    let writeAdmission: Awaited<
      ReturnType<typeof executionVaultWriteAdmission>
    > = "apply";

    if (action === "agent_memory:write") {
      const [frozen] = await db
        .select({ id: agentMemoryInjections.id })
        .from(agentMemoryInjections)
        .where(
          and(
            eq(agentMemoryInjections.runId, runId),
            eq(agentMemoryInjections.vaultId, vaultId),
            eq(agentMemoryInjections.requiresReviewAtLaunch, true),
            nodeAttemptId === null
              ? isNull(agentMemoryInjections.nodeAttemptId)
              : eq(agentMemoryInjections.nodeAttemptId, nodeAttemptId),
          ),
        )
        .limit(1);

      writeAdmission =
        currentPolicy === "review" || frozen
          ? "review_required"
          : await executionVaultWriteAdmission(db, runId);
    }

    if (action === "agent_memory:write") native.allowWrite();
    const sessionKey = nodeAttemptId ?? runId;

    return {
      vaultId,
      principalKey: `agent:${runId}:${sessionKey}`,
      actor: {
        kind: "agent_session",
        agentId,
        runId,
        sessionKey,
        nodeAttemptId,
      },
      sourceProjectIds: [projectId],
      sourceRestrictions: native.restrictions,
      writeAdmission,
      canRead: (tx, revision) =>
        canReadProjectExecutionRevision(
          tx,
          projectId,
          revision,
          native.capturesSources ? { kind: "token", tokenId: token.id } : null,
        ),
      capture: native.capture,
    };
  };
}

async function currentStandalonePersona(
  db: Db,
  runId: string,
  projectId: string,
  agentId: string | null,
): Promise<string | null> {
  if (agentId === null) return null;
  const [run] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.projectId, projectId),
        eq(runs.runKind, "agent"),
        eq(runs.agentId, agentId),
        isNull(runs.agentConversationId),
        inArray(runs.status, [
          "Pending",
          "Running",
          "NeedsInput",
          "NeedsInputIdle",
          "WaitingOnChildren",
          "Review",
        ]),
      ),
    )
    .for("no key update");

  return run ? agentId : null;
}

/** Project tool reads and prompt delivery use the same retained-source policy. */
export async function canReadProjectExecutionRevision(
  tx: Db,
  projectId: string,
  revision: VaultRevision,
  principal: KnowledgePrincipal | null,
): Promise<boolean> {
  if (!withinProject(revision, projectId)) return false;
  // Ordinary sessions may retain private local notes and legacy imports
  // under the exact attachment. Governed reads require a source consumer.
  const refs = normalizedProjectRestrictions(revision);

  if (
    refs.every(
      (ref) => ref.kind === "project_context" && ref.projectId === projectId,
    )
  )
    return true;
  if (principal === null) return false;

  try {
    await authorizeSourceRestrictions(tx, principal, refs);

    return true;
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["PRECONDITION", "UNAUTHORIZED"].includes(error.code)
    )
      return false;
    throw error;
  }
}
