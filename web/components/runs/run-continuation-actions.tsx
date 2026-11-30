"use client";

import type { ReworkClaimOriginStatus } from "@/lib/flows/graph/attempt-decisions";
import type {
  CompleteNodePreflightReason,
  FailedReworkReturnMode,
  ReworkClaimDisabledReasonCode,
} from "@/lib/runs/rework-claim";
import type { ReactElement } from "react";

import {
  ArrowTopRightOnSquareIcon,
  ArrowUturnLeftIcon,
  CheckIcon,
  ClipboardDocumentIcon,
  ExclamationTriangleIcon,
  HandRaisedIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { CheckoutContext } from "@/components/runs/checkout-context";
import { readApiError } from "@/lib/api-error";

// ADR-160: the copyable remediation a non-fast-forward refusal carries. The
// server owns every value here — the client only renders it.
export type ReworkNonFastForwardDetails = {
  command: string;
  localSha: string;
  remoteSha: string;
  aheadBy: number;
  behindBy: number;
  instructions: string[];
};

export type ReworkGitSourceRef = {
  remote: string;
  branch: string;
};

export interface RunContinuationActionsProps {
  runId: string;
  // Server-owned availability (never re-derived here).
  reworkClaimAvailable: boolean;
  disabledReason: string | null;
  disabledReasonCode?: ReworkClaimDisabledReasonCode | null;
  reentryNodeId: string | null;
  // ADR-228: Failed/Crashed origin, anchor node, mode matrix & Git sources.
  originStatus?: ReworkClaimOriginStatus | null;
  anchorNodeId?: string | null;
  anchorNodeType?: string | null;
  allowedReturnModes?: FailedReworkReturnMode[];
  defaultReturnMode?: FailedReworkReturnMode | null;
  completeNodeDisabledReason?: CompleteNodePreflightReason | null;
  publishedSource?: ReworkGitSourceRef | null;
  handoffSource?: ReworkGitSourceRef | null;
  gitPanelPublishHref?: string | null;
  gitPanelTreeHref?: string | null;
  // Non-null while a rework claim is open.
  claimOwnerUserId: string | null;
  viewerUserId: string | null;
  // The REAL path (clipboard target); `displayWorktreePath` is the abbreviated
  // form rendered in the field. See CheckoutContext for why they are separate.
  worktreePath: string;
  displayWorktreePath?: string;
  branch: string;
  canAct: boolean;
}

type Action = "claim" | "return" | "release";

export type ReworkClassifiedError =
  | { kind: "non_fast_forward"; details: ReworkNonFastForwardDetails }
  | { kind: "empty_commits_confirmation"; claimHeadSha: string | null }
  | {
      kind: "typed_reason";
      reason: string;
      path?: string;
      artifactId?: string;
    }
  | { kind: "generic" };

const DISABLED_REASON_KEY: Record<ReworkClaimDisabledReasonCode, string> = {
  ineligible_status: "disabledIneligibleStatus",
  non_flow_run: "disabledNonFlowRun",
  company_flow_run: "disabledCompanyFlowRun",
  agent_kind_run: "disabledAgentKindRun",
  orchestrator_child: "disabledOrchestratorChild",
  shared_tree: "disabledSharedTree",
  launched_lineage: "disabledLaunchedLineage",
  specialist_linked: "disabledSpecialistLinked",
  project_archived: "disabledProjectArchived",
  workspace_missing: "disabledWorkspaceMissing",
  workspace_removed: "disabledWorkspaceRemoved",
  workspace_archived: "disabledWorkspaceArchived",
  workspace_host_owned: "disabledWorkspaceHostOwned",
  workspace_path_missing: "disabledWorkspacePathMissing",
  workspace_busy: "errorWorkspaceBusy",
  no_failed_anchor_attempt: "errorNoFailedAnchorAttempt",
  unsupported_anchor_node_type: "errorUnsupportedAnchorNodeType",
  no_reentry_resolved: "disabledNoReentryResolved",
  manifest_unavailable: "disabledManifestUnavailable",
  ineligible_other: "disabledIneligibleOther",
};

function isNonFastForward(
  value: unknown,
): value is ReworkNonFastForwardDetails {
  if (typeof value !== "object" || value === null) return false;
  const d = value as Record<string, unknown>;

  return (
    typeof d.command === "string" &&
    typeof d.localSha === "string" &&
    typeof d.remoteSha === "string" &&
    Array.isArray(d.instructions)
  );
}

/**
 * Pure request-body builder for `POST /api/runs/[runId]/rework-claim/return`.
 * Keeps `Review` claims free of `mode`/`allowEmptyCommits` and emits trimmed
 * `summary` / `source` only when applicable.
 */
export function buildReworkReturnPayload(args: {
  originStatus?: ReworkClaimOriginStatus | null;
  mode?: FailedReworkReturnMode | null;
  sourceKind?: "published" | "handoff";
  handoffRemote?: string | null;
  summary?: string;
  allowEmptyCommits?: boolean;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const isFailedOrCrashed =
    args.originStatus === "Failed" || args.originStatus === "Crashed";

  if (isFailedOrCrashed && args.mode) {
    payload.mode = args.mode;
  }

  if (args.sourceKind === "handoff") {
    payload.source = args.handoffRemote
      ? { kind: "handoff", remote: args.handoffRemote }
      : { kind: "handoff" };
  }

  const trimmedSummary = (args.summary ?? "").trim();

  if (trimmedSummary.length > 0) {
    payload.summary = trimmedSummary;
  }

  if (isFailedOrCrashed && args.allowEmptyCommits === true) {
    payload.allowEmptyCommits = true;
  }

  return payload;
}

/**
 * Pure classifier for server API error responses — branches strictly on
 * `code` and `details.reason`, never matching prose messages.
 */
export function classifyReworkApiError(body: unknown): ReworkClassifiedError {
  if (typeof body !== "object" || body === null) {
    return { kind: "generic" };
  }

  const record = body as { code?: unknown; details?: unknown };
  const details = record.details;

  if (isNonFastForward(details)) {
    return { kind: "non_fast_forward", details };
  }

  if (typeof details === "object" && details !== null) {
    const d = details as Record<string, unknown>;
    const reason = typeof d.reason === "string" ? d.reason : null;

    if (
      record.code === "CONFLICT" &&
      reason === "empty_commits_confirmation_required"
    ) {
      return {
        kind: "empty_commits_confirmation",
        claimHeadSha:
          typeof d.claimHeadSha === "string" ? d.claimHeadSha : null,
      };
    }

    if (reason !== null) {
      return {
        kind: "typed_reason",
        reason,
        path: typeof d.path === "string" ? d.path : undefined,
        artifactId: typeof d.artifactId === "string" ? d.artifactId : undefined,
      };
    }
  }

  return { kind: "generic" };
}

export function RunContinuationActions({
  runId,
  reworkClaimAvailable,
  disabledReason,
  disabledReasonCode = null,
  reentryNodeId,
  originStatus = null,
  anchorNodeId = null,
  anchorNodeType = null,
  allowedReturnModes = [],
  defaultReturnMode = null,
  completeNodeDisabledReason = null,
  publishedSource = null,
  handoffSource = null,
  gitPanelPublishHref = null,
  gitPanelTreeHref = null,
  claimOwnerUserId,
  viewerUserId,
  worktreePath,
  displayWorktreePath,
  branch,
  canAct,
}: RunContinuationActionsProps): ReactElement {
  const t = useTranslations("runContinuation");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const feedback = useFeedback();
  const [pending, startTransition] = useTransition();
  const [activeAction, setActiveAction] = useState<Action | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonFf, setNonFf] = useState<ReworkNonFastForwardDetails | null>(null);
  const [confirmEmptyCommits, setConfirmEmptyCommits] = useState(false);
  const [releaseDialogOpen, setReleaseDialogOpen] = useState(false);
  const canCompleteNode =
    allowedReturnModes.includes("complete_node") &&
    completeNodeDisabledReason === null;
  const resolvedDefaultMode: FailedReworkReturnMode =
    defaultReturnMode ?? (canCompleteNode ? "complete_node" : "restart_node");
  const [selectedMode, setSelectedMode] =
    useState<FailedReworkReturnMode>(resolvedDefaultMode);
  const [sourceKind, setSourceKind] = useState<"published" | "handoff">(
    "published",
  );
  const [summary, setSummary] = useState("");

  useEffect(() => {
    setSelectedMode(resolvedDefaultMode);
    setConfirmEmptyCommits(false);
  }, [resolvedDefaultMode, canCompleteNode, claimOwnerUserId]);

  const busy = activeAction !== null;
  const claimed = claimOwnerUserId !== null;
  const isOwner = claimed && claimOwnerUserId === viewerUserId;
  const disabled = busy || pending || !canAct;
  const isFailedOrCrashed =
    originStatus === "Failed" || originStatus === "Crashed";

  function localizeOriginStatus(
    status: ReworkClaimOriginStatus | null,
  ): string {
    switch (status) {
      case "Failed":
        return t("originStatusFailed");
      case "Crashed":
        return t("originStatusCrashed");
      case "Review":
        return t("originStatusReview");
      default:
        return "";
    }
  }

  function localizeNodeType(nodeType: string | null): string {
    switch (nodeType) {
      case "ai_coding":
        return t("nodeTypeAiCoding");
      case "cli":
        return t("nodeTypeCli");
      case "check":
        return t("nodeTypeCheck");
      default:
        return t("nodeTypeOther");
    }
  }

  function localizedDisabledReason(): string | null {
    if (disabledReasonCode) {
      return t(DISABLED_REASON_KEY[disabledReasonCode]);
    }
    if (disabledReason) {
      return t("disabledIneligibleOther");
    }

    return null;
  }

  function formatTypedReasonError(
    classified: Extract<ReworkClassifiedError, { kind: "typed_reason" }>,
  ): string | null {
    switch (classified.reason) {
      case "dirty_worktree":
        return t("errorDirtyWorktree");
      case "missing_produced_file":
        return t("errorMissingProducedFile", {
          path: classified.path ?? classified.artifactId ?? "",
        });
      case "invalid_produced_path":
        return t("errorInvalidProducedPath", {
          path: classified.path ?? classified.artifactId ?? "",
        });
      case "missing_produced_artifact":
        return t("errorMissingProducedArtifact", {
          artifactId: classified.artifactId ?? "",
        });
      case "evidence_not_ready":
        return t("errorEvidenceNotReady");
      case "handoff_branch_not_recorded":
        return t("errorHandoffNotRecorded");
      case "handoff_remote_mismatch":
        return t("errorHandoffRemoteMismatch");
      case "execution_host_not_quiescent":
        return t("errorHostNotQuiescent");
      case "launch_recovery_conflict":
        return t("errorLaunchConflict");
      case "launch_recovery_unresumable":
        return t("errorLaunchUnresumable");
      case "workspace_busy":
        return t("errorWorkspaceBusy");
      case "human_owned":
        return t("notOwner");
      case "no_failed_anchor_attempt":
        return t("errorNoFailedAnchorAttempt");
      case "unsupported_anchor_node_type":
        return t("errorUnsupportedAnchorNodeType");
      case "complete_node_requires_structured_output":
        return t("completeNodeDisabledStructuredOutput", {
          node: anchorNodeId ?? "",
        });
      case "complete_node_requires_decide_output":
        return t("completeNodeDisabledDecideOutput", {
          node: anchorNodeId ?? "",
        });
      case "complete_node_unsupported_for_node_type":
        return t("completeNodeDisabledNodeType", {
          node: anchorNodeId ?? "",
        });
      case "complete_node_terminal_failure_transition":
        return t("completeNodeDisabledTerminalFailure", {
          node: anchorNodeId ?? "",
        });
      case "complete_node_requires_plan_review_artifacts":
        return t("completeNodeDisabledPlanReview", {
          node: anchorNodeId ?? "",
        });
      case "complete_node_requires_result_contract":
        return t("completeNodeDisabledResultContract", {
          node: anchorNodeId ?? "",
        });
      default:
        return null;
    }
  }

  function completeNodeDisabledCopy(): string | null {
    if (!completeNodeDisabledReason || !anchorNodeId) return null;
    switch (completeNodeDisabledReason) {
      case "complete_node_requires_structured_output":
        return t("completeNodeDisabledStructuredOutput", {
          node: anchorNodeId,
        });
      case "complete_node_requires_decide_output":
        return t("completeNodeDisabledDecideOutput", { node: anchorNodeId });
      case "complete_node_unsupported_for_node_type":
        return t("completeNodeDisabledNodeType", { node: anchorNodeId });
      case "complete_node_terminal_failure_transition":
        return t("completeNodeDisabledTerminalFailure", { node: anchorNodeId });
      case "complete_node_requires_plan_review_artifacts":
        return t("completeNodeDisabledPlanReview", { node: anchorNodeId });
      case "complete_node_requires_result_contract":
        return t("completeNodeDisabledResultContract", { node: anchorNodeId });
    }
  }

  async function post(
    action: Action,
    opts: { allowEmptyCommits?: boolean } = {},
  ): Promise<void> {
    setActiveAction(action);
    setError(null);
    setNonFf(null);
    if (!opts.allowEmptyCommits) {
      setConfirmEmptyCommits(false);
    }

    const requestBody =
      action === "return"
        ? buildReworkReturnPayload({
            originStatus,
            mode: isFailedOrCrashed ? selectedMode : null,
            sourceKind: handoffSource ? sourceKind : "published",
            handoffRemote: handoffSource?.remote ?? null,
            summary,
            allowEmptyCommits: opts.allowEmptyCommits,
          })
        : {};

    try {
      const res = await fetch(`/api/runs/${runId}/rework-claim/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok) {
        const cloned = res.clone();
        let classified: ReworkClassifiedError = { kind: "generic" };

        try {
          const body: unknown = await cloned.json();

          classified = classifyReworkApiError(body);
        } catch {
          // fall through to generic localized error
        }

        if (classified.kind === "empty_commits_confirmation") {
          setConfirmEmptyCommits(true);

          return;
        }

        if (classified.kind === "non_fast_forward") {
          setNonFf(classified.details);

          return;
        }

        if (classified.kind === "typed_reason") {
          const localized = formatTypedReasonError(classified);

          if (localized) {
            setError(localized);

            return;
          }
        }

        setError(await readApiError(res, tApiErrors));

        return;
      }

      setConfirmEmptyCommits(false);
      setReleaseDialogOpen(false);
      feedback.success({
        message:
          action === "claim"
            ? t("toastClaimed")
            : action === "return"
              ? t("toastReturned")
              : t("toastReleased"),
        mutationId: `rework-claim:${runId}:${action}:${Date.now()}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setActiveAction(null);
    }
  }

  async function copy(value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denied — the value stays selectable in the field.
    }
  }

  const buttonBase =
    "inline-flex w-max items-center gap-1.5 rounded-lg border px-4 py-2 font-mono text-[11px] font-bold uppercase tracking-[0.06em]";

  if (!claimed) {
    const disabledText = localizedDisabledReason();

    return (
      <div className="flex flex-col gap-2">
        <button
          aria-label={t("takeForRework")}
          className={clsx(
            buttonBase,
            "border-accent-4 bg-accent-4-soft text-accent-4 hover:bg-[color-mix(in_oklab,var(--accent-4-soft)_70%,var(--paper))]",
            (disabled || !reworkClaimAvailable) && "opacity-60",
          )}
          data-testid="rework-claim-btn"
          disabled={disabled || !reworkClaimAvailable}
          title={disabledText ?? undefined}
          type="button"
          onClick={() => void post("claim")}
        >
          <HandRaisedIcon aria-hidden className="size-4" />
          {activeAction === "claim" ? t("working") : t("takeForRework")}
        </button>
        {!reworkClaimAvailable && disabledText ? (
          <p className="font-mono text-[11px] text-mute">{disabledText}</p>
        ) : null}
        {reworkClaimAvailable && reentryNodeId ? (
          <p className="font-mono text-[11px] text-mute">
            {t("reentryAt", { node: reentryNodeId })}
          </p>
        ) : null}
        {reworkClaimAvailable &&
        isFailedOrCrashed &&
        anchorNodeId &&
        anchorNodeType ? (
          <p className="font-mono text-[11px] text-mute">
            {t("claimAnchorContext", {
              node: anchorNodeId,
              nodeType: localizeNodeType(anchorNodeType),
            })}
          </p>
        ) : null}
        {error ? (
          <p
            aria-live="assertive"
            className="font-mono text-[12px] text-danger"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const preflightDisabledText = completeNodeDisabledCopy();
  const localizedOrigin = localizeOriginStatus(originStatus);
  const releaseLabel = isFailedOrCrashed
    ? t("releaseToStatus", { status: localizedOrigin })
    : t("release");

  return (
    <div className="flex flex-col gap-3">
      {isOwner && worktreePath ? (
        <CheckoutContext
          branch={branch}
          displayWorktreePath={displayWorktreePath}
          worktreePath={worktreePath}
        >
          {reentryNodeId ? (
            <p className="font-mono text-[11px] text-mute">
              {t("reentryAt", { node: reentryNodeId })}
            </p>
          ) : null}
          {isFailedOrCrashed && anchorNodeId && anchorNodeType ? (
            <p className="font-mono text-[11px] text-mute">
              {t("claimAnchorContext", {
                node: anchorNodeId,
                nodeType: localizeNodeType(anchorNodeType),
              })}
            </p>
          ) : null}
        </CheckoutContext>
      ) : null}

      {isOwner ? (
        <>
          {gitPanelTreeHref || gitPanelPublishHref ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line-soft bg-paper px-3 py-2">
              <p className="font-mono text-[11px] text-mute">
                {t("dirtyGuidance")}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {gitPanelTreeHref ? (
                  <Link
                    className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-ivory px-2.5 py-1 font-mono text-[10.5px] font-semibold text-ink-2 hover:text-ink"
                    href={gitPanelTreeHref}
                  >
                    <ArrowTopRightOnSquareIcon
                      aria-hidden
                      className="size-3.5"
                    />
                    {t("openGitPanelTree")}
                  </Link>
                ) : null}
                {gitPanelPublishHref ? (
                  <Link
                    className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-ivory px-2.5 py-1 font-mono text-[10.5px] font-semibold text-ink-2 hover:text-ink"
                    href={gitPanelPublishHref}
                  >
                    <ArrowTopRightOnSquareIcon
                      aria-hidden
                      className="size-3.5"
                    />
                    {t("openGitPanelPublish")}
                  </Link>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-3 rounded-[10px] border border-line bg-ivory p-3">
            {isFailedOrCrashed && anchorNodeId ? (
              anchorNodeType === "ai_coding" ? (
                <fieldset className="flex flex-col gap-2">
                  <legend className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
                    {t("returnModeLabel")}
                  </legend>
                  <div
                    className={clsx(
                      "flex items-start gap-2 rounded-[8px] border border-line-soft bg-paper px-2.5 py-2",
                      !canCompleteNode && "opacity-60",
                    )}
                  >
                    <input
                      checked={selectedMode === "complete_node"}
                      className="mt-0.5"
                      disabled={disabled || !canCompleteNode}
                      id={`rework-mode-complete-${runId}`}
                      name={`rework-mode-${runId}`}
                      type="radio"
                      value="complete_node"
                      onChange={() => {
                        setSelectedMode("complete_node");
                        setConfirmEmptyCommits(false);
                      }}
                    />
                    <label
                      className="flex flex-col gap-0.5"
                      htmlFor={`rework-mode-complete-${runId}`}
                    >
                      <span className="font-mono text-[11px] font-semibold text-ink">
                        {t("modeCompleteNode", { node: anchorNodeId })}
                      </span>
                      <span className="font-mono text-[10.5px] text-mute">
                        {t("modeCompleteNodeHint")}
                      </span>
                    </label>
                  </div>
                  {preflightDisabledText ? (
                    <p className="font-mono text-[10.5px] text-amber">
                      {preflightDisabledText}
                    </p>
                  ) : null}
                  <div className="flex items-start gap-2 rounded-[8px] border border-line-soft bg-paper px-2.5 py-2">
                    <input
                      checked={selectedMode === "restart_node"}
                      className="mt-0.5"
                      disabled={disabled}
                      id={`rework-mode-restart-${runId}`}
                      name={`rework-mode-${runId}`}
                      type="radio"
                      value="restart_node"
                      onChange={() => {
                        setSelectedMode("restart_node");
                        setConfirmEmptyCommits(false);
                      }}
                    />
                    <label
                      className="flex flex-col gap-0.5"
                      htmlFor={`rework-mode-restart-${runId}`}
                    >
                      <span className="font-mono text-[11px] font-semibold text-ink">
                        {t("modeRestartNode", { node: anchorNodeId })}
                      </span>
                      <span className="font-mono text-[10.5px] text-mute">
                        {t("modeRestartNodeHint", { node: anchorNodeId })}
                      </span>
                    </label>
                  </div>
                </fieldset>
              ) : (
                <p className="font-mono text-[11px] text-ink-2">
                  {t("restartOnlyNotice", {
                    node: anchorNodeId,
                    nodeType: localizeNodeType(anchorNodeType),
                  })}
                </p>
              )
            ) : null}

            {handoffSource ? (
              <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
                  {t("ingestSourceLabel")}
                </legend>
                <label className="flex items-center gap-2 font-mono text-[11px] text-ink-2">
                  <input
                    checked={sourceKind === "published"}
                    disabled={disabled}
                    name={`rework-source-${runId}`}
                    type="radio"
                    value="published"
                    onChange={() => {
                      setSourceKind("published");
                      setConfirmEmptyCommits(false);
                    }}
                  />
                  <span>
                    {publishedSource
                      ? t("sourcePublished", {
                          ref: `${publishedSource.remote}/${publishedSource.branch}`,
                        })
                      : t("sourcePublishedLocal")}
                  </span>
                </label>
                <label className="flex items-center gap-2 font-mono text-[11px] text-ink-2">
                  <input
                    checked={sourceKind === "handoff"}
                    disabled={disabled}
                    name={`rework-source-${runId}`}
                    type="radio"
                    value="handoff"
                    onChange={() => {
                      setSourceKind("handoff");
                      setConfirmEmptyCommits(false);
                    }}
                  />
                  <span>
                    {t("sourceHandoff", {
                      ref: `${handoffSource.remote}/${handoffSource.branch}`,
                    })}
                  </span>
                </label>
              </fieldset>
            ) : null}

            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
                {t("summaryLabel")}
              </span>
              <textarea
                className="min-h-[60px] rounded-[6px] border border-line-soft bg-paper px-2.5 py-1.5 font-mono text-[11px] text-ink placeholder:text-mute"
                data-testid="rework-summary-input"
                disabled={disabled}
                maxLength={16384}
                placeholder={t("summaryPlaceholder")}
                rows={2}
                value={summary}
                onChange={(e) => {
                  setSummary(e.target.value);
                  setConfirmEmptyCommits(false);
                }}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              aria-label={t("returnToFlow")}
              className={clsx(
                buttonBase,
                "border-amber bg-amber text-white shadow-[0_4px_12px_-6px_var(--amber)] hover:bg-amber-2",
                disabled && "opacity-60",
              )}
              data-testid="rework-return-btn"
              disabled={disabled}
              type="button"
              onClick={() => void post("return")}
            >
              <ArrowUturnLeftIcon aria-hidden className="size-4" />
              {activeAction === "return" ? t("working") : t("returnToFlow")}
            </button>
            <button
              aria-label={releaseLabel}
              className={clsx(
                buttonBase,
                "border-line bg-paper text-mute hover:text-ink-2",
                disabled && "opacity-60",
              )}
              data-testid="rework-release-btn"
              disabled={disabled}
              type="button"
              onClick={() => setReleaseDialogOpen(true)}
            >
              <XMarkIcon aria-hidden className="size-4" />
              {activeAction === "release" ? t("working") : releaseLabel}
            </button>
          </div>
        </>
      ) : (
        <p className="font-mono text-[11px] text-mute">{t("notOwner")}</p>
      )}

      {releaseDialogOpen ? (
        <ConfirmDialog
          body={t("confirmReleaseBody", {
            status: localizedOrigin || t("originStatusReview"),
          })}
          busy={activeAction === "release"}
          cancelLabel={t("emptyCommitsCancel")}
          testId="rework-release-confirm"
          title={t("confirmReleaseTitle")}
          titleId={`rework-release-title-${runId}`}
          onClose={() => setReleaseDialogOpen(false)}
        >
          <button
            className={clsx(
              buttonBase,
              "border-line bg-paper text-ink hover:bg-ivory",
              busy && "opacity-60",
            )}
            data-testid="rework-release-confirm-btn"
            disabled={busy}
            type="button"
            onClick={() => void post("release")}
          >
            {activeAction === "release"
              ? t("working")
              : t("confirmReleaseAccept")}
          </button>
        </ConfirmDialog>
      ) : null}

      {confirmEmptyCommits ? (
        <div
          aria-live="assertive"
          className="flex flex-col gap-2 rounded-[10px] border border-amber bg-amber-soft p-3"
          data-testid="rework-empty-commits-banner"
          role="alertdialog"
        >
          <p className="inline-flex items-center gap-1.5 font-mono text-[11px] font-bold uppercase tracking-[0.06em] text-ink">
            <ExclamationTriangleIcon
              aria-hidden
              className="size-4 text-amber"
            />
            {t("emptyCommitsTitle")}
          </p>
          <p className="font-mono text-[11px] text-ink-2">
            {t("emptyCommitsBody")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={clsx(
                buttonBase,
                "border-amber bg-amber text-white hover:bg-amber-2",
                disabled && "opacity-60",
              )}
              data-testid="rework-empty-commits-confirm-btn"
              disabled={disabled}
              type="button"
              onClick={() => void post("return", { allowEmptyCommits: true })}
            >
              <ArrowUturnLeftIcon aria-hidden className="size-3.5" />
              {activeAction === "return"
                ? t("working")
                : t("emptyCommitsConfirm")}
            </button>
            <button
              className={clsx(
                buttonBase,
                "border-line bg-paper text-mute hover:text-ink-2",
                disabled && "opacity-60",
              )}
              disabled={disabled}
              type="button"
              onClick={() => setConfirmEmptyCommits(false)}
            >
              <XMarkIcon aria-hidden className="size-3.5" />
              {t("emptyCommitsCancel")}
            </button>
          </div>
        </div>
      ) : null}

      {nonFf ? (
        <div
          className="flex flex-col gap-2 rounded-[10px] border border-amber bg-amber-soft p-3"
          data-testid="rework-non-ff-banner"
        >
          <p className="font-mono text-[11px] font-bold uppercase tracking-[0.06em] text-ink-2">
            {t("nonFastForwardTitle")}
          </p>
          <p className="font-mono text-[11px] text-ink-2">
            {t("nonFastForwardBody", {
              aheadBy: nonFf.aheadBy,
              behindBy: nonFf.behindBy,
            })}
          </p>
          <pre className="overflow-x-auto rounded-[6px] border border-line-soft bg-paper p-2 font-mono text-[10.5px] text-ink-2">
            {[nonFf.command, ...nonFf.instructions].join("\n")}
          </pre>
          <button
            aria-label={t("copyInstructions")}
            className="inline-flex w-max items-center gap-1.5 rounded-[6px] border border-line bg-paper px-2 py-1 font-mono text-[10px] uppercase tracking-[0.06em] text-mute hover:text-ink-2"
            type="button"
            onClick={() =>
              void copy([nonFf.command, ...nonFf.instructions].join("\n"))
            }
          >
            {copied ? (
              <CheckIcon aria-hidden className="size-3.5 text-good" />
            ) : (
              <ClipboardDocumentIcon aria-hidden className="size-3.5" />
            )}
            {t("copyInstructions")}
          </button>
        </div>
      ) : null}

      {error ? (
        <p
          aria-live="assertive"
          className="font-mono text-[12px] text-danger"
          data-testid="rework-error-banner"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
