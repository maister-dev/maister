"use client";

import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ReactElement } from "react";

import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { LaunchOwnershipStatus } from "@/components/board/launch-ownership-status";
import { TaskLaunchIntentStatus } from "@/components/board/task-launch-intent-status";
import { useLaunchReplacement } from "@/components/board/use-launch-replacement";
import { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";
import { VersionedTaskLaunchStatus } from "@/components/board/versioned-task-launch-status";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { taskLaunchPublicReason } from "@/lib/tasks/launch-reason";
import { TASK_LAUNCH_V2_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";

import {
  TaskAgentLaunchHostPicker,
  useTaskAgentLaunchHosts,
} from "./task-agent-launch-host-picker";
import {
  TaskAgentLaunchPreviewPanel,
  useTaskAgentLaunchPreview,
} from "./task-agent-launch-preview-panel";

type AgentWorkspace = "none" | "repo_read" | "worktree";
const WORKSPACES: readonly AgentWorkspace[] = ["none", "repo_read", "worktree"];

const PUBLISH_BRANCH_POLICY: StoredDeliveryPolicy = {
  strategy: "publish_branch",
  push: "on_success",
  trigger: "auto_on_ready",
  targetBranch: null,
};

function isWorkspace(value: string): value is AgentWorkspace {
  return WORKSPACES.some((workspace) => workspace === value);
}

/** Reading settings and choosing a runner are separate from the explicit one-shot Launch action. */
export function TaskAgentLaunchControl({
  slug,
  taskId,
  agentId,
  target,
  label,
}: {
  slug: string;
  taskId: string;
  agentId: string;
  target:
    | Readonly<{ kind: "agent"; workspace: AgentWorkspace }>
    | Readonly<{ kind: "flow" }>;
  label: string;
}): ReactElement {
  const t = useTranslations("launch");
  const tCommon = useTranslations("common");
  const controlId = useId();
  const [open, setOpen] = useState(false);
  const [workspace, setWorkspace] = useState<AgentWorkspace>(
    target.kind === "agent" ? target.workspace : "worktree",
  );
  const [publishBranch, setPublishBranch] = useState(false);
  const [runnerId, setRunnerId] = useState("");
  const [executionHostChoice, setExecutionHostChoice] = useState("");
  const [hostChoiceTouched, setHostChoiceTouched] = useState(false);
  const hostScope = JSON.stringify([taskId, agentId, target.kind]);
  const [previousHostScope, setPreviousHostScope] = useState(hostScope);
  const [reload, setReload] = useState(0);
  const [submittedSettingsToken, setSubmittedSettingsToken] = useState<
    string | null
  >(null);
  const [refreshedAfterConflict, setRefreshedAfterConflict] = useState(false);
  const intent = useTaskLaunchIntent(taskId, "auxiliary");
  const {
    replacement: replacementCurrent,
    setReplacement,
    preserveEdits,
    awaitingRefresh,
  } = useLaunchReplacement(intent);
  const tracking =
    intent.uncertain ||
    (!replacementCurrent && Boolean(intent.receipt || intent.versionedReceipt));
  const canPublishBranch = target.kind === "flow" || workspace === "worktree";
  const selectPublishBranch = canPublishBranch && publishBranch;
  const selection = useMemo(
    () => ({
      taskId,
      agentId,
      ...(target.kind === "agent" ? { workspace } : {}),
      ...(runnerId ? { runnerId } : {}),
      ...(selectPublishBranch ? { deliveryPolicy: PUBLISH_BRANCH_POLICY } : {}),
    }),
    [taskId, agentId, workspace, runnerId, target.kind, selectPublishBranch],
  );
  const key = JSON.stringify([
    selection,
    executionHostChoice,
    hostChoiceTouched,
    replacementCurrent?.intentId,
    replacementCurrent?.stateVersion,
    reload,
  ]);

  const hostsActionsRef = useRef<{
    abortHostPage: () => void;
    resetHostPage: () => void;
    clearHostPageError: () => void;
  }>({
    abortHostPage: () => {},
    resetHostPage: () => {},
    clearHostPageError: () => {},
  });

  const previewState = useTaskAgentLaunchPreview({
    open,
    tracking,
    versionedReceipt: intent.versionedReceipt,
    selection,
    previewKey: key,
    taskId,
    agentId,
    workspace,
    targetKind: target.kind,
    executionHostChoice,
    hostChoiceTouched,
    reload,
    replacementVersioned: Boolean(replacementCurrent?.versioned),
    replacementPlacement: replacementCurrent?.placement,
    intentPendingOwnership: Boolean(intent.pendingOwnership),
    intentHasAttempt: Boolean(intent.attempt),
    intentBusy: intent.busy,
    beginDiscovery: intent.beginDiscovery,
    onTrackingOnly: () => setReplacement(null),
    onPreviewUnauthorized: () => {
      hostsActionsRef.current.abortHostPage();
      hostsActionsRef.current.resetHostPage();
      setExecutionHostChoice("");
      setHostChoiceTouched(false);
    },
    onPreviewSuccess: () => hostsActionsRef.current.clearHostPageError(),
  });

  const {
    currentPreview,
    latestSnapshot,
    trackedPlacement,
    missingPlacement,
    allowEnrolledHosts,
  } = previewState;

  const hosts = useTaskAgentLaunchHosts({
    taskId,
    allowEnrolledHosts,
    latestSnapshot,
    replacementCurrent,
    hostChoiceTouched,
    executionHostChoice,
    onUnauthorized: () => {
      // A preview authorized before this refusal cannot restore host choices.
      previewState.markPreviewUnauthorized();
      hosts.resetHostPage();
      setExecutionHostChoice("");
      setHostChoiceTouched(false);
    },
  });

  useLayoutEffect(() => {
    hostsActionsRef.current = {
      abortHostPage: hosts.abortHostPage,
      resetHostPage: hosts.resetHostPage,
      clearHostPageError: hosts.clearHostPageError,
    };
  });

  const blockedIsolationSlot = currentPreview?.isolation?.slots.find(
    (slot) => !slot.eligible,
  );
  const blockedIsolationReason = blockedIsolationSlot
    ? taskLaunchPublicReason(
        blockedIsolationSlot.reason === "launch_isolation_executor_unavailable"
          ? "EXECUTOR_UNAVAILABLE"
          : "PRECONDITION",
        blockedIsolationSlot.reason ?? "launch_isolation_unavailable",
      )
    : null;
  const currentLaunchRefusal = blockedIsolationReason
    ? blockedIsolationReason
    : replacementCurrent?.versioned &&
        currentPreview &&
        !currentPreview.placementV2
      ? "launch_execution_host_unavailable"
      : null;
  const settingsStale =
    intent.errorReason === "launch_settings_changed" &&
    Boolean(currentPreview?.settingsToken) &&
    submittedSettingsToken === currentPreview?.settingsToken &&
    !refreshedAfterConflict;
  const intentErrorPublicReason = intent.errorReason
    ? taskLaunchPublicReason(
        intent.errorReason === "launch_isolation_executor_unavailable"
          ? "EXECUTOR_UNAVAILABLE"
          : "PRECONDITION",
        intent.errorReason,
      )
    : null;
  const publishesBranch =
    currentPreview?.target?.deliveryPolicy.strategy === "publish_branch";
  const createDisabled =
    !currentPreview ||
    Boolean(currentPreview.competingLaunch) ||
    previewState.previewFailed ||
    settingsStale ||
    Boolean(blockedIsolationSlot) ||
    intent.busy ||
    Boolean(intent.attempt) ||
    intent.errorReason === "launch_storage_unavailable" ||
    (replacementCurrent !== null &&
      Boolean(replacementCurrent.versioned) !==
        Boolean(currentPreview?.placementV2));

  function resetHostChoices(): void {
    hosts.resetHostPage();
    setExecutionHostChoice("");
    setHostChoiceTouched(false);
  }

  // Never issue the next preview with the previous scope's host selection.
  if (previousHostScope !== hostScope) {
    setPreviousHostScope(hostScope);
    previewState.clearPreview();
    resetHostChoices();
  }

  useLayoutEffect(() => {
    return () => {
      previewState.abortPreview();
      hosts.abortHostPage();
    };
  }, [hostScope, open]);

  async function launch(): Promise<void> {
    if (!currentPreview || createDisabled) return;
    const placement = currentPreview.placementV2;
    const { agentId: _omittedAgentId, ...helperSelection } = selection;

    setRefreshedAfterConflict(false);
    setSubmittedSettingsToken(currentPreview.settingsToken);
    // Always submit through the dedicated auxiliary helper route so selecting
    // either the assigned agent or any other helper never starts a primary
    // execution or transitions a Backlog task to InFlight (F10).
    await intent.submit(
      `/api/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/launch`,
      {
        ...helperSelection,
        ...(replacementCurrent
          ? {
              replacement: {
                requestId: replacementCurrent.intentId,
                expectedStateVersion: replacementCurrent.stateVersion,
              },
            }
          : {}),
        expectedTaskRevision: currentPreview.taskRevision,
        expectedSettingsToken: currentPreview.settingsToken,
        ...(placement
          ? { placement }
          : hosts.pinnedHostId
            ? { executionHostId: hosts.pinnedHostId }
            : {}),
      },
      placement ? TASK_LAUNCH_V2_MEDIA_TYPE : undefined,
    );
  }

  function resetPreview(): void {
    setRefreshedAfterConflict(true);
    setSubmittedSettingsToken(null);
    previewState.clearPreviewFailure();
    setReload((value) => value + 1);
  }

  function newLaunch(): void {
    intent.clearCompleted();
    hosts.abortHostPage();
    setReplacement(null);
    resetHostChoices();
    resetPreview();
  }

  function closePanel(): void {
    // Closing invalidates availability data. A replacement draft
    // still belongs to its predecessor until a new decision.
    previewState.clearPreview();
    if (replacementCurrent || preserveEdits) hosts.resetHostPage();
    else resetHostChoices();
    setOpen(false);
  }

  return (
    <div className="flex flex-col gap-2">
      <Button
        aria-controls={open ? controlId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => {
          if (open) {
            closePanel();
          } else {
            if (!tracking) resetPreview();
            setOpen(true);
          }
        }}
      >
        {label}
      </Button>
      {open ? (
        <ModalSurface
          isOpen
          busy={intent.busy}
          closeLabel={tCommon("close")}
          size="md"
          title={t("agent.title")}
          onClose={closePanel}
        >
          <section
            aria-label={t("agent.title")}
            className="flex min-w-0 flex-col gap-3"
            id={controlId}
          >
            {intent.pendingOwnership ? (
              <LaunchOwnershipStatus intent={intent} />
            ) : tracking && intent.versionedReceipt ? (
              <VersionedTaskLaunchStatus
                busy={intent.busy}
                intent={intent}
                open={open}
                receipt={intent.versionedReceipt}
                replacementBlocker={
                  awaitingRefresh
                    ? t("admission.reason.statusUnavailable")
                    : missingPlacement && !previewState.trackingOnly
                      ? t(
                          previewState.previewFailed
                            ? "optionsError"
                            : "loading",
                        )
                      : undefined
                }
                onReplace={
                  previewState.trackingOnly
                    ? undefined
                    : (receipt) => {
                        setReplacement({
                          intentId: receipt.requestId,
                          stateVersion: receipt.stateVersion,
                          versioned: true,
                          placement: trackedPlacement,
                        });
                        if (!preserveEdits) {
                          setExecutionHostChoice("");
                          setHostChoiceTouched(false);
                        }
                        resetPreview();
                      }
                }
                onReset={previewState.trackingOnly ? undefined : newLaunch}
              />
            ) : tracking ? (
              <TaskLaunchIntentStatus
                busy={intent.busy}
                errorReason={intent.errorReason}
                receipt={intent.receipt}
                uncertain={intent.uncertain}
                onCancel={async () => {
                  if (intent.receipt)
                    await intent.submit(
                      `/api/task-launch-intents/${encodeURIComponent(intent.receipt.intentId)}/cancel`,
                      { expectedStateVersion: intent.receipt.stateVersion },
                    );
                }}
                onNewLaunch={previewState.trackingOnly ? undefined : newLaunch}
                onRefresh={intent.refresh}
                onReplace={
                  previewState.trackingOnly || awaitingRefresh
                    ? undefined
                    : () => {
                        if (intent.receipt) {
                          setReplacement({
                            intentId: intent.receipt.intentId,
                            stateVersion: intent.receipt.stateVersion,
                          });
                          resetPreview();
                        }
                      }
                }
                onRetryRequest={intent.retryRequest}
              />
            ) : (
              <>
                {target.kind === "agent" ? (
                  <SelectField
                    disabled={intent.busy}
                    label={t("agent.workspace")}
                    options={WORKSPACES.map((value) => ({
                      value,
                      label: t(`agent.workspaceOptions.${value}`),
                    }))}
                    size="sm"
                    value={workspace}
                    onChange={(nextValue) => {
                      if (isWorkspace(nextValue)) {
                        setWorkspace(nextValue);
                        resetPreview();
                      }
                    }}
                  />
                ) : null}
                {previewState.preview?.snapshot.target ? (
                  <SelectField
                    disabled={intent.busy}
                    label={t("agent.runner")}
                    options={[
                      { value: "", label: t("agent.runnerDefault") },
                      ...previewState.preview.snapshot.target.runners.map(
                        (runner) => ({
                          value: runner.id,
                          label: `${runner.capabilityAgent} · ${runner.model}`,
                        }),
                      ),
                    ]}
                    size="sm"
                    value={runnerId}
                    onChange={(value) => {
                      setRunnerId(value);
                      resetPreview();
                    }}
                  />
                ) : null}
                <TaskAgentLaunchHostPicker
                  busy={intent.busy}
                  defaultHostName={hosts.defaultHostName}
                  effectiveHostSelectValue={hosts.effectiveHostSelectValue}
                  hostChoices={hosts.hostChoices}
                  hostPageError={hosts.hostPageError}
                  includeAutomaticOption={Boolean(
                    latestSnapshot?.placementV2 ||
                    replacementCurrent?.versioned,
                  )}
                  loadingHosts={hosts.loadingHosts}
                  moreHostCursor={hosts.moreHostCursor}
                  pinnedHostId={hosts.pinnedHostId}
                  showHostSelector={hosts.showHostSelector}
                  onLoadMoreHosts={() => void hosts.loadMoreHosts()}
                  onSelectHost={(value) => {
                    setExecutionHostChoice(value);
                    setHostChoiceTouched(true);
                    resetPreview();
                  }}
                />
                {canPublishBranch ? (
                  <CheckboxField
                    disabled={intent.busy}
                    isSelected={publishBranch}
                    onChange={(nextValue) => {
                      setPublishBranch(nextValue);
                      resetPreview();
                    }}
                  >
                    {t("strategyPublishBranch")}
                  </CheckboxField>
                ) : null}
                <TaskAgentLaunchPreviewPanel
                  blockedIsolationSlot={blockedIsolationSlot}
                  busy={intent.busy}
                  canPublishBranch={canPublishBranch}
                  currentLaunchRefusal={currentLaunchRefusal}
                  currentPreview={currentPreview}
                  currentPreviewRefusal={previewState.currentPreviewRefusal}
                  enforcementRefusal={previewState.enforcementRefusal}
                  hostChoicesCount={hosts.hostChoices.length}
                  intentEnforcementRefusal={intent.enforcementRefusal}
                  intentErrorPublicReason={intentErrorPublicReason}
                  intentErrorReason={intent.errorReason}
                  isReplacement={Boolean(replacementCurrent)}
                  previewFailed={previewState.previewFailed}
                  publishesBranch={publishesBranch}
                  refreshedAfterConflict={refreshedAfterConflict}
                  settingsStale={settingsStale}
                  onResetPreview={resetPreview}
                />
                <Button
                  disabled={createDisabled}
                  isPending={intent.busy}
                  size="sm"
                  type="button"
                  variant="primary"
                  onClick={() => void launch()}
                >
                  {t("createRun")}
                </Button>
              </>
            )}
          </section>
        </ModalSurface>
      ) : null}
    </div>
  );
}
