import type { TerminalCause } from "@/lib/domain-events/taxonomy";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { InjectedMemoryBlockView } from "@/components/brain/injected-memory-disclosure";
import type { WorkbenchLifecycleActionId } from "@/lib/workbench-lifecycle/policy";
import type { WorkbenchRunStatus } from "@/lib/workbench-lifecycle/policy";
import type { HitlAnswerState } from "@/lib/hitl-response-contract";
import type { QuickReply } from "@/lib/run-transcript/transcript";
import type { TranscriptStructuredAsk } from "@/lib/runs/structured-ask-transcript";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { deriveWorkbenchLifecycleActions } from "@/lib/workbench-lifecycle/policy";
import {
  resolveHitlErrorMessage,
  type HitlErrorMessage,
} from "@/lib/ui-error-message";

// Client-safe scratch-detail shapes + pure status helpers shared by the
// scratch conversation, composer, and permission-panel components (M35 T3.2).
// No server-only imports — this module is consumed by client components.

export function requestUuid(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // getRandomValues is available on self-hosted HTTP origins as well as HTTPS.
  const bytes = crypto.getRandomValues(new Uint8Array(16));

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export type ScratchDialogStatus =
  | "Starting"
  | "WaitingForUser"
  | "Running"
  | "NeedsInput"
  | "Review"
  | "Crashed"
  | "Done"
  | "Abandoned";

export type ScratchPreCreateStage =
  | "pending_workspace"
  | "pending_inputs"
  | "ready_for_create"
  | "claimed_for_create"
  | "create_issued"
  | "blocked";

export type ScratchStartupStage =
  | "preparing_workspace"
  | "publishing_attachments"
  | "waiting_for_slot"
  | "starting_session"
  | "blocked";

export type AttachmentKind = "issue_url" | "file_path" | "text_note";
export type StoredAttachmentKind = AttachmentKind | "uploaded_file";

export type ScratchMessage = {
  id: string;
  runId: string;
  sequence: number;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  createdAt: string;
  canBranch?: true;
  structuredAsk?: TranscriptStructuredAsk;
  // ADR-182: how a user row reached the agent (null on older and non-user rows).
  delivery?: ScratchMessageDelivery | null;
  injectedMemory?: InjectedMemoryBlockView | null;
};

export type ScratchMessageDelivery = "queued" | "prompted" | "steered";

export type ScratchAttachment = {
  id: string;
  runId: string;
  messageId: string | null;
  kind: StoredAttachmentKind;
  label: string | null;
  value: string;
  fileName: string | null;
  mimeType: string | null;
  byteSize: number | null;
  sha256: string | null;
  artifactRef: string | null;
  livePreviewCapture?: { viewport: { width: number; height: number } };
};

export type HitlOption = {
  optionId: string;
  label: string;
};

export type ScratchDetail = {
  structuredAskViewer?: { userId: string; canAct: boolean };
  context?: import("@/lib/runs/context-snapshot").ContextSnapshot;
  run: {
    id: string;
    projectId: string | null;
    projectSlug: string | null;
    capabilityAgent: AdapterId | null;
    runnerSnapshot: { capabilityAgent: AdapterId } | null;
    status: WorkbenchRunStatus;
    currentStepId: string | null;
    startedAt: string;
    endedAt: string | null;
    createdByUserId?: string | null;
    createdByDisplayName: string | null;
    isOwn?: boolean;
    authorName?: string | null;
    authorInitials?: string | null;
  };
  scratch: {
    name: string | null;
    workMode: "auto" | "plan_first" | "manual_approval";
    reasoningEffort: "low" | "high" | "extra" | "ultra";
    planMode: "off" | "plan-first";
    linkedTaskId?: string | null;
    linkedIssueUrl: string | null;
    visibility?: ScratchVisibility;
    visibilityChangedAt?: string | null;
    visibilityChangedBy?: string | null;
    baseBranch: string;
    baseCommit: string;
    targetBranch: string | null;
    dialogStatus: ScratchDialogStatus;
    preCreateStage?: ScratchPreCreateStage | null;
    errorCode: string | null;
    errorMessage: string | null;
    // ADR-183 D-M3s: set while the execution host's outbox pressure paused
    // the dialog's last turn; ADR-184 amendment 2026-09-28: set when the last
    // turn's prompt was quarantined with no terminal evidence.
    errorMetadata?: {
      cause?: "host_pressure";
      reason?:
        | "prompt_terminal_conflict"
        | "scratch_dispatch_unknown"
        | import("../../../runtime/acp-context-failure").AcpContextFailureReason;
      causeCode?: string;
    } | null;
  };
  workspace: {
    id?: string;
    branch: string;
    removedAt: string | null;
  } | null;
  messages: ScratchMessage[];
  messagePage?: {
    nextBeforeSequence: number | null;
    nextAfterSequence: number | null;
    latestClearSequence: number | null;
    quickReplies: QuickReply[];
    activeAsk: ScratchMessage | null;
  };
  attachments: ScratchAttachment[];
  pendingHitl: {
    hitlRequestId: string;
    kind: "permission" | "form" | "human";
    prompt: string;
    schema: unknown;
    options: HitlOption[];
    answerState: "open" | "answer_stored";
    storedResponse:
      { optionId: string } | { response: unknown; confidence?: number } | null;
  } | null;
  // B6: why a Failed | Crashed | Abandoned dialog's run ended. A project-less
  // assistant run emits no event, so its fallback is the dialog's own code.
  terminalCause: TerminalCause | null;
  capabilityProfile: {
    selectedMcpIds: string[];
    selectedSkillIds: string[];
    selectedRuleIds: string[];
    restrictions: Record<string, unknown>;
    downgradeNotes: Record<string, unknown> | null;
  } | null;
};

export type ComposerAttachment = {
  kind: AttachmentKind;
  label: string;
  value: string;
};

export type ApiError = {
  code?: string;
  message?: string;
  reason?: string;
  details?: {
    reason?: string;
    causeCode?: string;
    status?: string;
    next?: string;
  };
};

export const SCRATCH_ERROR_REASON_KEYS: Readonly<Record<string, string>> = {
  workspace_protocol_unsupported: "errors.workspace_protocol_unsupported",
  multi_window_upload_unsupported: "errors.multi_window_upload_unsupported",
  workspace_file_ref_unsupported: "errors.workspace_protocol_unsupported",
  data_plane_unsupported: "errors.data_plane_unsupported",
  runner_unqualified: "errors.runner_unqualified",
  launch_runner_readiness_required: "errors.runner_unqualified",
  file_limit_exceeded: "errors.file_limit_exceeded",
  payload_too_large: "errors.payload_too_large",
  json_body_too_large: "errors.payload_too_large",
  knowledge_body_too_large: "errors.payload_too_large",
  invalid_media: "errors.invalid_media",
  decoder_busy: "errors.decoder_busy",
  invalid_file_reference: "errors.invalid_file_reference",
  transfer_interrupted: "errors.transfer_interrupted",
  pending_recovery: "errors.pending_recovery",
  addressed_stop_pending: "errors.addressed_stop_pending",
  unsafe_to_retry: "errors.unsafe_to_retry",
  workspace_input_changed: "errors.workspace_input_changed",
  launch_workspace_changed: "errors.launch_workspace_changed",
  request_id_conflict: "errors.request_id_conflict",
  launch_key_conflict: "errors.launch_key_conflict",
  capacity_exhausted: "errors.capacity_exhausted",
  launch_execution_host_capacity: "errors.capacity_exhausted",
  host_pressured: "errors.host_pressured",
  host_unavailable: "errors.host_unavailable",
  launch_execution_host_unavailable: "errors.host_unavailable",
  launch_execution_host_draining: "errors.host_unavailable",
  project_binding_required: "errors.host_unavailable",
  facade_web_unreachable: "errors.host_unavailable",
  evidence_stale_or_missing: "errors.evidence_stale_or_missing",
  outbound_lease_inactive: "errors.outbound_lease_inactive",
  host_ineligible: "errors.host_ineligible",
  invalid_placement: "errors.invalid_placement",
  launch_interactive_origin_required:
    "errors.launch_interactive_origin_required",
  context_exhausted: "errors.context_exhausted",
  busy: "errors.busy",
  validation_error: "errors.validation_error",
  answer_media_delivery_unavailable: "errors.answer_media_delivery_unavailable",
  sender_grant_revoked: "errors.sender_grant_revoked",
  run_unavailable: "errors.run_unavailable",
  linked_task_requires_project_visibility:
    "errors.linked_task_requires_project_visibility",
  private_scratch_managed_branch: "errors.private_scratch_managed_branch",
  project_git_source_unavailable: "errors.project_git_source_unavailable",
};

export function errorText(payload: ApiError | null): string {
  const reason = payload?.details?.reason ?? payload?.reason;

  if (reason && Object.hasOwn(SCRATCH_ERROR_REASON_KEYS, reason)) {
    return SCRATCH_ERROR_REASON_KEYS[reason]!;
  }

  return "errorGeneric";
}

export function pendingStartupStage(args: {
  runStatus: string | null | undefined;
  dialogStatus: ScratchDialogStatus;
  preCreateStage?: ScratchPreCreateStage | null;
  errorCode?: string | null;
}): ScratchStartupStage | null {
  const isPreSessionPending =
    args.runStatus === "Pending" ||
    args.preCreateStage === "pending_workspace" ||
    args.preCreateStage === "pending_inputs" ||
    args.preCreateStage === "ready_for_create" ||
    args.preCreateStage === "claimed_for_create";

  if (!isPreSessionPending && args.dialogStatus !== "Starting") {
    return null;
  }

  if (args.preCreateStage === "blocked" || Boolean(args.errorCode)) {
    return "blocked";
  }

  if (args.preCreateStage === "pending_workspace") {
    return "preparing_workspace";
  }
  if (args.preCreateStage === "pending_inputs") {
    return "publishing_attachments";
  }
  if (
    args.preCreateStage === "ready_for_create" ||
    args.preCreateStage === "claimed_for_create"
  ) {
    return "waiting_for_slot";
  }

  return "starting_session";
}

/** Notes and issue links are history metadata. Only file references produce prompt blocks. */
export function hasScratchFileReference(attachments: unknown): boolean {
  return (
    Array.isArray(attachments) &&
    attachments.some(
      (attachment) =>
        attachment?.kind === "file_path" &&
        typeof attachment.value === "string" &&
        attachment.value.trim().length > 0,
    )
  );
}

/**
 * Stable draft fingerprint for files so React re-renders or copied arrays with
 * identical files preserve the same `requestId` / `launchKey`, while any edit
 * to file selection, size, type, or order rotates the key cleanly.
 */
export function stableScratchFilesFingerprint(files: readonly File[]): string {
  if (files.length === 0) return "";

  return JSON.stringify(
    files.map((file) => [file.name, file.size, file.type, file.lastModified]),
  );
}

// ADR-175 2026-09-26: a Recover refused because the run is not `Crashed` names
// what the operator can do instead, by the run status the route observed.
export function recoverErrorText(payload: ApiError | null): string {
  if (
    payload?.code !== "CONFLICT" ||
    payload.details?.reason !== "scratch_not_recoverable"
  ) {
    if (payload?.code === "CONFLICT" && payload.details?.reason === "busy") {
      return "errorGeneric";
    }

    return errorText(payload);
  }
  if (payload.details.status === "Failed") return "recoverRefused.Failed";
  if (payload.details.status === "NeedsInputIdle")
    return "recoverRefused.NeedsInputIdle";

  return "recoverRefused.Live";
}

export function hitlErrorText(
  payload: ApiError | null,
  answerState: HitlAnswerState,
): HitlErrorMessage {
  return resolveHitlErrorMessage({
    code: payload?.code,
    details: payload?.details,
    surface: "scratch",
    answerState,
  });
}

export function canSend(status: ScratchDialogStatus): boolean {
  return status === "WaitingForUser";
}

// ADR-182 D-D1: a project scratch dialog accepts a message while a turn runs —
// the server steers it into that turn or queues it.
export function canSendWhileBusy(status: ScratchDialogStatus): boolean {
  return status === "Running";
}

// ADR-182: a queued message waits for the dialog's next turn. A dialog that
// ended — other than a crash Recover can resume — will never send it; a
// `Crashed` dialog under a `Failed` run is a budget stop Recover refuses.
export function queuedMessageUnsendable(
  status: ScratchDialogStatus,
  runStatus: string | null | undefined,
): boolean {
  return (
    status === "Review" ||
    status === "Done" ||
    status === "Abandoned" ||
    runStatus === "Failed"
  );
}

// A crashed run can be resumed by typing a message (routes Send to /recover,
// which respawns + resumes via session/resume). Recover is a CAS on the RUN's
// `Crashed` as well as the dialog's (ADR-175 2026-09-26). Attachments/files
// stay message-only.
export function canRecover(
  status: ScratchDialogStatus,
  runStatus: string | null | undefined,
): boolean {
  return status === "Crashed" && runStatus === "Crashed";
}

export function canCompose(
  status: ScratchDialogStatus,
  runStatus: string | null | undefined,
): boolean {
  return canSend(status) || canRecover(status, runStatus);
}

export function lifecycleActionsForScratchDetail(
  detail: ScratchDetail,
): WorkbenchLifecycleActionId[] {
  return deriveWorkbenchLifecycleActions({
    runKind: "scratch",
    runStatus: detail.run.status,
    scratchDialogStatus: detail.scratch.dialogStatus,
    scratchPreCreateStage: detail.scratch.preCreateStage ?? null,
    hasWorkspace: detail.workspace !== null,
    workspaceRemoved: detail.workspace?.removedAt !== null,
    workspaceArchived: false,
    // ADR-160: a scratch run can never hold a rework claim (flow-only).
    claimOwnerUserId: null,
    viewerUserId: null,
  })
    .filter((action) => action.enabled)
    .map((action) => action.id);
}

export function attachmentSummary(attachment: ScratchAttachment): string {
  if (attachment.kind === "uploaded_file") {
    const hash = attachment.sha256 ? attachment.sha256.slice(0, 10) : "";

    return `${attachment.fileName ?? attachment.label ?? "file"} · ${
      attachment.mimeType ?? "application/octet-stream"
    } · ${attachment.byteSize ?? 0} bytes${hash ? ` · ${hash}` : ""}`;
  }

  return attachment.label
    ? `${attachment.label}: ${attachment.value}`
    : attachment.value;
}
