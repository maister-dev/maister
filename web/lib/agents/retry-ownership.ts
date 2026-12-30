import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  AgentRetryClaim,
  AgentRetryRecipe,
  ProjectAgentRetryRecipe,
  AgentRetryAllocation,
} from "@/lib/agents/retry-types";
import type { ProjectAgentRetryIntent } from "./retry-scope";

import { and, eq, sql } from "drizzle-orm";

import { interactiveProjectPlacementPolicy } from "@/lib/execution-host/project-placement";
import { parseAgentRetryRecipe } from "./retry-snapshot";
import { assertProjectAgentRetryIntent } from "./retry-scope";
import { assertProjectSpecialistReplacement } from "./project-specialist-retry";

import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";
import { assertScheduledRequestMatches } from "@/lib/agents/scheduled-request-store";
import { parseScheduledRequestSnapshot } from "@/lib/agents/scheduled-request";
import {
  agentRetryIntents,
  runs,
  tasks,
  agents,
  agentProjectLinks,
  packageInstalls,
  projectPackageAttachments,
  platformAcpRunners,
  projects,
} from "@/lib/db/schema";
import { assertRetryAuthority, retryStrategySafetyReason, deliveryRetryEvidence, qualificationTaskRetryReason, assertQualificationRetryAuthority, retryRefusal, retryGrantsCurrent } from "@/lib/agents/retry-guards";
import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { retryDigest } from "@/lib/agents/retry-digest";
import { resolveAgentConfig } from "@/lib/agents/config";
import { resolveAgentLaunchExecutionPolicy } from "@/lib/agents/execution-policy";
import { runnerCatalogEntry } from "@/lib/agents/runner-catalog";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { retryRecipeStrategy } from "@/lib/agents/retry-types";

/** Final source→task→intent lock order, reused before allocation and the atomic successor insertion. */
export async function assertExternalRetryAuthority(
  db: Db,
  intentId: string,
): Promise<void> {
  const {
    rows: [owner],
  } = await db.execute<{
    token_id: string;
    project_id: string;
    actor_user_id: string;
    binding: string | null;
    task_id: string | null;
  }>(sql`
    SELECT substring(o.integration_scope_key from 7) AS token_id,o.project_id,o.actor_user_id,t.project_id AS binding,r.task_id
    FROM external_operations o JOIN agent_retry_intents i ON i.id=o.native_receipt_id
    JOIN runs r ON r.id=i.source_run_id
    LEFT JOIN project_tokens t ON t.id=substring(o.integration_scope_key from 7)
    WHERE o.native_receipt_id=${intentId} AND o.native_receipt_kind='agent_retry' AND o.operation_kind='externalAgentRetry'`);

  if (!owner) return;
  await lockPublicProjectAuthority(
    db,
    {
      kind: owner.binding ? "U" : "P",
      tokenId: owner.token_id,
      ownerUserId: owner.actor_user_id,
    },
    owner.project_id,
    [
      "agents:read",
      "agents:launch",
      "runs:recover",
      "runs:read",
      ...(owner.task_id ? ["runs:launch"] : []),
    ],
    ["launchRun", "recoverRun"],
  );
}

export async function assertAgentRetryClaim(
  db: Db,
  claim: AgentRetryClaim,
): Promise<ProjectAgentRetryIntent> {
  const [candidate] = await db
    .select()
    .from(agentRetryIntents)
    .where(eq(agentRetryIntents.id, claim.intentId));

  if (candidate) assertProjectAgentRetryIntent(candidate);

  if (!candidate) throw retryRefusal("retry_intent_unavailable");
  await assertExternalRetryAuthority(db, claim.intentId);
  const [source] = await db
    .select()
    .from(runs)
    .where(sharedRunById(candidate.sourceRunId))
    .for("no key update");

  if (!source) throw retryRefusal("retry_source_unavailable");
  if (!candidate.actorUserId) throw retryRefusal("retry_authority_revoked");
  await assertRetryAuthority(db, candidate.projectId, candidate.actorUserId);
  if (retryRecipeStrategy(candidate.recipe) === "fresh_qualification")
    await assertQualificationRetryAuthority(
      db,
      candidate.projectId,
      candidate.actorUserId,
    );
  const [task] = candidate.recipe.taskId
    ? await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, candidate.recipe.taskId))
        .for("update")
    : [];
  const [intent] = await db
    .select()
    .from(agentRetryIntents)
    .where(eq(agentRetryIntents.id, claim.intentId))
    .for("update");

  if (intent) assertProjectAgentRetryIntent(intent);

  if (
    intent.state !== "accepted" ||
    intent.leaseOwner !== claim.owner ||
    intent.leaseFence !== claim.fence ||
    !intent.leaseExpiresAt ||
    intent.leaseExpiresAt.getTime() <= Date.now()
  )
    throw retryRefusal("retry_owner_stale");
  if (!intent.actorUserId) throw retryRefusal("retry_authority_revoked");
  await assertRetryAuthority(db, intent.projectId, intent.actorUserId);
  const strategy = retryRecipeStrategy(intent.recipe);

  if (intent.recipe.version === 2 && intent.recipe.replacement)
    await assertProjectSpecialistReplacement(
      db,
      source,
      intent.actorUserId,
      intent.recipe,
    );
  else {
    const reason = await retryStrategySafetyReason(db, source, strategy);

    if (reason) throw retryRefusal(reason);
    if (strategy !== "fresh_qualification") {
      const evidence = await deliveryRetryEvidence(db, source);
      const accepted =
        intent.recipe.version === 2
          ? intent.recipe.deliveryPreparation
          : undefined;
      if (
        evidence.reason ||
        retryDigest(evidence.preparation ?? null) !==
          retryDigest(accepted ?? null)
      )
        throw retryRefusal("retry_context_changed");
    }
  }
  if (
    intent.recipe.taskId &&
    (!task ||
      task.qualificationInputRevision !== intent.recipe.taskRevision ||
      task.status !== "Backlog" ||
      (strategy === "pre_work_retry" && task.triageStatus === "triaged"))
  )
    throw retryRefusal("retry_task_changed");
  if (strategy === "fresh_qualification") {
    const definition = intent.recipe.definition.parsed;

    if (
      definition.kind !== "operational" ||
      definition.mode !== "session" ||
      definition.workspace !== "repo_read" ||
      definition.workspaceRef !== "task_target" ||
      definition.taskQualification?.role !== "qualifier" ||
      !task ||
      task.qualificationMode !== "required" ||
      intent.recipe.version !== 2 ||
      !intent.recipe.qualificationSha
    )
      throw retryRefusal("retry_task_changed");
    await assertQualificationRetryAuthority(
      db,
      intent.projectId,
      intent.actorUserId,
    );
    const qualificationReason = await qualificationTaskRetryReason(db, {
      projectId: intent.projectId,
      taskId: task.id,
      qualificationSha: intent.recipe.qualificationSha,
      excludeIntentId: intent.id,
    });

    if (qualificationReason) throw retryRefusal(qualificationReason);
  }
  assertScheduledRequestMatches(
    parseScheduledRequestSnapshot(source.scheduledRequestSnapshot),
    parseScheduledRequestSnapshot(intent.recipe.scheduledRequestSnapshot),
  );
  await assertRetryRecipeCurrent(db, intent.recipe);

  return intent;
}

/** Fence the provider of every selected bundle through allocation, including separately attached packages. */
async function lockRetrySkillProviders(db: Db, recipe: ProjectAgentRetryRecipe): Promise<void> {
  const pins = recipe.version === 2 ? recipe.projectAgentProfile?.selectedSkillPins : undefined;

  if (!pins?.length) return;
  const { rows } = await db.execute(sql`
    SELECT a.id FROM jsonb_to_recordset(${JSON.stringify(pins)}::jsonb)
      AS pin("attachmentId" text, "packageName" text, "packageInstallId" text, "resolvedRevision" text, "bundleId" text)
    JOIN project_package_attachments a ON a.id = pin."attachmentId" AND a.project_id = ${recipe.projectId}
      AND a.package_name = pin."packageName" AND a.package_install_id = pin."packageInstallId"
    JOIN package_installs i ON i.id = a.package_install_id AND i.resolved_revision = pin."resolvedRevision"
    JOIN capability_imports b ON b.package_install_id = i.id AND b.capability_ref_id = pin."bundleId"
    JOIN project_ready_capability_imports(${recipe.projectId}) ready ON ready.id = b.id AND ready.catalog_enabled
    WHERE i.package_status = 'Installed' AND i.trust_status IN ('trusted','trusted_by_policy')
    ORDER BY a.id, b.id FOR SHARE OF a, i, b
  `);

  if (rows.length !== pins.length) throw retryRefusal("retry_context_changed");
}

/** Only database state is read under lifecycle locks; package bytes were validated before this transaction. */
export async function assertRetryRecipeCurrent(
  db: Db,
  recipe: ProjectAgentRetryRecipe,
): Promise<void> {
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, recipe.projectId));
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, recipe.agentId));
  const [link] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, recipe.projectId),
        eq(agentProjectLinks.agentId, recipe.agentId),
      ),
    ).for("share");
  const [attachment] = await db
    .select({ install: packageInstalls })
    .from(projectPackageAttachments)
    .innerJoin(
      packageInstalls,
      eq(packageInstalls.id, projectPackageAttachments.packageInstallId),
    )
    .where(
      and(
        eq(projectPackageAttachments.projectId, recipe.projectId),
        eq(
          projectPackageAttachments.packageName,
          recipe.definition.packageName,
        ),
      ),
    );
  const [runner] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, recipe.runner.id));

  if (
    !project ||
    project.archivedAt ||
    !agent?.enabled ||
    agent.quarantinedAt ||
    !link?.enabled ||
    !attachment ||
    attachment.install.id !== recipe.definition.packageInstallId ||
    attachment.install.packageStatus !== "Installed" ||
    !["trusted", "trusted_by_policy"].includes(
      attachment.install.trustStatus,
    ) ||
    attachment.install.resolvedRevision !==
      recipe.definition.resolvedRevision ||
    !runner?.enabled ||
    (runner.readinessStatus !== "Ready" &&
      !(
        (recipe.definition.parsed.kind === "code_delivery" ||
          recipe.definition.parsed.kind === "operational") &&
        (await interactiveProjectPlacementPolicy(db, {
          ...project,
          executionHostAutoPlacement: project.executionHostAutoPlacement,
        }))
      ))
  )
    throw retryRefusal("retry_context_changed");
  if (!(await retryGrantsCurrent(db, link, recipe.version === 2 ? recipe.projectAgentProfile : null)))
    throw retryRefusal("retry_context_changed");
  await lockRetrySkillProviders(db, recipe);
  if (
    retryRecipeStrategy(recipe) === "fresh_qualification" &&
    (project.taskQualificationOverride ?? project.taskQualificationBaseline) !==
      "required"
  )
    throw retryRefusal("qualification_policy_required");
  const policy = resolveAgentLaunchExecutionPolicy({
    instanceOverride: link.executionPolicyOverride,
    recommended: recipe.definition.parsed.recommended?.executionPolicy,
    projectDefault: project.executionPolicyDefault,
  });
  const config = resolveAgentConfig(
    recipe.definition.parsed.config,
    link.config,
  );

  if (
    retryDigest(snapshotRunner(runnerCatalogEntry(runner))) !==
      retryDigest(recipe.runner) ||
    retryDigest(config) !== retryDigest(recipe.configuration) ||
    retryDigest(policy) !== retryDigest(recipe.policy) ||
    retryDigest({
      mainBranch: project.mainBranch,
      branchPrefix: project.branchPrefix,
      branchBase: link.branchBase ?? null,
    }) !== retryDigest(recipe.project)
  )
    throw retryRefusal("retry_context_changed");
}

export async function armAgentRetryAllocation(
  db: Db,
  claim: AgentRetryClaim,
  resource: AgentRetryAllocation["resources"][number],
): Promise<void> {
  await db.transaction(async (tx) => {
    const intent = await assertAgentRetryClaim(tx, claim);

    if (intent.allocation) {
      if (retryDigest(intent.allocation.resources) !== retryDigest([resource]))
        throw retryRefusal("retry_resource_conflict");

      return;
    }
    await tx
      .update(agentRetryIntents)
      .set({
        allocation: {
          version: 1,
          generation: claim.fence,
          resources: [resource],
          disposition: "armed",
          revision: 1,
          attempts: 0,
          dueAt: new Date().toISOString(),
          errorCode: null,
        },
        updatedAt: new Date(),
      })
      .where(eq(agentRetryIntents.id, intent.id));
  });
}

export async function recordAgentRetrySuccessor(
  db: Db,
  claim: AgentRetryClaim,
  runId: string,
): Promise<void> {
  const [intent] = await db
    .select()
    .from(agentRetryIntents)
    .where(eq(agentRetryIntents.id, claim.intentId));

  if (intent) assertProjectAgentRetryIntent(intent);

  if (!intent || intent.successorRunId !== runId)
    throw retryRefusal("retry_successor_mismatch");
  const [successor] = await db
    .select({ snapshot: runs.scheduledRequestSnapshot })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!successor) throw retryRefusal("retry_successor_mismatch");
  assertScheduledRequestMatches(
    parseScheduledRequestSnapshot(intent.recipe.scheduledRequestSnapshot),
    parseScheduledRequestSnapshot(successor.snapshot),
  );
  const updated = await db
    .update(agentRetryIntents)
    .set({
      state: "launched",
      createdRunId: runId,
      leaseOwner: null,
      leaseExpiresAt: null,
      allocation: intent.allocation
        ? {
            ...intent.allocation,
            disposition: "released",
            revision: intent.allocation.revision + 1,
          }
        : null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentRetryIntents.id, claim.intentId),
        eq(agentRetryIntents.leaseOwner, claim.owner),
        eq(agentRetryIntents.leaseFence, claim.fence),
      ),
    )
    .returning({ id: agentRetryIntents.id });

  if (updated.length !== 1) throw retryRefusal("retry_owner_stale");
}

export async function frozenRetryRecipe(
  db: Db,
  runId: string,
): Promise<AgentRetryRecipe | null> {
  const [intent] = await db
    .select({ recipe: agentRetryIntents.recipe })
    .from(agentRetryIntents)
    .where(
      and(
        eq(agentRetryIntents.createdRunId, runId),
        eq(agentRetryIntents.state, "launched"),
      ),
    );

  return intent ? parseAgentRetryRecipe(intent.recipe) : null;
}
