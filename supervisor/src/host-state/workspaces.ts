import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceFileRoots } from "../workspace-file-root";
import type { HostStateContext } from "./context";
import type {
  HostState,
  OperationalQuiescenceCheck,
  OperationalQuiescenceMode,
  WorkspaceExecutionState,
  WorkspaceRow,
  WorkspaceWaitWitness,
} from "./types";

import {
  workspaceIsolationKey,
  type IsolationStore,
  type IsolationRegistration,
} from "../isolation-store";
import { workspaceProcessSchema } from "../session-process-context";
import { SupervisorError } from "../types";

import { withImmediateTransaction } from "./context";
import { HostRuntimeEventError } from "./types";

function unretiredPhysicalWorkloadPredicate(alias: string): string {
  return `json_extract(${alias}.body_json, '$.workspaceProcess.physicalKey') = ?
    AND json_extract(${alias}.body_json, '$.workspaceProcessRetired') IS NOT 1
    AND json_extract(${alias}.body_json, '$.result.quiescence') IS NOT 'proved'`;
}

function toWorkspaceRow(row: Record<string, unknown>): WorkspaceRow {
  return {
    ...(row.company_id === null || row.company_id === undefined
      ? {}
      : { companyId: String(row.company_id) }),
    id: String(row.id),
    runId: String(row.run_id),
    projectSlug: String(row.project_slug),
    kind: String(row.kind),
    path: String(row.path),
    realPath: String(row.real_path),
    ...(typeof row.file_roots === "string"
      ? { fileRoots: JSON.parse(row.file_roots) as WorkspaceFileRoots }
      : {}),
    repoPath: row.repo_path === null ? null : String(row.repo_path),
    runDir: String(row.run_dir),
    contextMounts:
      row.context_mounts === null || row.context_mounts === undefined
        ? null
        : (JSON.parse(String(row.context_mounts)) as unknown[]),
    adoptedAt: String(row.adopted_at),
    releasedAt: row.released_at === null ? null : String(row.released_at),
  };
}

function checkOperationalWorkspaceQuiescence(
  { db, storeId }: HostStateContext,
  workspaceId: string,
  mode: OperationalQuiescenceMode,
): OperationalQuiescenceCheck {
  const workspaceRow = db
    .prepare("SELECT * FROM workspaces WHERE id = ?")
    .get(workspaceId);

  if (!workspaceRow) return { quiescent: false, reason: "workspace_missing" };
  const workspace = toWorkspaceRow(workspaceRow);

  if (workspace.releasedAt !== null)
    return { quiescent: false, reason: "workspace_released" };

  const claimActive = db
    .prepare(
      `SELECT 1
       FROM workspaces physical
       JOIN workspace_execution_state wes ON wes.workspace_id = physical.id
       WHERE physical.real_path = ?
         AND physical.released_at IS NULL
         AND wes.operation_claim_id IS NOT NULL
       LIMIT 1`,
    )
    .get(workspace.realPath);

  if (claimActive)
    return { quiescent: false, reason: "operation_claim_active" };

  const physicalKey = workspaceIsolationKey(workspace.realPath);
  const isolationHold = db
    .prepare(
      `
    SELECT 1 FROM isolation_process_scopes s
    WHERE s.store_id=? AND s.physical_key=? AND s.phase<>'retired'
      AND (?='strict' OR s.owner_kind<>'acp_session' OR s.phase<>'applied' OR s.run_id<>?)
    LIMIT 1
  `,
    )
    .get(storeId, physicalKey, mode, workspace.runId);

  if (isolationHold)
    return { quiescent: false, reason: "workspace_workload_active" };
  const workloadActive = db
    .prepare(
      `SELECT 1
       FROM command_receipts workload
       WHERE workload.kind = 'workspace.run'
         AND (
           workload.phase = 'accepted'
           OR (${unretiredPhysicalWorkloadPredicate("workload")})
         )
         AND (
           json_extract(workload.body_json, '$.workspaceProcess.physicalKey') = ?
           OR EXISTS (
             SELECT 1
             FROM workspaces physical
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND (
                 physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                 OR physical.run_id = workload.run_id
               )
           )
         )
       LIMIT 1`,
    )
    .get(physicalKey, physicalKey, workspace.realPath);

  if (workloadActive)
    return { quiescent: false, reason: "workspace_workload_active" };

  if (mode === "strict") {
    const processActive = db
      .prepare(
        `SELECT 1
         FROM workspaces physical
         JOIN session_process_obligations p ON p.run_id = physical.run_id
         WHERE physical.real_path = ?
           AND physical.released_at IS NULL
           AND p.phase <> 'released'
         LIMIT 1`,
      )
      .get(workspace.realPath);

    if (processActive)
      return { quiescent: false, reason: "session_process_active" };

    return { quiescent: true };
  }

  // idle_session mode (pre_prompt): forbid any other run's process or any unproven process,
  // tolerate at most 1 registered session obligation for this run, and forbid any accepted session.prompt.
  const foreignOrUnprovenProcess = db
    .prepare(
      `SELECT 1
       FROM workspaces physical
       JOIN session_process_obligations p ON p.run_id = physical.run_id
       WHERE physical.real_path = ?
         AND physical.released_at IS NULL
         AND p.phase <> 'released'
         AND (physical.run_id <> ? OR p.phase <> 'registered')
       LIMIT 1`,
    )
    .get(workspace.realPath, workspace.runId);

  if (foreignOrUnprovenProcess)
    return { quiescent: false, reason: "session_process_active" };

  const ownActiveCount = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM session_process_obligations
       WHERE run_id = ? AND phase <> 'released'`,
    )
    .get(workspace.runId) as { count: number };

  if (ownActiveCount.count > 1)
    return { quiescent: false, reason: "session_process_active" };

  const promptActive = db
    .prepare(
      `SELECT 1
       FROM workspaces physical
       JOIN command_receipts prompt ON prompt.run_id = physical.run_id
       WHERE physical.real_path = ?
         AND physical.released_at IS NULL
         AND prompt.kind = 'session.prompt'
         AND prompt.phase = 'accepted'
       LIMIT 1`,
    )
    .get(workspace.realPath);

  if (promptActive)
    return { quiescent: false, reason: "session_prompt_active" };

  return { quiescent: true };
}

function claimWorkspaceGitOperationInDb(
  { db, storeId }: HostStateContext,
  input: Parameters<HostState["claimWorkspaceGitOperation"]>[0],
): boolean {
  const isDiagnosticArchive = input.disposition === "diagnostic_archive";
  const mode =
    input.disposition === "clean_verified"
      ? "readOnlyCheckout"
      : input.disposition === "empty_verified"
        ? "emptyDirectory"
        : "ownWorktree";

  return (
    db
      .prepare(
        `
      UPDATE workspace_execution_state
      SET operation_fence=operation_fence + (operation_claim_id IS NULL), operation_claim_id=?,
          publication_fence=COALESCE(?, publication_fence)
      WHERE workspace_id=? AND generation=?
        AND ((?=1 AND preparation_mode IN ('ownWorktree','readOnlyCheckout','emptyDirectory'))
             OR (?=0 AND preparation_mode=?))
        AND ((?=0 AND ?='ownWorktree') OR EXISTS (
          SELECT 1 FROM command_receipts r WHERE r.command_id=? AND r.kind='workspace.preserve'
            AND r.phase IN ('accepted','completed') AND json_extract(r.body_json,'$.workspaceTarget.handle')=workspace_id
        ))
        AND (operation_claim_id IS NULL OR operation_claim_id=?)
        AND (? IS NULL OR publication_fence<? OR (publication_fence=? AND operation_claim_id=?))
        AND (?=0 OR NOT EXISTS (
          SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
          WHERE owned.id=workspace_execution_state.workspace_id AND physical.id<>owned.id AND physical.released_at IS NULL
        ))
        AND EXISTS (
          SELECT 1 FROM workspaces owned JOIN run_fences fence ON fence.run_id=owned.run_id
          WHERE owned.id=workspace_execution_state.workspace_id AND owned.run_id=? AND owned.released_at IS NULL
            AND fence.assignment_id=? AND fence.epoch=?
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
          JOIN workspace_execution_state other ON other.workspace_id=physical.id
          WHERE owned.id=workspace_execution_state.workspace_id AND other.operation_claim_id IS NOT NULL
            AND other.operation_claim_id<>?
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
          JOIN session_process_obligations process ON process.run_id=physical.run_id
          WHERE owned.id=workspace_execution_state.workspace_id AND process.phase<>'released'
        )
        AND NOT EXISTS (
          SELECT 1 FROM command_receipts workload WHERE workload.kind='workspace.run'
            AND (
              (${unretiredPhysicalWorkloadPredicate("workload")})
              OR (workload.phase = 'accepted'
                AND EXISTS (
                  SELECT 1 FROM workspaces owned
                  JOIN workspaces physical ON physical.real_path = owned.real_path
                  WHERE owned.id = workspace_execution_state.workspace_id
                    AND physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                    AND physical.released_at IS NULL
                ))
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM command_receipts session_create
          WHERE session_create.kind = 'session.create'
            AND session_create.phase = 'accepted'
            AND NOT EXISTS (
              SELECT 1 FROM isolation_process_scopes s
              WHERE s.command_id = session_create.command_id
            )
            AND EXISTS (
              SELECT 1 FROM workspaces owned
              JOIN workspaces physical ON physical.real_path = owned.real_path
              WHERE owned.id = workspace_execution_state.workspace_id
                AND physical.released_at IS NULL
                AND (
                  physical.id = json_extract(session_create.body_json, '$._executionWorkspaceId')
                  OR (
                    json_extract(session_create.body_json, '$._executionWorkspaceId') IS NULL
                    AND physical.run_id = session_create.run_id
                  )
                )
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM isolation_process_scopes s WHERE s.store_id=? AND s.physical_key=? AND s.phase<>'retired'
        )
    `,
      )
      .run(
        input.commandId,
        input.retainedFence ?? null,
        input.handle,
        input.generation,
        isDiagnosticArchive ? 1 : 0,
        isDiagnosticArchive ? 1 : 0,
        mode,
        isDiagnosticArchive ? 1 : 0,
        mode,
        input.commandId,
        input.commandId,
        input.retainedFence ?? null,
        input.retainedFence ?? null,
        input.retainedFence ?? null,
        input.commandId,
        input.requireExclusiveHandle ? 1 : 0,
        input.runId,
        input.assignmentId,
        input.assignmentEpoch,
        input.commandId,
        input.physicalKey,
        storeId,
        input.physicalKey,
      ).changes === 1
  );
}

function recordWorkspaceWorkloadProcessInDb(
  ctx: HostStateContext,
  isolation: IsolationStore,
  commandId: string,
  group: number,
  physicalKey: string,
  ownerToken?: string,
  isolationRegistration?: IsolationRegistration,
): boolean {
  const { db, storeId, processContext } = ctx;
  const witness = workspaceProcessSchema(processContext).safeParse({
    group,
    physicalKey,
    ...processContext,
    ...(ownerToken !== undefined ? { processOwnerToken: ownerToken } : {}),
  });

  if (!witness.success)
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "Workload process witness is invalid",
    );

  return withImmediateTransaction(db, () => {
    const ownExecutionId = isolationRegistration?.executionId ?? null;
    const updated = db
      .prepare(
        `
      UPDATE command_receipts SET body_json=json_set(body_json, '$.workspaceProcess', json(?))
      WHERE command_id=? AND kind='workspace.run' AND phase='accepted'
        AND json_type(body_json, '$.workspaceProcess') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM workspace_workload_cancel_fences cancel
          WHERE cancel.target_command_id=command_receipts.command_id
        )
        AND EXISTS (SELECT 1 FROM run_fences
          WHERE run_fences.run_id=command_receipts.run_id
            AND run_fences.assignment_id=command_receipts.assignment_id
            AND run_fences.epoch=command_receipts.epoch)
        AND NOT EXISTS (
          SELECT 1 FROM isolation_process_scopes s
          WHERE s.store_id=? AND s.physical_key=? AND s.phase<>'retired'
            AND (? IS NULL OR s.execution_id<>?)
        )
        AND NOT EXISTS (
          SELECT 1 FROM command_receipts active
          WHERE active.command_id <> command_receipts.command_id AND active.kind='workspace.run'
            AND ${unretiredPhysicalWorkloadPredicate("active")}
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
          JOIN workspace_execution_state operation ON operation.workspace_id=physical.id
          WHERE owned.id=json_extract(command_receipts.body_json, '$.workspaceTarget.handle')
            AND operation.operation_claim_id IS NOT NULL
        )
        AND (? IS NULL OR NOT EXISTS (
          SELECT 1 FROM workspaces owned
          JOIN workspaces physical ON physical.real_path=owned.real_path
          JOIN session_process_obligations p ON p.run_id=physical.run_id
          WHERE owned.id=json_extract(command_receipts.body_json, '$.workspaceTarget.handle')
            AND physical.released_at IS NULL
            AND p.phase<>'released'
        ))
    `,
      )
      .run(
        JSON.stringify(witness.data),
        commandId,
        storeId,
        physicalKey,
        ownExecutionId,
        ownExecutionId,
        physicalKey,
        ownExecutionId,
      );

    if (updated.changes !== 1) return false;
    if (isolationRegistration)
      isolation.registerInTransaction(isolationRegistration, null);

    return true;
  });
}

function journalWorkspaceRemovalInDb(
  db: DatabaseSync,
  commandId: string,
  dispositionId: string,
  proof: string,
): void {
  const recorded = db
    .prepare(
      `
      UPDATE command_receipts SET body_json=json_set(body_json, '$.removalProof', ?)
      WHERE command_id=? AND kind='workspace.release' AND phase='accepted'
        AND json_extract(body_json, '$.archiveDispositionId')=?
        AND (json_extract(body_json, '$.removalProof') IS NULL OR json_extract(body_json, '$.removalProof')=?)
        AND EXISTS (SELECT 1 FROM workspace_execution_state x
          WHERE x.workspace_id=json_extract(command_receipts.body_json,'$.workspaceTarget.handle')
            AND x.generation=json_extract(command_receipts.body_json,'$.workspaceTarget.generation')
            AND x.operation_claim_id=?)
    `,
    )
    .run(proof, commandId, dispositionId, proof, dispositionId);

  if (recorded.changes !== 1)
    throw new SupervisorError(
      "FENCED",
      "Workspace removal has no accepted release and matching preservation",
    );
}

function pinCheckpointCommitInDb(
  db: DatabaseSync,
  commandId: string,
  snapshot: string,
): boolean {
  // Persist the commit before publishing the ref so a restart cannot adopt an unrelated Git object.
  return (
    db
      .prepare(
        `
      UPDATE command_receipts SET body_json=json_set(body_json, '$.checkpointCommit', ?)
      WHERE command_id=? AND kind IN ('workspace.checkpoint','workspace.restore') AND phase='accepted'
        AND json_extract(body_json, '$.checkpointCommit') IS NULL
        AND EXISTS (SELECT 1 FROM workspace_execution_state w
          JOIN run_fences f ON f.run_id=command_receipts.run_id
          WHERE w.operation_claim_id=command_receipts.command_id
            AND w.workspace_id=json_extract(command_receipts.body_json, '$.workspaceTarget.handle')
            AND w.generation=json_extract(command_receipts.body_json, '$.workspaceTarget.generation')
            AND f.assignment_id=command_receipts.assignment_id AND f.epoch=command_receipts.epoch)
    `,
      )
      .run(snapshot, commandId).changes === 1
  );
}

function releaseWorkspaceInDb(
  db: DatabaseSync,
  id: string,
  releasedAt: string,
): boolean {
  const result = db
    .prepare(
      `UPDATE workspaces SET released_at = ? WHERE id = ? AND released_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM workspace_execution_state WHERE workspace_id=workspaces.id
           AND (operation_claim_id IS NOT NULL OR preparation_mode IN ('ownWorktree','readOnlyCheckout','emptyDirectory')))
         AND NOT EXISTS (SELECT 1 FROM session_process_obligations p
           JOIN workspace_execution_state x ON x.workspace_id=workspaces.id AND x.preparation_mode='sharedWorktree'
           WHERE p.run_id=workspaces.run_id AND p.phase<>'released')`,
    )
    .run(releasedAt, id);

  return Number(result.changes) > 0;
}

function recordWorkspaceInputInDb(
  db: DatabaseSync,
  id: string,
  generation: number,
  digest: string,
  mode: string,
): void {
  const changed = db
    .prepare(
      `UPDATE workspace_execution_state SET input_digest = ?, preparation_mode = ?
       WHERE workspace_id = ? AND generation = ?
         AND (input_digest IS NULL OR input_digest = ?)
         AND (preparation_mode IS NULL OR preparation_mode = ?)`,
    )
    .run(digest, mode, id, generation, digest, mode);

  if (changed.changes !== 1)
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "workspace input does not match its retained generation",
    );
}

function recordWorkspaceMaterializationInDb(
  db: DatabaseSync,
  id: string,
  generation: number,
  digest: string,
): void {
  const changed = db
    .prepare(
      `UPDATE workspace_execution_state
         SET materialization_generation = 1, materialization_digest = ?
       WHERE workspace_id = ? AND generation = ? AND input_digest IS NOT NULL
         AND (materialization_digest IS NULL OR materialization_digest = ?)`,
    )
    .run(digest, id, generation, digest);

  if (changed.changes !== 1)
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "workspace materialization does not match its retained generation",
    );
}

function insertWorkspaceInDb(db: DatabaseSync, row: WorkspaceRow): void {
  if (
    db
      .prepare(
        `SELECT 1 FROM workspaces physical
      JOIN workspace_execution_state state ON state.workspace_id=physical.id
      WHERE physical.real_path=? AND physical.released_at IS NULL AND state.operation_claim_id IS NOT NULL`,
      )
      .get(row.realPath)
  )
    throw new SupervisorError(
      "CONFLICT",
      "A Git operation still owns this physical worktree",
      {
        details: { reason: "workspace_writer_active" },
      },
    );
  db.prepare(
    `INSERT INTO workspaces
       (id, run_id, project_slug, kind, path, real_path, repo_path, run_dir, context_mounts, adopted_at, released_at, company_id, file_roots)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.runId,
    row.projectSlug,
    row.kind,
    row.path,
    row.realPath,
    row.repoPath,
    row.runDir,
    row.contextMounts ? JSON.stringify(row.contextMounts) : null,
    row.adoptedAt,
    row.releasedAt,
    row.companyId ?? null,
    row.fileRoots ? JSON.stringify(row.fileRoots) : null,
  );
}

export type WorkspacesStore = Pick<
  HostState,
  | "findWorkspaceByRealPath"
  | "activeWorkspacePathOwner"
  | "listActiveRunIdsForRealPath"
  | "checkOperationalWorkspaceQuiescence"
  | "getWorkspace"
  | "getWorkspaceExecutionState"
  | "workspacePreparationBaseline"
  | "workspacePreparationProjectBindingDigest"
  | "journalWorkspaceRemoval"
  | "recordWorkspaceInput"
  | "recordWorkspaceWorkloadProcess"
  | "hasActiveWorkspaceWorkload"
  | "hasActiveSessionProcessForWorkspace"
  | "hasActiveWorkspaceGitOperation"
  | "recordWorkspacePreparationStop"
  | "recordWorkspaceWorkloadRetirement"
  | "pinCheckpointCommit"
  | "claimWorkspaceGitOperation"
  | "isWorkspaceWorkloadCancelled"
  | "hasWorkspaceCancelFence"
  | "recordWorkspaceMaterialization"
  | "getWorkspaceWait"
  | "insertWorkspaceWait"
  | "insertWorkspace"
  | "releaseWorkspace"
>;

export function createWorkspacesStore(
  ctx: HostStateContext,
  isolation: IsolationStore,
): WorkspacesStore {
  const { db, storage } = ctx;

  function completedWorkspacePreparation(handle: string, generation: number) {
    return db
      .prepare(
        `
      SELECT min(json_extract(r.body_json,'$.result.workspace.observedCommit')) AS baseline,
        min(json_extract(r.body_json,'$.projectBindingDigest')) AS bindingDigest
      FROM command_receipts r JOIN workspaces w ON w.run_id=r.run_id
      JOIN workspace_execution_state x ON x.workspace_id=w.id
      WHERE w.id=? AND x.generation=? AND r.kind='workspace.prepare' AND r.phase='completed'
        AND json_extract(r.body_json,'$.result.workspace.handle')=w.id
        AND json_extract(r.body_json,'$.result.workspace.generation')=x.generation
        AND json_extract(r.body_json,'$.result.workspace.mode')=x.preparation_mode
        AND json_extract(r.body_json,'$.result.inputDigest')=x.input_digest
      HAVING count(*)=1`,
      )
      .get(handle, generation);
  }

  return {
    findWorkspaceByRealPath(runId, realPath) {
      const row = db
        .prepare(
          "SELECT * FROM workspaces WHERE run_id = ? AND real_path = ? AND released_at IS NULL",
        )
        .get(runId, realPath);

      return row ? toWorkspaceRow(row) : null;
    },
    activeWorkspacePathOwner(realPath) {
      const row = db
        .prepare(
          "SELECT run_id AS runId FROM workspaces WHERE real_path = ? AND released_at IS NULL LIMIT 1",
        )
        .get(realPath) as { runId: string } | undefined;

      return row ?? null;
    },
    listActiveRunIdsForRealPath(realPath) {
      const rows = db
        .prepare(
          "SELECT DISTINCT run_id AS runId FROM workspaces WHERE real_path = ? AND released_at IS NULL",
        )
        .all(realPath) as Array<{ runId: string }>;

      return rows.map((row) => row.runId);
    },
    checkOperationalWorkspaceQuiescence(workspaceId, mode) {
      return checkOperationalWorkspaceQuiescence(ctx, workspaceId, mode);
    },
    getWorkspace(id) {
      const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id);

      return row ? toWorkspaceRow(row) : null;
    },
    getWorkspaceExecutionState(id) {
      const row = db
        .prepare(
          `SELECT generation, input_digest AS inputDigest, preparation_mode AS preparationMode,
          materialization_generation AS materializationGeneration,
          materialization_digest AS materializationDigest,
          operation_fence AS operationFence, operation_claim_id AS operationClaimId,
          publication_fence AS publicationFence
         FROM workspace_execution_state WHERE workspace_id = ?`,
        )
        .get(id) as WorkspaceExecutionState | undefined;

      return row ?? null;
    },
    workspacePreparationBaseline(handle, generation) {
      const row = completedWorkspacePreparation(handle, generation);

      return typeof row?.baseline === "string" ? row.baseline : null;
    },
    workspacePreparationProjectBindingDigest(handle, generation) {
      const row = completedWorkspacePreparation(handle, generation);

      return typeof row?.bindingDigest === "string" ? row.bindingDigest : null;
    },
    journalWorkspaceRemoval(commandId, dispositionId, proof) {
      storage.write(() =>
        journalWorkspaceRemovalInDb(db, commandId, dispositionId, proof),
      );
    },
    recordWorkspaceInput(id, generation, digest, mode) {
      storage.write(() =>
        recordWorkspaceInputInDb(db, id, generation, digest, mode),
      );
    },
    recordWorkspaceWorkloadProcess(
      commandId,
      group,
      physicalKey,
      ownerToken,
      isolationRegistration,
    ) {
      return storage.write(() =>
        recordWorkspaceWorkloadProcessInDb(
          ctx,
          isolation,
          commandId,
          group,
          physicalKey,
          ownerToken,
          isolationRegistration,
        ),
      );
    },
    hasActiveWorkspaceWorkload(physicalKey, options) {
      const excludeCommandId = options?.excludeCommandId ?? null;
      const realPath = options?.realPath ?? null;

      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM command_receipts workload
             WHERE workload.kind = 'workspace.run'
               AND (? IS NULL OR workload.command_id <> ?)
               AND (
                 (${unretiredPhysicalWorkloadPredicate("workload")})
                 OR (? IS NOT NULL AND workload.phase = 'accepted'
                   AND EXISTS (
                     SELECT 1 FROM workspaces physical
                     WHERE physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                       AND physical.real_path = ?
                       AND physical.released_at IS NULL
                   ))
               )
             LIMIT 1`,
          )
          .get(
            excludeCommandId,
            excludeCommandId,
            physicalKey,
            realPath,
            realPath,
          ),
      );
    },
    hasActiveSessionProcessForWorkspace(realPath, excludeCommandId) {
      const excluded = excludeCommandId ?? null;

      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM workspaces physical
             JOIN session_process_obligations p ON p.run_id = physical.run_id
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND p.phase <> 'released'
               AND (? IS NULL OR p.command_id <> ?)
             LIMIT 1`,
          )
          .get(realPath, excluded, excluded) ||
        db
          .prepare(
            `SELECT 1 FROM command_receipts session_create
               WHERE session_create.kind = 'session.create'
                 AND session_create.phase = 'accepted'
                 AND (? IS NULL OR session_create.command_id <> ?)
                 AND NOT EXISTS (
                   SELECT 1 FROM isolation_process_scopes s
                   WHERE s.command_id = session_create.command_id
                 )
                 AND EXISTS (
                   SELECT 1 FROM workspaces physical
                   WHERE physical.real_path = ?
                     AND physical.released_at IS NULL
                     AND (
                       physical.id = json_extract(session_create.body_json, '$._executionWorkspaceId')
                       OR (
                         json_extract(session_create.body_json, '$._executionWorkspaceId') IS NULL
                         AND physical.run_id = session_create.run_id
                       )
                     )
                 )
               LIMIT 1`,
          )
          .get(excluded, excluded, realPath),
      );
    },
    hasActiveWorkspaceGitOperation(realPath, excludeCommandId) {
      const excluded = excludeCommandId ?? null;

      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM workspaces physical
             JOIN workspace_execution_state operation ON operation.workspace_id = physical.id
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND operation.operation_claim_id IS NOT NULL
               AND (? IS NULL OR operation.operation_claim_id <> ?)
             LIMIT 1`,
          )
          .get(realPath, excluded, excluded),
      );
    },
    recordWorkspacePreparationStop(commandId, requestDigest) {
      storage.write(() => {
        const updated = db
          .prepare(
            `
          UPDATE command_receipts SET body_json=json_set(body_json, '$.preparationStopped', json('true'))
          WHERE command_id=? AND request_digest=? AND phase='accepted'
            AND kind IN ('workspace.prepare','workspace.materialize')
            AND EXISTS (SELECT 1 FROM run_fences f WHERE f.run_id=command_receipts.run_id
              AND f.assignment_id=command_receipts.assignment_id AND f.epoch=command_receipts.epoch)
        `,
          )
          .run(commandId, requestDigest);

        if (updated.changes !== 1)
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Preparation Stop lost its command owner",
          );
      });
    },
    recordWorkspaceWorkloadRetirement(commandId, group) {
      storage.write(() => {
        const updated = db
          .prepare(
            `
          UPDATE command_receipts SET body_json=json_set(body_json, '$.workspaceProcessRetired', json('true'))
          WHERE command_id=? AND kind='workspace.run' AND phase='accepted'
            AND json_extract(body_json, '$.workspaceProcess.group')=?
        `,
          )
          .run(commandId, group);

        if (updated.changes !== 1)
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Workload retirement lost its recorded group",
          );
      });
    },
    pinCheckpointCommit(commandId, snapshot) {
      return storage.write(() =>
        pinCheckpointCommitInDb(db, commandId, snapshot),
      );
    },
    claimWorkspaceGitOperation(input) {
      return storage.write(() => claimWorkspaceGitOperationInDb(ctx, input));
    },
    isWorkspaceWorkloadCancelled(input) {
      return (
        db
          .prepare(
            `
        SELECT 1 FROM workspace_workload_cancel_fences
        WHERE target_command_id = ? AND run_id = ? AND assignment_id = ?
          AND assignment_epoch = ? AND workspace_id = ? AND generation = ?
      `,
          )
          .get(
            input.commandId,
            input.runId,
            input.assignmentId,
            input.assignmentEpoch,
            input.handle,
            input.generation,
          ) !== undefined
      );
    },
    hasWorkspaceCancelFence(commandId) {
      return (
        db
          .prepare(
            `SELECT 1 FROM workspace_workload_cancel_fences WHERE target_command_id = ?`,
          )
          .get(commandId) !== undefined
      );
    },
    recordWorkspaceMaterialization(id, generation, digest) {
      storage.write(() =>
        recordWorkspaceMaterializationInDb(db, id, generation, digest),
      );
    },
    getWorkspaceWait(waitId) {
      return (
        (db
          .prepare(
            `SELECT wait_id AS waitId, workspace_id AS workspaceId,
        run_id AS runId, assignment_id AS assignmentId, generation, head_sha AS headSha
        FROM workspace_wait_witnesses WHERE wait_id = ?`,
          )
          .get(waitId) as WorkspaceWaitWitness | undefined) ?? null
      );
    },
    insertWorkspaceWait(witness) {
      storage.write(() => {
        db.prepare(
          `INSERT INTO workspace_wait_witnesses (wait_id, workspace_id, run_id, assignment_id,generation,head_sha)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(wait_id) DO NOTHING`,
        ).run(
          witness.waitId,
          witness.workspaceId,
          witness.runId,
          witness.assignmentId,
          witness.generation,
          witness.headSha,
        );
      });
    },
    insertWorkspace(row) {
      return storage.write(() => {
        if (isolation.hasWorkspaceHold(workspaceIsolationKey(row.realPath)))
          throw new SupervisorError(
            "CONFLICT",
            "A protected process still owns this physical workspace",
            {
              details: { reason: "workspace_writer_active" },
            },
          );
        insertWorkspaceInDb(db, row);
      });
    },
    releaseWorkspace(id, releasedAt) {
      return storage.write(() => {
        const row = db
          .prepare("SELECT real_path FROM workspaces WHERE id = ?")
          .get(id);

        if (
          typeof row?.real_path === "string" &&
          isolation.hasWorkspaceHold(workspaceIsolationKey(row.real_path))
        )
          return false;

        return releaseWorkspaceInDb(db, id, releasedAt);
      });
    },
  };
}
