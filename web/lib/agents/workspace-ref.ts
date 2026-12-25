import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { TaskQualificationLaunchSnapshot } from "@/lib/tasks/qualification-types";
import type { AgentTriggerSource } from "./trigger-source";

import { eq } from "drizzle-orm";

import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";

import { domainEvents, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { requireLocalProjectPath } from "@/lib/project-source";
import { resolveVisibleProjectBase } from "@/lib/scratch-runs/project-git-visibility";

// Resolve `workspace_ref` to a committish (v1, owner decision 8):
// - a literal value is a branch/ref name resolved against the local repo;
// - `trigger` derives from the trigger context — run.* domain events use the
//   triggering run's workspace branch, webhooks use the conventional payload
//   `branch` (fallback `ref`) field; every other source refuses.
// Unresolvable refs refuse (no auto-fetch in v1).
type WorkspaceRefDb = Pick<ExecutionDb, "select">;

export async function resolveWorkspaceRefCommittish(
  dbHandle: ExecutionDb | NodePgDatabase,
  args: {
    agentId: string;
    projectId: string;
    workspaceRef: string;
    taskQualificationSnapshot?: TaskQualificationLaunchSnapshot | null;
    repoPath: string | null;
    observeRevision?: (ref: string) => Promise<string>;
    resolveLocalBase?: (ref: string) => Promise<string>;
    trigger: {
      source: AgentTriggerSource;
      eventId?: number | bigint | null;
      payload?: Record<string, unknown> | null;
    };
  },
): Promise<string> {
  if (args.workspaceRef === "task_target") {
    if (args.taskQualificationSnapshot?.role !== "qualifier") {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref=task_target is supported only for task qualifier launches`,
        { details: { reason: "unsupported_workspace_ref" } },
      );
    }
    if (!args.taskQualificationSnapshot.sha)
      throw new MaisterError(
        "PRECONDITION",
        "Qualifier evidence SHA is missing",
      );

    return args.taskQualificationSnapshot.sha;
  }
  let ref: string;

  if (args.workspaceRef !== "trigger") {
    ref = args.workspaceRef;
  } else if (args.trigger.source === "webhook") {
    const payload = args.trigger.payload ?? {};
    const fromPayload =
      typeof payload.branch === "string" && payload.branch.length > 0
        ? payload.branch
        : typeof payload.ref === "string" && payload.ref.length > 0
          ? payload.ref
          : null;

    if (!fromPayload) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref=trigger needs a webhook payload \`branch\` (or \`ref\`) field`,
      );
    }
    ref = fromPayload;
  } else if (args.trigger.source === "domain_event") {
    const db: WorkspaceRefDb = dbHandle;

    if (args.trigger.eventId == null) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref=trigger needs the triggering domain event`,
      );
    }

    const eventId =
      typeof args.trigger.eventId === "bigint"
        ? Number(args.trigger.eventId)
        : args.trigger.eventId;
    const eventRows = await db
      .select({
        kind: domainEvents.kind,
        runId: domainEvents.runId,
        projectId: domainEvents.projectId,
      })
      .from(domainEvents)
      .where(eq(domainEvents.id, eventId));
    const event = eventRows[0];

    if (!event || !String(event.kind).startsWith("run.") || !event.runId) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref=trigger derives a ref only from run.* events (got ${event?.kind ?? "missing event"})`,
      );
    }
    if (event.projectId !== args.projectId) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref=trigger refuses cross-project domain event ${String(args.trigger.eventId)}`,
        { details: { reason: "workspace_ref_cross_project" } },
      );
    }

    const [triggerRun] = await db
      .select({
        projectId: runs.projectId,
        runKind: runs.runKind,
        agentWorkspace: runs.agentWorkspace,
      })
      .from(runs)
      .where(eq(runs.id, event.runId));

    if (
      !triggerRun ||
      triggerRun.projectId !== args.projectId ||
      (triggerRun.runKind === "agent" && triggerRun.agentWorkspace === "none")
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": triggering run ${event.runId} has no Git workspace branch to check out`,
      );
    }

    const wsRows = await db
      .select({
        branch: workspaces.branch,
        projectId: workspaces.projectId,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, event.runId));
    const ws = wsRows[0];
    const branch =
      ws && ws.projectId === args.projectId
        ? (ws.branch as string | undefined)
        : undefined;

    if (!branch) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": triggering run ${event.runId} has no workspace branch to check out`,
      );
    }
    ref = branch;
  } else {
    throw new MaisterError(
      "PRECONDITION",
      `agent "${args.agentId}": workspace_ref=trigger is not derivable from a "${args.trigger.source}" launch — configure a literal branch instead`,
    );
  }

  // PRECONDITION on an unresolvable ref — v1 never auto-fetches.
  if (args.observeRevision) {
    const trimmed = ref.trim();

    if (
      trimmed.length === 0 ||
      (trimmed.startsWith("refs/") && !trimmed.startsWith("refs/heads/"))
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref "${ref}" is not an approved branch ref`,
        { details: { reason: "source_ref_unapproved" } },
      );
    }
    const normalizedRef = trimmed.startsWith("refs/heads/")
      ? trimmed
      : `refs/heads/${trimmed}`;

    if (!isWorkspaceSourceRef(normalizedRef)) {
      throw new MaisterError(
        "PRECONDITION",
        `agent "${args.agentId}": workspace_ref "${ref}" is not a valid Git branch ref`,
        { details: { reason: "source_ref_unapproved" } },
      );
    }

    return args.observeRevision(normalizedRef);
  }

  const resolveLocalBase =
    args.resolveLocalBase ??
    ((targetRef: string) =>
      resolveVisibleProjectBase(
        {
          db: dbHandle as ExecutionDb,
          projectId: args.projectId,
          repoPath: requireLocalProjectPath(
            args.repoPath,
            "agents/resolve-workspace-ref",
          ),
          viewerUserId: null,
        },
        targetRef,
      ));

  return resolveLocalBase(ref);
}
