import type { WorkspacePrepareInput } from "../../runtime/workspace-prepare";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type { InsertCommandInput } from "@/lib/execution-host/commands";
import type { Db } from "@/lib/execution-host/db";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";

import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { executionAssignments, executionCommands, runs } from "@/lib/db/schema";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer";
import { redactPayload } from "@/lib/execution-host/redact";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";

/** The 0398–0510 schema has no private Run marker or current command admission. */
export async function seedHistoricalAssignment(
  tx: Pick<Db, "insert" | "update">,
  input: Readonly<{ runId: string; hostId: string }>,
): Promise<ExecutionAssignment> {
  const [assignment] = await tx
    .insert(executionAssignments)
    .values({
      id: randomUUID(),
      runId: input.runId,
      executionHostId: input.hostId,
      epoch: 1,
      state: "active",
      placementReason: "launch",
    })
    .returning();

  await tx
    .update(runs)
    .set({ executionAssignmentId: assignment.id })
    .where(eq(runs.id, input.runId));

  return assignment;
}

export async function seedHistoricalCommand(
  tx: Pick<Db, "insert">,
  input: Pick<
    InsertCommandInput,
    | "runId"
    | "assignmentId"
    | "hostId"
    | "assignmentEpoch"
    | "targetSessionId"
    | "payload"
    | "maxAttempts"
    | "driverless"
  > & { kind: "workspace.prepare" | "workspace.publish" | "session.steer" },
): Promise<ExecutionCommand> {
  const [command] = await tx
    .insert(executionCommands)
    .values({
      id: randomUUID(),
      runId: input.runId,
      executionAssignmentId: input.assignmentId,
      executionHostId: input.hostId,
      assignmentEpoch: input.assignmentEpoch,
      kind: input.kind,
      targetSessionId: input.targetSessionId,
      payload: redactPayload(input.kind, input.payload),
      state: "queued",
      attempts: 0,
      maxAttempts: input.maxAttempts,
      driverless: input.driverless ?? false,
    })
    .returning();

  return command;
}

/** Seeds an addressed workspace on the frozen 0398–0403 upgrade fixtures. */
export async function reserveHistoricalHostWorkspace(
  tx: Db,
  placement: Readonly<{ host: ExecutionHost; assignment: ExecutionAssignment }>,
  metadata: Readonly<{
    projectId: string;
    branch: string;
    baseBranch?: string | null;
    baseCommit: string | null;
  }>,
  payload: WorkspacePrepareInput,
  files: readonly WorkspaceInputFile[] = [],
): Promise<void> {
  const { assignment, host } = placement;
  const { projectId, branch, baseBranch = null, baseCommit } = metadata;
  const workspaceId = randomUUID();
  const capture = encodeWorkspaceInputCapture(files);
  const [run] = await tx
    .select({ userId: runs.createdByUserId })
    .from(runs)
    .where(eq(runs.id, assignment.runId));

  if (!run)
    throw new Error("Historical workspace reservation requires its seeded Run");

  // A full Drizzle insert would also name columns introduced after these cutoffs.
  await tx.execute(sql`
    INSERT INTO workspaces
      (id, run_id, project_id, branch, base_branch, base_commit, ownership_kind,
       execution_host_id, preparation_assignment_id, workspace_generation, workspace_input_digest)
    VALUES (${workspaceId}, ${assignment.runId}, ${projectId}, ${branch}, ${baseBranch}, ${baseCommit},
            'host_owned', ${host.id}, ${assignment.id}, 1, ${payload.inputDigest})
  `);
  await tx.execute(sql`
    INSERT INTO workspace_input_captures (workspace_id, origin_user_id, files, content_digest)
    VALUES (${workspaceId}, ${run.userId}, ${JSON.stringify(capture.files)}::jsonb, ${capture.contentDigest})
  `);
  await seedHistoricalCommand(tx, {
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    hostId: host.id,
    runId: assignment.runId,
    kind: "workspace.prepare",
    targetSessionId: workspaceId,
    payload,
    maxAttempts: COMMAND_POLICY["workspace.prepare"].maxAttempts,
  });
}
