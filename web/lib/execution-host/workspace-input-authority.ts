import "server-only";

import type { Db } from "./db";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { WORKSPACE_CONTEXT_INPUT } from "../../../runtime/workspace-context-input";
import { WORKSPACE_FLOW_PERSONAS_FILE } from "../../../runtime/workspace-flow-persona";
import { assertAddressedFlowPersonaAuthority, decodeAddressedFlowPersonas } from "@/lib/agents/addressed-flow-persona";

import { requireAppliedProjectBinding } from "./project-binding-authority";
import { requireAppliedCompanyBinding } from "./company-bindings";
import { selectedEndpointAllowsProject } from "./selected-endpoint";

import {
  agentProjectLinks,
  executionAssignments,
  executionHosts,
  flowRevisions,
  flows,
  projects,
  runs,
  taskLaunchIntents,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertDraftPreparation } from "./consensus-command-admission";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { assertTaskLaunchDispatchAuthority } from "@/lib/tasks/launch-dispatch-authority";

/** Use the current Run principal. Bytes in a retained capture grant no authority. */
export async function assertWorkspaceRunAuthority(
  db: Db,
  runId: string,
): Promise<void> {
  return assertWorkspacePrincipal(
    db,
    runId,
    eq(executionAssignments.state, "active"),
  );
}

export async function assertRecoveryPrincipal(
  db: Db,
  runId: string,
  assignmentId: string,
): Promise<void> {
  return assertWorkspacePrincipal(
    db,
    runId,
    eq(executionAssignments.id, assignmentId),
  );
}

async function assertWorkspacePrincipal(
  db: Db,
  runId: string,
  assignment: ReturnType<typeof eq>,
): Promise<void> {
  const preparation = alias(
    executionAssignments,
    "workspace_preparation_owner",
  );
  const [run] = await db
    .select({
      projectId: runs.projectId,
      companyId: runs.companyId,
      workspaceProjectId: workspaces.projectId,
      workspaceCompanyId: workspaces.companyId,
      hostId: executionHosts.id,
      hostKind: executionHosts.kind,
      hostKey: executionHosts.hostKey,
      userId: runs.createdByUserId,
      intentId: runs.taskLaunchIntentId,
      originalUserId: workspaceInputCaptures.originUserId,
      agentId: runs.agentId,
      runKind: runs.runKind,
      isDraft: sql<boolean>`${runs.triggerPayload}->>'kind'='consensus_draft'`,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      flowSetupRevisionId: workspaceInputCaptures.flowSetupRevisionId,
      context: sql<string | null>`(
        SELECT entry->>'base64' FROM jsonb_array_elements(${workspaceInputCaptures.files}) entry
        WHERE entry->>'path' = ${WORKSPACE_CONTEXT_INPUT}
      )`,
      personas: sql<string | null>`(
        SELECT entry->>'base64' FROM jsonb_array_elements(${workspaceInputCaptures.files}) entry
        WHERE entry->>'path' = ${WORKSPACE_FLOW_PERSONAS_FILE}
      )`,
    })
    .from(runs)
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
        assignment,
      ),
    )
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.runId, runs.id),
        eq(workspaces.ownershipKind, "host_owned"),
        eq(workspaces.executionHostId, executionAssignments.executionHostId),
      ),
    )
    .innerJoin(
      preparation,
      and(
        eq(preparation.id, workspaces.preparationAssignmentId),
        eq(preparation.runId, runs.id),
        eq(preparation.executionHostId, executionAssignments.executionHostId),
        or(
          eq(preparation.id, executionAssignments.id),
          eq(
            preparation.executionWorkspaceId,
            executionAssignments.executionWorkspaceId,
          ),
        ),
      ),
    )
    .innerJoin(
      workspaceInputCaptures,
      eq(workspaceInputCaptures.workspaceId, workspaces.id),
    )
    .where(and(eq(runs.id, runId), isNull(workspaces.removedAt)));

  if (!run || (!run.projectId && !run.companyId))
    throw new MaisterError(
      "PRECONDITION",
      "Workspace input dispatch requires an active project or company launch",
      {
        details: { reason: "workspace_preparation_changed" },
      },
    );
  if (run.userId !== run.originalUserId)
    throw new MaisterError(
      "UNAUTHORIZED",
      "The addressed Run's launch principal is no longer active",
      {
        details: { reason: "launch_authority_revoked" },
      },
    );
  if (run.companyId !== null && run.projectId === null) {
    if (
      run.workspaceCompanyId !== run.companyId ||
      run.workspaceProjectId !== null
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Company workspace input capture does not match the owning company",
        { details: { reason: "company_binding_required" } },
      );
    }
    if (run.context !== null) {
      throw new MaisterError(
        "PRECONDITION",
        "Company workspaces cannot mount project context repositories",
        { details: { reason: "workspace_preparation_changed" } },
      );
    }
    if (run.hostKind === "outbound") {
      await requireAppliedCompanyBinding(db, run.hostId, run.companyId);
    }
    return;
  }
  if (!run.projectId || run.workspaceProjectId !== run.projectId)
    throw new MaisterError(
      "PRECONDITION",
      "Workspace input dispatch requires an active project launch",
      {
        details: { reason: "workspace_preparation_changed" },
      },
    );
  if (run.isDraft && run.runKind === "agent")
    await assertDraftPreparation(db, runId);
  if (run.hostKind === "outbound")
    await requireAppliedProjectBinding(db, run.hostId, run.projectId);
  if (run.flowSetupRevisionId) {
    const [trusted] = await db
      .select({ id: flowRevisions.id })
      .from(flowRevisions)
      .innerJoin(flows, and(
        eq(flows.id, run.flowId ?? ""),
        eq(flows.projectId, run.projectId),
        eq(flows.flowRefId, flowRevisions.flowRefId),
      ))
      .where(and(
        eq(flowRevisions.id, run.flowSetupRevisionId),
        eq(flowRevisions.execTrust, "trusted"),
        eq(flowRevisions.packageStatus, "Installed"),
        inArray(flows.trustStatus, ["trusted", "trusted_by_policy"]),
      ))
      .for("share");
    if (!trusted || trusted.id !== run.flowRevisionId)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Selected supervisor setup requires current executable trust for the pinned Flow revision",
        { details: { reason: "launch_authority_revoked" } },
      );
  }
  if (run.personas !== null)
    await assertAddressedFlowPersonaAuthority(db, run.projectId, decodeAddressedFlowPersonas(run.personas));
  if (run.context !== null)
    await assertContextAuthority(db, {
      encoded: run.context,
      outboundHostId: run.hostKind === "outbound" ? run.hostId : null,
      directHostKey: run.hostKind === "local_direct" ? run.hostKey : null,
      launch: {
        kind: run.runKind,
        projectId: run.projectId,
        userId: run.userId,
        agentId: run.agentId,
      },
    });
  if (run.intentId) {
    const [intent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.id, run.intentId),
          eq(taskLaunchIntents.projectId, run.projectId),
        ),
      )
      .for("share");
    if (!intent)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Workspace input launch authority is unavailable",
        {
          details: { reason: "launch_authority_revoked" },
        },
      );
    await assertTaskLaunchDispatchAuthority(db, intent);

    return;
  }
  if (run.userId) {
    await assertTaskLaunchUserAuthority(db, run.projectId, run.userId, [
      "launchRun",
    ]);

    return;
  }
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, run.projectId), isNull(projects.archivedAt)))
    .for("share");
  if (!project)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Workspace input launch project is archived or missing",
      {
        details: { reason: "launch_authority_revoked" },
      },
    );
}

async function assertContextAuthority(
  db: Db,
  input: Readonly<{
    encoded: string;
    outboundHostId?: string | null;
    directHostKey?: string | null;
    launch: Readonly<{
      kind: string;
      projectId: string;
      userId: string | null;
      agentId: string | null;
    }>;
  }>,
): Promise<void> {
  const context = z
    .array(
      z.object({
        repositoryId: z.string().min(1),
        slug: z.string().min(1),
        declaredRef: z.string().nullable(),
      }),
    )
    .max(64)
    .parse(JSON.parse(Buffer.from(input.encoded, "base64").toString("utf8")));
  const { launch } = input;
  const repositoryIds = [
    ...new Set(context.map(({ repositoryId }) => repositoryId)),
  ].sort();
  if (input.outboundHostId)
    for (const repositoryId of repositoryIds)
      await requireAppliedProjectBinding(db, input.outboundHostId, repositoryId);
  if (input.directHostKey)
    for (const repositoryId of repositoryIds)
      if (!selectedEndpointAllowsProject(repositoryId, input.directHostKey))
        throw new MaisterError(
          "UNAUTHORIZED",
          "Retained workspace context repository is not eligible on the direct supervisor",
          { details: { reason: "workspace_context_authority_required" } },
        );
  const denied = (): MaisterError =>
    new MaisterError(
      "UNAUTHORIZED",
      "Retained workspace context requires a current repository grant",
      {
        details: { reason: "workspace_context_authority_required" },
      },
    );
  if (launch.kind === "agent" && launch.agentId) {
    const [link] = await db
      .select({ contextRepos: agentProjectLinks.contextRepos })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.agentId, launch.agentId),
          eq(agentProjectLinks.projectId, launch.projectId),
          eq(agentProjectLinks.enabled, true),
        ),
      )
      .for("share");
    if (
      !link?.contextRepos ||
      context.some(
        (mount) =>
          !link.contextRepos?.some(
            (allowed) =>
              allowed.project === mount.slug &&
              (allowed.ref ?? null) === mount.declaredRef,
          ),
      )
    )
      throw denied();

    for (const mount of context) {
      const [sibling] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.id, mount.repositoryId),
            eq(projects.slug, mount.slug),
            isNull(projects.archivedAt),
          ),
        )
        .for("share");
      if (!sibling) throw denied();
    }

    return;
  }
  if (!launch.userId) throw denied();
  for (const projectId of repositoryIds)
    await assertTaskLaunchUserAuthority(db, projectId, launch.userId, [
      "readRepoFiles",
    ]);
}

/** Legacy sessions use their existing admission authority. */
export async function assertAddressedWorkspaceSessionAuthority(
  db: Db,
  runId: string,
): Promise<void> {
  const [workspace] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, runId),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
      ),
    )
    .limit(1);
  if (workspace) await assertWorkspaceRunAuthority(db, runId);
}
