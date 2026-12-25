import "server-only";

import type { Db } from "./db";
import type { ExecutionHostTransport } from "./contracts";

import { randomUUID } from "node:crypto";

import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { WORKSPACE_FLOW_SETUP_ID, workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { transportForExecutionHost } from "./default-transport";
import { hasAddressedStop } from "./command-authority";
import { createExecutionHosts } from "./client";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";
import { queueWorkspaceInputs } from "./workspace-inputs";
import { nextWorkspaceRequirementProbeSql, workspaceSetupPendingSql } from "@/lib/execution-host/workspace-prep-predicates";
import { reserveWorkspaceWorkload } from "./workspace-workloads";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  runs,
  workspaceInputCaptures,
  workspaceInputPublicationLeases,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

const recoveryOwner = {
  id: executionHosts.id,
  hostKey: executionHosts.hostKey,
  transport: executionHosts.transport,
};

type SweepPosition = Readonly<{ createdAt: string; workspaceId: string }>;
const capturePositions = new WeakMap<Db, SweepPosition>();
const preflightPositions = new WeakMap<Db, SweepPosition>();
const publicationDeadline = sql<Date>`clock_timestamp() + interval '2 minutes'`;
const publicationExpired = sql`${workspaceInputPublicationLeases.expiresAt} <= clock_timestamp()`;

async function publishWorkspaceInputCapture(
  db: Db,
  hosts: ReturnType<typeof createExecutionHosts>,
  entry: Readonly<{ workspaceId: string; runId: string; assignmentId: string }>,
): Promise<void> {
  const token = randomUUID();
  const [claim] = await db.transaction(async (tx) => {
    const [owner] = await tx.select({ id: executionAssignments.id }).from(executionAssignments)
      .where(and(eq(executionAssignments.id, entry.assignmentId), eq(executionAssignments.state, "active"),
        eq(executionAssignments.runId, entry.runId), isNull(executionAssignments.addressedStopRequestedAt)))
      .for("share");
    if (!owner || await hasAddressedStop(tx, entry.runId, entry.assignmentId)) return [];
    return tx.insert(workspaceInputPublicationLeases)
      .values({ workspaceId: entry.workspaceId, token, expiresAt: publicationDeadline })
      .onConflictDoUpdate({
        target: workspaceInputPublicationLeases.workspaceId,
        set: { token, expiresAt: publicationDeadline },
        setWhere: publicationExpired,
      })
      .returning({ token: workspaceInputPublicationLeases.token });
  });
  if (!claim) return;

  const ownsPublication = and(
    eq(workspaceInputPublicationLeases.workspaceId, entry.workspaceId),
    eq(workspaceInputPublicationLeases.token, token),
  );
  try {
    const [capture] = await db.select({ files: workspaceInputCaptures.files, contentDigest: workspaceInputCaptures.contentDigest })
      .from(workspaceInputCaptures)
      .where(and(
        eq(workspaceInputCaptures.workspaceId, entry.workspaceId),
        sql`NOT EXISTS (SELECT 1 FROM ${executionCommands}
          WHERE ${executionCommands.executionAssignmentId} = ${entry.assignmentId}
            AND ${executionCommands.kind} = 'workspace.materialize')`,
      ));
    if (!capture) return;
    if (workspaceEvidenceDigest(capture.files) !== capture.contentDigest)
      throw new MaisterError("PRECONDITION", "Retained workspace input capture failed its digest check", {
        details: { reason: "workspace_input_changed" },
      });
    const client = await hosts.forAssignment({ id: entry.assignmentId });
    await queueWorkspaceInputs(db, {
      client,
      files: capture.files.map(({ path, base64, executable }) => ({
        path,
        bytes: Buffer.from(base64, "base64"),
        ...(executable ? { executable: true } : {}),
      })),
      assertAuthority: async (tx) => {
        await assertWorkspaceRunAuthority(tx, entry.runId);
        if (await hasAddressedStop(tx, entry.runId, entry.assignmentId))
          throw new MaisterError("CONFLICT", "Stop fenced workspace input publication", {
            details: { reason: "addressed_stop_pending", runId: entry.runId },
          });
        const [renewed] = await tx.update(workspaceInputPublicationLeases)
          .set({ expiresAt: publicationDeadline })
          .where(and(ownsPublication, sql`${workspaceInputPublicationLeases.expiresAt} > clock_timestamp()`))
          .returning({ token: workspaceInputPublicationLeases.token });
        if (!renewed)
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Another worker can resume workspace input publication", {
            details: { reason: "workspace_input_publication_yielded" },
          });
      },
    });
  } finally {
    await db.delete(workspaceInputPublicationLeases)
      .where(ownsPublication);
  }
}

function workspaceRecoveryOrder(after: SweepPosition | undefined) {
  const order = [asc(workspaces.createdAt), asc(workspaces.id)];
  if (!after) return order;

  // Sort rows after the last inspected position first, then wrap to the start.
  return [sql`(${workspaces.createdAt}, ${workspaces.id}) <=
    (${after.createdAt}::timestamptz, ${after.workspaceId}::text)`, ...order];
}

export async function recoverWorkspaceInputCaptures(
  db: Db,
  transport: ExecutionHostTransport,
  reportError: (runId: string, error: unknown) => void,
  onlyRunId?: string,
): Promise<void> {
  const ready = await db
    .select({
      runId: workspaces.runId,
      workspaceId: workspaces.id,
      createdAt: sql<string>`${workspaces.createdAt}::text`,
      assignmentId: executionAssignments.id,
      owner: recoveryOwner,
    })
    .from(workspaces)
    .innerJoin(
      workspaceInputCaptures,
      eq(workspaceInputCaptures.workspaceId, workspaces.id),
    )
    .leftJoin(workspaceInputPublicationLeases, eq(workspaceInputPublicationLeases.workspaceId, workspaces.id))
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, workspaces.preparationAssignmentId),
    )
    .innerJoin(executionHosts, eq(executionHosts.id, executionAssignments.executionHostId))
    .innerJoin(
      runs,
      and(
        eq(runs.id, workspaces.runId),
        eq(runs.executionAssignmentId, executionAssignments.id),
      ),
    )
    .where(
      and(
        onlyRunId ? eq(workspaces.runId, onlyRunId) : undefined,
        eq(runs.status, "Pending"),
        eq(workspaces.ownershipKind, "host_owned"),
        eq(executionAssignments.state, "active"),
        isNull(executionAssignments.addressedStopRequestedAt),
        isNotNull(executionAssignments.executionWorkspaceId),
        isNull(workspaces.workspaceMaterializationGeneration),
        isNull(workspaces.removedAt),
        sql`(${workspaceInputPublicationLeases.workspaceId} IS NULL OR ${publicationExpired})`,
        sql`(
          (${runs.agentKind} IS DISTINCT FROM 'operational' AND NOT (${runs.runKind} = 'flow' AND ${runs.companyId} IS NOT NULL))
          OR (
            ${runs.operationalIntegrityBaseline}->'version' = '3'::jsonb
            AND EXISTS (
              SELECT 1 FROM operational_integrity_observations obs
              WHERE obs.run_id = ${runs.id}
                AND obs.stage = 'capture'
                AND obs.generation = 0
                AND obs.verdict = 'clean'
            )
          )
        )`,
        sql`NOT EXISTS (SELECT 1 FROM ${executionCommands} command
        WHERE command.execution_assignment_id = ${executionAssignments.id}
        AND command.kind = 'workspace.materialize')`,
      ),
    )
    .orderBy(...workspaceRecoveryOrder(onlyRunId ? undefined : capturePositions.get(db)))
    .limit(16);
  const last = ready.at(-1);
  if (!onlyRunId && last) capturePositions.set(db, last);
  const hosts = createExecutionHosts({ db, transport });

  for (const entry of ready) {
    try {
      if (!transportForExecutionHost(entry.owner, transport).sendWorkspaceMaterialization) continue;
      await publishWorkspaceInputCapture(db, hosts, entry);
    } catch (error) {
      reportError(entry.runId, isMaisterError(error) && error.details?.reason === "command_in_progress"
        ? new MaisterError("EXECUTOR_UNAVAILABLE", "Workspace input publication awaits a retained upload", {
          cause: error, details: { reason: "workspace_input_publication_busy" },
        })
        : error);
    }
  }
}

/** Queue frozen setup first, then the next probe only after its predecessors succeed. */
export async function recoverWorkspacePreflight(
  db: Db,
  transport: ExecutionHostTransport,
  reportError: (runId: string, error: unknown) => void,
  onlyRunId?: string,
): Promise<void> {
  const next = nextWorkspaceRequirementProbeSql(
    sql`${executionAssignments.id}`,
    sql`${workspaceInputCaptures.requirementProbeCount}`,
  );
  const pendingSetup = workspaceSetupPendingSql(
    sql`${executionAssignments.id}`,
    sql`${workspaceInputCaptures.flowSetupRevisionId}`,
  );
  const declaration = sql<string>`CASE WHEN ${pendingSetup} THEN ${WORKSPACE_FLOW_SETUP_ID}
    ELSE 'probe:' || ${next} END`;
  const candidates = await db
    .select({
      runId: runs.id,
      workspaceId: workspaces.id,
      createdAt: sql<string>`${workspaces.createdAt}::text`,
      assignmentId: executionAssignments.id,
      owner: recoveryOwner,
      declarationId: declaration,
    })
    .from(workspaces)
    .innerJoin(
      workspaceInputCaptures,
      eq(workspaceInputCaptures.workspaceId, workspaces.id),
    )
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, workspaces.preparationAssignmentId),
    )
    .innerJoin(executionHosts, eq(executionHosts.id, executionAssignments.executionHostId))
    .innerJoin(
      runs,
      and(
        eq(runs.id, workspaces.runId),
        eq(runs.executionAssignmentId, executionAssignments.id),
      ),
    )
    .where(
      and(
        onlyRunId ? eq(workspaces.runId, onlyRunId) : undefined,
        eq(runs.status, "Pending"),
        eq(workspaces.ownershipKind, "host_owned"),
        eq(executionAssignments.state, "active"),
        isNull(executionAssignments.addressedStopRequestedAt),
        isNotNull(workspaces.workspaceMaterializationGeneration),
        isNull(workspaces.removedAt),
        sql`NOT workspace_dependency_setup_pending(${workspaces.id}) AND ${declaration} IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM execution_commands command
        WHERE command.execution_assignment_id = ${executionAssignments.id}
          AND command.kind = 'workspace.run'
          AND command.payload->>'workload' IN ('setup', 'requirementProbe')
          AND command.payload->>'declarationId' = ${declaration}
      )`,
      ),
    )
    .orderBy(...workspaceRecoveryOrder(onlyRunId ? undefined : preflightPositions.get(db)))
    .limit(16);
  const last = candidates.at(-1);
  if (!onlyRunId && last) preflightPositions.set(db, last);

  for (const { runId, assignmentId, declarationId, owner } of candidates) {
    try {
      if (!transportForExecutionHost(owner, transport).sendWorkspaceWorkload) continue;
      await reserveWorkspaceWorkload(db, {
        runId,
        assignmentId,
        workload: declarationId === WORKSPACE_FLOW_SETUP_ID ? "setup" : "requirementProbe",
        declarationId,
        operationKey: `preflight:${declarationId}`,
      });
    } catch (error) {
      reportError(runId, error);
    }
  }
}
