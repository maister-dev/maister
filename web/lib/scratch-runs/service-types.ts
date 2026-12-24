import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { AmbientMemoryBundle } from "@/lib/brain/ambient-context";
import type { CapabilityAgent } from "@/lib/config.schema";
import type {
  RunStatus,
  ScratchDialogStatus,
  ScratchPlanMode,
  ScratchReasoningEffort,
  ScratchWorkMode,
} from "@/lib/db/schema";
import type { resolveRunner } from "@/lib/acp-runners/resolve";
import type { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import type {
  BoundClient,
  ExecutionHosts,
  HostAdminClient,
  PromptStopReason,
} from "@/lib/execution-host";
import type { ScratchExecution } from "./events";
import type { ScratchWorkspaceTarget } from "./prompt-assembly";
import type { ScratchUploadedFileInput } from "@/lib/scratch-runs/types";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { FlowAssistantFocus } from "@/lib/studio/flow-assistant/context";
import type {
  FlowActionResultPayload,
  FlowAssistantIntent,
} from "@/lib/studio/flow-assistant/protocol";

import { createHash, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { localPackages, runs, scratchRuns, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import {
  deterministicRuntimeObjectId,
  publishRuntimeObject,
} from "@/lib/execution-host/runtime-objects";
import {
  metadataAttachmentRow,
  safeUploadFileName,
  scratchUploadLogicalName,
  uploadedFileMetadata,
} from "@/lib/scratch-runs/attachments";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import { runStatusForDialogStatus } from "@/lib/scratch-runs/state";
import {
  planModeToWorkMode,
  workModeToPlanMode,
} from "@/lib/scratch-runs/launch";

export { assertLocalPackageAssistantActor };

export const log = pino({
  name: "scratch-service",
  level: process.env.LOG_LEVEL ?? "info",
});

export const SCRATCH_ACTIVE_STATUSES: readonly RunStatus[] = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
];

export const TERMINAL_SCRATCH_STATUSES: readonly ScratchDialogStatus[] = [
  "Review",
  "Crashed",
  "Done",
  "Abandoned",
];

export const QUEUED_DISPATCH_LOCK_SEED = 297311;

export type ScratchBoundaryDb = {
  select: (...args: never[]) => unknown;
  update: (...args: never[]) => unknown;
  transaction: <T>(fn: (tx: never) => Promise<T>) => Promise<T>;
};

export type ScratchDb =
  ExecutionDb | NodePgDatabase<Record<string, never>> | ScratchBoundaryDb;

export function asExecutionDb(db?: ScratchDb): ExecutionDb {
  return (db ?? getDb()) as ExecutionDb;
}

export type ScratchResolvedRunner = {
  resolution: ReturnType<typeof resolveRunner>;
  executor: {
    id: string;
    agent: CapabilityAgent;
    model: string;
    executorRefId: string;
    env: null;
  };
};

export type ScratchRunResponse = {
  runId: string;
  dialogUrl: string;
  actionResult?: FlowActionResultPayload | null;
  status: {
    runId: string;
    projectId: string;
    name: string | null;
    runStatus: RunStatus;
    dialogStatus: ScratchDialogStatus;
    branchName: string;
    baseBranch: string;
    baseCommit: string;
    targetBranch: string | null;
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
    visibility: ScratchVisibility;
  };
};

export type ScratchMessageDelivery = "prompted" | "steered" | "queued";

export type ScratchMessageResponse = {
  ok: true;
  messageId: string;
  sequence: number;
  dialogStatus: ScratchDialogStatus;
  // ADR-182: present on the prompt arm only; a steered or queued message
  // answers at acceptance, before any turn ends.
  stopReason?: PromptStopReason;
  delivery?: ScratchMessageDelivery;
  actionResult?: FlowActionResultPayload | null;
};

export type LocalPackageAssistantLaunchInput = {
  localPackageId: string;
  sessionId: string;
  prompt: string;
  runnerId?: string;
  intent?: FlowAssistantIntent;
  focus?: FlowAssistantFocus;
  workMode?: ScratchWorkMode;
  reasoningEffort?: ScratchReasoningEffort;
  planMode?: ScratchPlanMode;
};

export type LocalPackageAssistantMessageInput = {
  localPackageId: string;
  sessionId: string;
  content: string;
  intent?: FlowAssistantIntent;
  focus?: FlowAssistantFocus;
};

export type LocalPackageAssistantRunnerOption = {
  id: string;
  label: string;
  adapter: CapabilityAgent;
  model: string | null;
  isDefault: boolean;
};

export type StopScratchWorkbenchResult = {
  runId: string;
  dialogStatus: ScratchDialogStatus;
  runStatus: RunStatus;
  supervisorStopped: boolean;
  workspaceActive: boolean;
  stopped: boolean;
};

export type ScratchCommandIssued = (
  tx: ExecutionDb,
  commandId: string,
) => Promise<void>;

export type ScratchAdmission = (tx: ExecutionDb) => Promise<void>;

export type InterruptScratchRunResult = {
  runId: string;
  cancelled: boolean;
  dialogStatus: ScratchDialogStatus;
};

// ADR-097 / ADR-245: discriminate Web-local workspaces (non-null local paths)
// from host-owned supervisor workspaces (`worktreePath: null`, `parentRepoPath: null`).
export type ScratchWorkspaceLike = ScratchWorkspaceTarget;

export type ScratchAmbientLoadResult = {
  userId: string | null;
  bundle: AmbientMemoryBundle | null;
};

export function launchResponse(args: {
  runId: string;
  projectId: string;
  name: string | null;
  runStatus: RunStatus;
  dialogStatus: ScratchDialogStatus;
  branchName: string;
  baseBranch: string;
  baseCommit: string;
  targetBranch: string | null;
  workMode: ScratchWorkMode;
  reasoningEffort: ScratchReasoningEffort;
  planMode: ScratchPlanMode;
  visibility: ScratchVisibility;
  actionResult?: FlowActionResultPayload | null;
}): ScratchRunResponse {
  const response: ScratchRunResponse = {
    runId: args.runId,
    dialogUrl: `/scratch-runs/${args.runId}`,
    status: {
      runId: args.runId,
      projectId: args.projectId,
      name: args.name,
      runStatus: args.runStatus,
      dialogStatus: args.dialogStatus,
      branchName: args.branchName,
      baseBranch: args.baseBranch,
      baseCommit: args.baseCommit,
      targetBranch: args.targetBranch,
      workMode: args.workMode,
      reasoningEffort: args.reasoningEffort,
      planMode: args.planMode,
      visibility: args.visibility,
    },
  };

  if (args.actionResult !== undefined) {
    response.actionResult = args.actionResult;
  }

  return response;
}

export function buildScratchLaunchResponse(args: {
  runId: string;
  projectId: string;
  name: string | null;
  runStatus?: RunStatus;
  dialogStatus: ScratchDialogStatus;
  branchName: string;
  baseBranch: string;
  baseCommit: string;
  targetBranch?: string | null;
  policy: ReturnType<typeof scratchPolicy>;
  visibility: ScratchVisibility;
  actionResult?: FlowActionResultPayload | null;
}): ScratchRunResponse {
  return launchResponse({
    runId: args.runId,
    projectId: args.projectId,
    name: args.name,
    runStatus: args.runStatus ?? runStatusForDialogStatus(args.dialogStatus),
    dialogStatus: args.dialogStatus,
    branchName: args.branchName,
    baseBranch: args.baseBranch,
    baseCommit: args.baseCommit,
    targetBranch:
      args.targetBranch !== undefined ? args.targetBranch : args.baseBranch,
    workMode: args.policy.workMode,
    reasoningEffort: args.policy.reasoningEffort,
    planMode: args.policy.planMode,
    visibility: args.visibility,
    actionResult: args.actionResult,
  });
}

export function messageResponse(args: {
  messageId: string;
  sequence: number;
  dialogStatus: ScratchDialogStatus;
  stopReason?: PromptStopReason;
  delivery?: ScratchMessageDelivery;
  actionResult?: FlowActionResultPayload | null;
}): ScratchMessageResponse {
  const response: ScratchMessageResponse = {
    ok: true,
    messageId: args.messageId,
    sequence: args.sequence,
    dialogStatus: args.dialogStatus,
  };

  if (args.stopReason !== undefined) response.stopReason = args.stopReason;
  if (args.delivery !== undefined) response.delivery = args.delivery;

  if (args.actionResult !== undefined) {
    response.actionResult = args.actionResult;
  }

  return response;
}

export function scratchPolicy(body: {
  workMode?: ScratchWorkMode;
  planMode?: ScratchPlanMode;
  reasoningEffort?: ScratchReasoningEffort;
}): {
  workMode: ScratchWorkMode;
  reasoningEffort: ScratchReasoningEffort;
  planMode: ScratchPlanMode;
} {
  const workMode = body.workMode ?? planModeToWorkMode(body.planMode ?? "off");
  const reasoningEffort = body.reasoningEffort ?? "high";

  return {
    workMode,
    reasoningEffort,
    planMode: workModeToPlanMode(workMode),
  };
}

export function downgradeNotes(
  profile: ReturnType<typeof resolveCapabilityProfile>,
): Record<string, unknown> | null {
  if (profile.downgraded.length === 0) return null;

  return {
    downgraded: profile.downgraded.map((entry) => ({
      kind: entry.kind,
      capabilityRefId: entry.capabilityRefId,
      reason: entry.reason,
    })),
  };
}

export function storedAttachmentValues(args: {
  metadataAttachments: ReturnType<typeof metadataAttachmentRow>[];
  uploadedAttachments: ReturnType<typeof uploadedFileMetadata>[];
  runId: string;
  messageId: string | null;
  ordinalOffset?: number;
}) {
  const offset = args.ordinalOffset ?? 0;

  return [...args.metadataAttachments, ...args.uploadedAttachments].map(
    (attachment, index) => ({
      id: randomUUID(),
      runId: args.runId,
      messageId: args.messageId,
      ordinal: attachment.ordinal ?? offset + index,
      runtimeObjectId:
        attachment.kind === "uploaded_file"
          ? (attachment.runtimeObjectId ?? attachment.value)
          : null,
      kind: attachment.kind,
      label: attachment.label,
      value: attachment.value,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      byteSize: attachment.byteSize,
      sha256: attachment.sha256,
      storagePath: attachment.storagePath,
      sourceProvenance: attachment.sourceProvenance ?? null,
    }),
  );
}

export function uploadedObjectIds(
  attachments: ReturnType<typeof storedAttachmentValues>,
): string[] {
  return attachments
    .filter((attachment) => attachment.kind === "uploaded_file")
    .map((attachment) => attachment.value);
}

export async function storeUploadedFiles(args: {
  client: BoundClient;
  runId: string;
  messageId: string | null;
  scope: string;
  files: readonly ScratchUploadedFileInput[];
}): Promise<ReturnType<typeof uploadedFileMetadata>[]> {
  if (args.files.length === 0) return [];

  const safeNames = new Set<string>();

  for (const file of args.files) {
    const fileName = safeUploadFileName(file.fileName);

    if (safeNames.has(fileName)) {
      throw new MaisterError(
        "PRECONDITION",
        "Duplicate upload filename in turn",
        { details: { reason: "invalid_file_reference" } },
      );
    }
    if (file.byteSize !== file.bytes.byteLength) {
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded file byte size does not match content",
        { details: { reason: "file_limit_exceeded" } },
      );
    }
    safeNames.add(fileName);
  }

  const attachments: ReturnType<typeof uploadedFileMetadata>[] = [];

  for (let index = 0; index < args.files.length; index++) {
    const source = args.files[index]!;
    const fileName = safeUploadFileName(source.fileName);
    const sha256 = createHash("sha256").update(source.bytes).digest("hex");

    try {
      const published = await publishRuntimeObject({
        client: args.client,
        objectId: deterministicRuntimeObjectId({
          runId: args.runId,
          sourceKey: `scratch-upload:${args.scope}:${fileName}`,
          sha256,
        }),
        kind: "attachment",
        logicalName: scratchUploadLogicalName({
          scope: args.scope,
          fileName,
        }),
        mimeType: source.mimeType || "application/octet-stream",
        retentionClass: "run",
        bytes: source.bytes,
        allowScratchUploadPrefix: true,
      });
      const attachment = uploadedFileMetadata({
        file: source,
        objectId: published.objectId,
      });

      attachments.push(attachment);
      log.info(
        {
          runId: args.runId,
          messageId: args.messageId,
          ordinal: index,
          byteSize: attachment.byteSize,
          objectId: published.objectId,
        },
        "scratch upload published",
      );
    } catch (err) {
      await Promise.all(
        attachments.map(async (attachment) => {
          try {
            await args.client.deleteRuntimeObject({
              objectId: attachment.value,
              generation: 1,
            });
          } catch (cleanupError) {
            log.warn(
              {
                runId: args.runId,
                messageId: args.messageId,
                objectId: attachment.value,
                code: isMaisterError(cleanupError)
                  ? cleanupError.code
                  : "CRASH",
              },
              "scratch upload compensation failed",
            );
          }
        }),
      );
      log.error(
        {
          runId: args.runId,
          messageId: args.messageId,
          ordinal: index,
          code: isMaisterError(err) ? err.code : "EXECUTOR_UNAVAILABLE",
        },
        "scratch upload publish failed",
      );
      if (isMaisterError(err)) throw err;
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Failed to publish uploaded attachment",
        { details: { reason: "transfer_interrupted" } },
      );
    }
  }

  return attachments;
}

export async function loadScratchRows(db: ExecutionDb, runId: string) {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }
  if (run.runKind !== "scratch") {
    throw new MaisterError("PRECONDITION", `run is not scratch: ${runId}`);
  }

  const [scratchRows, workspaceRows] = await Promise.all([
    db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    db.select().from(workspaces).where(eq(workspaces.runId, runId)),
  ]);
  const scratch = scratchRows[0];

  if (!scratch) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${runId}`,
    );
  }

  let workspace: ScratchWorkspaceLike;
  const row = workspaceRows[0];

  if (row) {
    if (row.ownershipKind === "host_owned") {
      workspace = {
        ownershipKind: "host_owned",
        worktreePath: null,
        parentRepoPath: null,
        executionHostId: row.executionHostId ?? null,
        executionWorkspaceId: row.executionWorkspaceId ?? null,
        workspaceGeneration: row.workspaceGeneration ?? null,
        removedAt: row.removedAt,
      };
    } else {
      if (!row.worktreePath || !row.parentRepoPath) {
        throw new MaisterError(
          "PRECONDITION",
          `local workspace is missing required paths: ${runId}`,
        );
      }
      workspace = {
        ownershipKind: "local",
        worktreePath: row.worktreePath,
        parentRepoPath: row.parentRepoPath,
        removedAt: row.removedAt,
      };
    }
  } else if (run.localPackageId) {
    const pkgRows = await db
      .select()
      .from(localPackages)
      .where(eq(localPackages.id, run.localPackageId));
    const pkg = pkgRows[0];

    if (!pkg) {
      throw new MaisterError(
        "PRECONDITION",
        `local package not found for assistant run: ${runId}`,
      );
    }

    workspace = {
      ownershipKind: "local",
      worktreePath: pkg.workingDir,
      parentRepoPath: pkg.workingDir,
      removedAt: null,
    };
  } else {
    throw new MaisterError("PRECONDITION", `workspace not found: ${runId}`);
  }

  return {
    run,
    scratch,
    workspace,
    workspaceId: workspaceRows[0]?.id ?? null,
  };
}

export async function scratchExecution(
  db: ExecutionDb,
  runId: string,
  hosts?: ExecutionHosts,
): Promise<{ client: BoundClient; admin: HostAdminClient }> {
  return (hosts ?? createExecutionHosts({ db })).executionFor(runId);
}

export async function deleteScratchSupervisorSessionIfLive(
  sessionId: string,
  runId: string,
  hosts?: ExecutionHosts,
  dbInput?: ScratchDb,
  assertCommit?: ScratchAdmission,
  onIssued?: ScratchCommandIssued,
): Promise<boolean> {
  const db = asExecutionDb(dbInput);
  // A `session.delete` is a teardown kind: it binds the run's newest
  // assignment even when that incarnation is already released.
  const client = await (hosts ?? createExecutionHosts({ db })).forRun(runId, {
    teardown: true,
  });

  try {
    const { outcome } = await client.deleteSession(
      sessionId,
      assertCommit ? { assertCommit, onIssued } : undefined,
    );

    if (outcome === "gone") {
      log.info(
        { runId, sessionId },
        "scratch stop treated missing supervisor session as already stopped",
      );

      return false;
    }

    return true;
  } catch (err) {
    // ADR-166 E-EH-11: a newer driver generation owns the session — the run,
    // its dialog and its assignment are that driver's; the stop is refused.
    if (isFencedError(err)) {
      log.warn({ runId, sessionId }, "driver-yielded");
    }

    throw err;
  }
}

export type { ScratchExecution };
