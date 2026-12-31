"use client";

import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ReactElement } from "react";
import type { TaskHelperTracking, TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";
import { VersionedTaskLaunchStatus } from "@/components/board/versioned-task-launch-status";
import { TaskEnforcementRefusalNotice } from "@/components/board/task-enforcement-refusal-notice";
import { nodeEnforcementRefusalSchema } from "@/lib/flows/enforcement-refusal";
import {
  TaskLaunchIntentStatus,
  taskLaunchReasonKey,
} from "@/components/board/task-launch-intent-status";
import { LaunchIsolationPreview } from "@/components/shared/launch-isolation-preview";
import { TaskQualificationSourceFailureNotice } from "@/components/agents/task-qualification-source-failure-notice";
import {
  isIsolationLaunchReason,
  taskLaunchPublicReason,
} from "@/lib/tasks/launch-reason";
import { taskLaunchPlacementSchema } from "@/lib/tasks/launch-schema";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
} from "@/lib/tasks/launch-v2-receipt";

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
  const controlId = useId();
  const [open, setOpen] = useState(false);
  const [workspace, setWorkspace] = useState<AgentWorkspace>(
    target.kind === "agent" ? target.workspace : "worktree",
  );
  const [publishBranch, setPublishBranch] = useState(false);
  const [runnerId, setRunnerId] = useState("");
  const [executionHostChoice, setExecutionHostChoice] = useState("");
  const [hostChoiceTouched, setHostChoiceTouched] = useState(false);
  const [extraHosts, setExtraHosts] = useState<{
    hosts: ReadonlyArray<{ id: string; displayName: string }>;
    nextCursor: string | null;
  } | null>(null);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [hostPageError, setHostPageError] = useState(false);
  const hostPageRequestRef = useRef<AbortController | null>(null);
  const previewRequestRef = useRef<AbortController | null>(null);
  const hostScope = JSON.stringify([open, taskId, agentId, target.kind]);
  const [previousHostScope, setPreviousHostScope] = useState(hostScope);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState<{
    key: string;
    snapshot: TaskLaunchOptionsSnapshot;
  } | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [trackingOnly, setTrackingOnly] = useState(false);
  const [previewEnforcement, setPreviewEnforcement] = useState<Readonly<{
    key: string;
    refusal: NodeEnforcementRefusal;
  }> | null>(null);
  const [previewRefusal, setPreviewRefusal] = useState<Readonly<{
    key: string;
    reason: string;
  }> | null>(null);
  const [submittedSettingsToken, setSubmittedSettingsToken] = useState<
    string | null
  >(null);
  const [refreshedAfterConflict, setRefreshedAfterConflict] = useState(false);
  const [replacement, setReplacement] = useState<{
    intentId: string;
    stateVersion: number;
    versioned?: true;
    placement?: TaskLaunchPlacementPolicy;
  } | null>(null);
  const intent = useTaskLaunchIntent(taskId, "auxiliary");
  const replacementCurrent =
    replacement &&
    (replacement.versioned
      ? intent.versionedReceipt?.requestId === replacement.intentId && intent.versionedReceipt.stateVersion === replacement.stateVersion
      : intent.receipt?.intentId === replacement.intentId && intent.receipt.stateVersion === replacement.stateVersion)
      ? replacement
      : null;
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
    reload,
  ]);
  const currentPreview = preview?.key === key ? preview.snapshot : null;
  const latestSnapshot = currentPreview ?? preview?.snapshot ?? null;
  const tracked = intent.versionedReceipt;
  const trackedPlacement = tracked && "placement" in tracked
    ? tracked.placement
    : tracked?.kind === "held" && tracked.requestId === latestSnapshot?.activeVersionedLaunch?.receipt.requestId
      ? latestSnapshot.activeLaunchPlacement
      : undefined;
  const missingPlacement = tracked?.kind === "held" && !trackedPlacement;
  const trackingReady = tracking && Boolean(currentPreview) && !missingPlacement;
  // A legacy Flow helper accepts direct hosts only. Its versioned preview
  // explicitly negotiates enrollment and the same placement as an agent.
  const allowEnrolledHosts =
    target.kind === "agent" || Boolean(latestSnapshot?.placementV2) || Boolean(replacementCurrent?.versioned);
  const useVersionedHostChoice = hostChoiceTouched && allowEnrolledHosts;
  const enrolledChoices = useMemo(() => {
    if (!allowEnrolledHosts) return [];
    const merged = [
      ...(latestSnapshot?.enrolledChoices ?? []),
      ...(extraHosts?.hosts ?? []),
    ];
    const unique = new Map<string, { id: string; displayName: string }>();

    for (const host of merged) {
      if (!unique.has(host.id)) unique.set(host.id, host);
    }

    return [...unique.values()];
  }, [allowEnrolledHosts, extraHosts, latestSnapshot]);
  const moreHostCursor = allowEnrolledHosts
    ? extraHosts !== null
      ? extraHosts.nextCursor
      : (latestSnapshot?.enrolledChoicesCursor ?? null)
    : null;
  const hostChoices = useMemo(() => {
    const merged = [
      ...(latestSnapshot?.executionHostOptions?.hosts ?? []),
      ...enrolledChoices,
    ];
    const unique = new Map<string, { id: string; displayName: string }>();

    for (const host of merged) {
      if (!unique.has(host.id)) unique.set(host.id, host);
    }

    return [...unique.values()];
  }, [enrolledChoices, latestSnapshot]);
  const defaultHostName = useMemo(() => {
    const defaultId =
      latestSnapshot?.executionHostOptions?.defaultExecutionHostId ?? null;

    if (!defaultId) return null;

    return (
      hostChoices.find((host) => host.id === defaultId)?.displayName ?? null
    );
  }, [hostChoices, latestSnapshot]);
  const showHostSelector =
    hostChoices.length > 0 ||
    Boolean(moreHostCursor) ||
    Boolean(latestSnapshot?.placementV2) ||
    Boolean(replacementCurrent?.placement);
  const effectiveHostSelectValue = hostChoiceTouched
    ? executionHostChoice
    : replacementCurrent?.placement?.kind === "pinned"
      ? replacementCurrent.placement.executionHostId
      : replacementCurrent?.placement?.kind === "anyEligible"
        ? "anyEligible"
        : "";
  const pinnedReplacementHostId =
    replacementCurrent?.placement?.kind === "pinned"
      ? replacementCurrent.placement.executionHostId
      : null;
  const unavailablePinnedOption =
    !hostChoiceTouched &&
    pinnedReplacementHostId !== null &&
    !hostChoices.some((host) => host.id === pinnedReplacementHostId)
      ? [
          {
            value: pinnedReplacementHostId,
            label: t("admission.reason.executionHostUnavailable"),
            disabled: true,
          },
        ]
      : [];
  const pinnedHostId =
    effectiveHostSelectValue && effectiveHostSelectValue !== "anyEligible"
      ? effectiveHostSelectValue
      : undefined;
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
  const enforcementRefusal =
    previewEnforcement?.key === key ? previewEnforcement.refusal : null;
  const currentPreviewRefusal =
    previewRefusal?.key === key ? previewRefusal.reason : null;
  const createDisabled =
    !currentPreview ||
    Boolean(currentPreview.competingLaunch) ||
    previewFailed ||
    settingsStale ||
    Boolean(blockedIsolationSlot) ||
    intent.busy ||
    Boolean(intent.attempt) ||
    intent.errorReason === "launch_storage_unavailable" ||
    (replacementCurrent !== null &&
      Boolean(replacementCurrent.versioned) !==
        Boolean(currentPreview?.placementV2));

  function resetHostChoices(): void {
    setExtraHosts(null);
    setExecutionHostChoice("");
    setHostChoiceTouched(false);
    setLoadingHosts(false);
    setHostPageError(false);
  }

  // Never issue the next preview with the previous scope's host selection.
  if (previousHostScope !== hostScope) {
    setPreviousHostScope(hostScope);
    setPreview(null);
    setTrackingOnly(false);
    resetHostChoices();
  }
  // A stale decision must return to its live receipt before another confirmation.
  if (replacement && (!replacementCurrent || intent.errorReason === "launch_state_changed")) {
    setReplacement(null);
    setPreview(null);
  }

  useLayoutEffect(() => {
    return () => {
      previewRequestRef.current?.abort();
      previewRequestRef.current = null;
      hostPageRequestRef.current?.abort();
      hostPageRequestRef.current = null;
    };
  }, [hostScope]);

  useEffect(() => {
    if (intent.errorReason === "launch_state_changed") void intent.refresh();
  }, [intent.errorReason, intent.refresh]);

  useEffect(() => {
    if (!open || intent.attempt || intent.busy) return;
    if (trackingReady) return;
    const controller = new AbortController();
    const reconcile = intent.beginDiscovery();

    previewRequestRef.current = controller;
    const { deliveryPolicy, ...params } = selection;
    const query = new URLSearchParams(params);

    // Auxiliary helper widget MUST always preview with helper=1 so assigned tasks
    // keep their primary ownership and never fail with assignment drift (F10).
    query.set("helper", "1");
    if (deliveryPolicy)
      query.set("deliveryPolicy", JSON.stringify(deliveryPolicy));
    if (hostChoiceTouched) {
      if (executionHostChoice === "anyEligible") {
        if (useVersionedHostChoice) query.set("placement", "anyEligible");
      } else if (executionHostChoice) {
        if (useVersionedHostChoice) query.set("placement", "pinned");
        query.set("executionHostId", executionHostChoice);
      }
    } else if (replacementCurrent?.placement) {
      const placement = replacementCurrent.placement;

      query.set("placement", placement.kind);
      if (placement.kind === "pinned")
        query.set("executionHostId", placement.executionHostId);
    }

    void fetch(`/api/task-launch-intents/options?${query}`, {
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json`,
      },
    })
      .then(async (response) => {
        if (!response.ok) {
          if (
            [401, 403, 404].includes(response.status) &&
            !controller.signal.aborted
          ) {
            hostPageRequestRef.current?.abort();
            hostPageRequestRef.current = null;
            setPreview(null);
            resetHostChoices();
          }
          const payload: unknown = await response.json().catch(() => null);
          const code =
            payload &&
            typeof payload === "object" &&
            "code" in payload &&
            typeof payload.code === "string"
              ? payload.code
              : undefined;
          const details =
            payload && typeof payload === "object" && "details" in payload
              ? payload.details
              : null;
          const refusal = nodeEnforcementRefusalSchema.safeParse(details);
          const reason =
            details && typeof details === "object" && "reason" in details
              ? details.reason
              : null;

          if (refusal.success && !controller.signal.aborted) {
            setPreviewEnforcement({ key, refusal: refusal.data });
            setPreviewRefusal(null);
            setPreviewFailed(true);

            return;
          }
          if (
            typeof reason === "string" &&
            (isIsolationLaunchReason(reason) || reason === "host_ineligible") &&
            !controller.signal.aborted
          ) {
            setPreviewEnforcement(null);
            setPreviewRefusal({
              key,
              reason:
                reason === "host_ineligible"
                  ? "launch_execution_host_unavailable"
                  : taskLaunchPublicReason(code, reason),
            });
            setPreviewFailed(true);

            return;
          }
          throw new Error("Agent launch preview unavailable");
        }
        const snapshot = (await response.json()) as TaskLaunchOptionsSnapshot | TaskHelperTracking;

        if (controller.signal.aborted) return;
        if ("trackingOnly" in snapshot) {
          if (!snapshot.trackingOnly || snapshot.taskId !== taskId || !(snapshot.activeLaunch || snapshot.activeVersionedLaunch))
            throw new Error("Helper tracking invalid");
          reconcile(snapshot);
          setTrackingOnly(true);
          setReplacement(null);
          setPreview(null);
          return;
        }

        if (
          snapshot.taskId !== taskId ||
          !snapshot.target ||
          snapshot.target.agentId !== agentId ||
          snapshot.target.kind !== target.kind ||
          (target.kind === "agent" &&
            snapshot.target.workspace !== workspace) ||
          !Array.isArray(snapshot.target.sessions) ||
          !snapshot.target.sessions.every(
            (slot) => slot && typeof slot.model === "string",
          ) ||
          !Array.isArray(snapshot.target.runners) ||
          !snapshot.target.runners.every(
            (runner) =>
              runner &&
              typeof runner.id === "string" &&
              typeof runner.model === "string",
          ) ||
          !Number.isSafeInteger(snapshot.taskRevision) ||
          snapshot.taskRevision < 0 ||
          typeof snapshot.settingsToken !== "string" ||
          snapshot.settingsToken.length === 0 ||
          (snapshot.placementV2 !== undefined &&
            (!taskLaunchPlacementSchema.safeParse(snapshot.placementV2)
              .success ||
              snapshot.isolation?.version !== 1 ||
              !Array.isArray(snapshot.isolation.slots) ||
              snapshot.isolation.slots.some(
                (slot) => !slot || typeof slot.eligible !== "boolean",
              )))
        )
          throw new Error("Agent launch preview invalid");
        if (!controller.signal.aborted) {
          reconcile(snapshot);
          setTrackingOnly(false);
          setPreview({ key, snapshot });
          setPreviewFailed(false);
          setPreviewEnforcement(null);
          setPreviewRefusal(null);
          setHostPageError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreviewEnforcement(null);
          setPreviewRefusal(null);
          setPreviewFailed(true);
        }
      });

    return () => {
      controller.abort();
      if (previewRequestRef.current === controller)
        previewRequestRef.current = null;
    };
  }, [
    open,
    trackingReady,
    selection,
    key,
    taskId,
    agentId,
    workspace,
    target.kind,
    executionHostChoice,
    hostChoiceTouched,
    useVersionedHostChoice,
    reload,
    replacementCurrent,
    intent.attempt,
    intent.busy,
    intent.beginDiscovery,
  ]);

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
          : pinnedHostId
            ? { executionHostId: pinnedHostId }
            : {}),
      },
      placement ? TASK_LAUNCH_V2_MEDIA_TYPE : undefined,
    );
  }

  const qualification = currentPreview?.qualification;
  const explanation =
    qualification?.freshness === "current" && qualification.decision === "ready"
      ? "triageAccepted"
      : qualification?.freshness === "stale"
        ? "triageStale"
        : qualification?.sourceFailure ||
            qualification?.candidate?.publicationReason ===
              "qualification_source_failed"
          ? "triageFailed"
          : qualification?.decision && qualification.decision !== "ready"
            ? "triageNegative"
            : "triageMissing";

  async function loadMoreHosts(): Promise<void> {
    if (!moreHostCursor || loadingHosts) return;
    hostPageRequestRef.current?.abort();
    const controller = new AbortController();

    hostPageRequestRef.current = controller;
    setLoadingHosts(true);
    setHostPageError(false);
    try {
      const query = new URLSearchParams({ taskId, cursor: moreHostCursor });
      const response = await fetch(`/api/task-launch-intents/hosts?${query}`, {
        signal: controller.signal,
        cache: "no-store",
      });

      if (!response.ok) {
        if (
          [401, 403, 404].includes(response.status) &&
          !controller.signal.aborted
        ) {
          // A preview authorized before this refusal cannot restore host choices.
          previewRequestRef.current?.abort();
          resetHostChoices();
          setPreview(null);
          setPreviewEnforcement(null);
          setPreviewRefusal(null);
          setPreviewFailed(true);
        }
        throw new Error("Supervisor choices could not be refreshed");
      }
      const payload: unknown = await response.json();
      const hosts =
        payload &&
        typeof payload === "object" &&
        "hosts" in payload &&
        Array.isArray(payload.hosts)
          ? payload.hosts.filter(
              (host): host is { id: string; displayName: string } =>
                Boolean(host) &&
                typeof host === "object" &&
                typeof (host as { id?: unknown }).id === "string" &&
                typeof (host as { displayName?: unknown }).displayName ===
                  "string",
            )
          : null;
      const nextCursor =
        payload &&
        typeof payload === "object" &&
        "nextCursor" in payload &&
        (typeof payload.nextCursor === "string" || payload.nextCursor === null)
          ? payload.nextCursor
          : undefined;

      if (!hosts || nextCursor === undefined)
        throw new Error("Supervisor choices invalid");
      if (!controller.signal.aborted) {
        setExtraHosts((current) => ({
          hosts: [...(current?.hosts ?? []), ...hosts],
          nextCursor,
        }));
      }
    } catch {
      if (!controller.signal.aborted) setHostPageError(true);
    } finally {
      if (hostPageRequestRef.current === controller) {
        hostPageRequestRef.current = null;
        setLoadingHosts(false);
      }
    }
  }

  function resetPreview(): void {
    setRefreshedAfterConflict(true);
    setSubmittedSettingsToken(null);
    setPreviewFailed(false);
    setReload((value) => value + 1);
  }

  function newLaunch(): void {
    intent.clearCompleted();
    hostPageRequestRef.current?.abort();
    hostPageRequestRef.current = null;
    setReplacement(null);
    resetHostChoices();
    resetPreview();
  }

  return (
    <div className="flex flex-col gap-2">
      <Button
        aria-controls={controlId}
        aria-expanded={open}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => {
          if (!open && !tracking) resetPreview();
          setOpen(!open);
        }}
      >
        {label}
      </Button>
      {open ? (
        <section
          aria-label={t("agent.title")}
          className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-soft bg-paper p-3"
          id={controlId}
        >
          {tracking && intent.versionedReceipt ? (
            <VersionedTaskLaunchStatus
              busy={intent.busy}
              intent={intent}
              open={open}
              receipt={intent.versionedReceipt}
              replacementBlocker={missingPlacement && !trackingOnly ? t(previewFailed ? "optionsError" : "loading") : undefined}
              onReplace={trackingOnly ? undefined : (receipt) => {
                setReplacement({
                  intentId: receipt.requestId,
                  stateVersion: receipt.stateVersion,
                  versioned: true,
                  placement: trackedPlacement,
                });
                if (trackedPlacement) {
                  setExecutionHostChoice(
                    trackedPlacement.kind === "pinned"
                      ? trackedPlacement.executionHostId
                      : "anyEligible",
                  );
                } else {
                  setExecutionHostChoice("");
                }
                setHostChoiceTouched(false);
                resetPreview();
              }}
              onReset={trackingOnly ? undefined : newLaunch}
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
              onNewLaunch={trackingOnly ? undefined : newLaunch}
              onRefresh={intent.refresh}
              onReplace={trackingOnly ? undefined : () => {
                if (intent.receipt) {
                  setReplacement({
                    intentId: intent.receipt.intentId,
                    stateVersion: intent.receipt.stateVersion,
                  });
                  resetPreview();
                }
              }}
              onRetryRequest={intent.retryRequest}
            />
          ) : (
            <>
              <p className="text-sm font-semibold">{t("agent.title")}</p>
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
              {preview?.snapshot.target ? (
                <SelectField
                  disabled={intent.busy}
                  label={t("agent.runner")}
                  options={[
                    { value: "", label: t("agent.runnerDefault") },
                    ...preview.snapshot.target.runners.map((runner) => ({
                      value: runner.id,
                      label: `${runner.capabilityAgent} · ${runner.model}`,
                    })),
                  ]}
                  size="sm"
                  value={runnerId}
                  onChange={(value) => {
                    setRunnerId(value);
                    resetPreview();
                  }}
                />
              ) : null}
              {showHostSelector ? (
                <div className="flex flex-col gap-1">
                  <SelectField
                    disabled={intent.busy}
                    label={t("executionHost")}
                    options={[
                      {
                        value: "",
                        label: defaultHostName
                          ? t("executionHostDefaultNamed", {
                              name: defaultHostName,
                            })
                          : t("executionHostDefault"),
                      },
                      ...(latestSnapshot?.placementV2 ||
                        replacementCurrent?.versioned
                        ? [
                            {
                              value: "anyEligible",
                              label: t("executionHostAutomatic"),
                            },
                          ]
                        : []),
                      ...unavailablePinnedOption,
                      ...hostChoices.map((host) => ({
                        value: host.id,
                        label: host.displayName,
                      })),
                    ]}
                    size="sm"
                    value={effectiveHostSelectValue}
                    onChange={(value) => {
                      setExecutionHostChoice(value);
                      setHostChoiceTouched(true);
                      resetPreview();
                    }}
                  />
                  {moreHostCursor ? (
                    <Button
                      disabled={intent.busy || loadingHosts}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => void loadMoreHosts()}
                    >
                      {t("executionHostMore")}
                    </Button>
                  ) : null}
                  {hostPageError ? (
                    <p className="text-xs text-danger" role="alert">
                      {t("executionHostPageUnavailable")}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {!showHostSelector && hostPageError ? (
                <p className="text-xs text-danger" role="alert">
                  {t("executionHostPageUnavailable")}
                </p>
              ) : null}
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
              {currentPreview?.competingLaunch ? (
                <p role="status">{t("admission.reason.alreadyReserved")}</p>
              ) : null}
              {currentPreview?.target ? (
                <>
                  {currentPreview.target.flowRefId ? (
                    <p>
                      {t("flow")}: {currentPreview.target.flowRefId}
                    </p>
                  ) : null}
                  <p role="status">
                    {t("agent.selectedModel", {
                      model: currentPreview.target.sessions
                        .map((slot) => slot.model)
                        .join(", "),
                    })}
                  </p>
                  <p>
                    {t("admission.revision")}: {currentPreview.taskRevision}
                  </p>
                  <dl className="grid gap-2 text-sm sm:grid-cols-3">
                    <div>
                      <dt className="text-mute">{t("admission.delivery")}</dt>
                      <dd>
                        {t(
                          publishesBranch
                            ? "strategyPublishBranch"
                            : currentPreview.target.deliveryPolicy.strategy ===
                                "pull_request"
                              ? "strategyPullRequest"
                              : currentPreview.target.deliveryPolicy
                                    .strategy === "rebase_merge"
                                ? "strategyRebaseMerge"
                                : currentPreview.target.deliveryPolicy
                                      .strategy === "ai_rebase_merge"
                                  ? "strategyAiRebaseMerge"
                                  : "strategyMerge",
                        )}
                      </dd>
                    </div>
                    {!publishesBranch ? (
                      <div>
                        <dt className="text-mute">{t("admission.target")}</dt>
                        <dd>{currentPreview.target.targetBranch}</dd>
                      </div>
                    ) : null}
                    <div>
                      <dt className="text-mute">{t("admission.promotion")}</dt>
                      <dd>
                        {t(
                          publishesBranch ||
                            (currentPreview.target.autoPromote &&
                              currentPreview.target.deliveryPolicy.trigger ===
                                "auto_on_ready")
                            ? "triggerAutoOnReady"
                            : "triggerManual",
                        )}
                      </dd>
                    </div>
                  </dl>
                  <p role="note">{t(`admission.${explanation}`)}</p>
                  {currentPreview.target.continuationSupport &&
                  !currentPreview.target.continuationSupport
                    .humanQuestionsSupported ? (
                    <p
                      className="rounded-md border border-line bg-ivory/60 px-2.5 py-1.5 text-xs text-ink-2"
                      role="note"
                    >
                      {t("assignedAgentPreP3Notice")}
                    </p>
                  ) : currentPreview.target.continuationSupport &&
                    currentPreview.target.continuationSupport
                      .writableResumeSupported === false ? (
                    <p
                      className="rounded-md border border-attention/40 bg-attention-soft px-2.5 py-1.5 text-xs text-attention"
                      role="note"
                    >
                      {t("writableResumeUnsupportedNotice")}
                    </p>
                  ) : null}
                  {qualification?.sourceFailure ? (
                    <TaskQualificationSourceFailureNotice
                      failure={qualification.sourceFailure}
                    />
                  ) : null}
                </>
              ) : !previewFailed ? (
                <p role="status">{t("loading")}</p>
              ) : null}
              {replacementCurrent ? (
                <p role="note">{t("admission.replaceHint")}</p>
              ) : null}
              {!previewFailed && currentPreview?.isolation?.slots.length ? (
                <LaunchIsolationPreview
                  isolation={currentPreview.isolation}
                  slotsMeta={currentPreview.target?.sessions.map((slot) => ({
                    slotKey: slot.sessionName,
                    label: slot.sessionName,
                  }))}
                />
              ) : null}
              {!previewFailed &&
              blockedIsolationSlot?.action === "choose_host" &&
              hostChoices.length === 0 ? (
                <p className="text-xs text-mute" role="note">
                  {t("executionHostUnavailableHint")}
                </p>
              ) : null}
              {!previewFailed &&
              currentLaunchRefusal &&
              !blockedIsolationSlot?.reason ? (
                <p className="text-xs text-danger" role="alert">
                  {t(taskLaunchReasonKey(currentLaunchRefusal))}
                </p>
              ) : null}
              {previewFailed ? (
                <div>
                  {enforcementRefusal ? (
                    <TaskEnforcementRefusalNotice
                      refusal={enforcementRefusal}
                    />
                  ) : currentPreviewRefusal ? (
                    <p role="alert">
                      {t(taskLaunchReasonKey(currentPreviewRefusal))}
                    </p>
                  ) : (
                    <p role="alert">{t("optionsError")}</p>
                  )}
                  <Button
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={resetPreview}
                  >
                    {t("retryPreview")}
                  </Button>
                </div>
              ) : null}
              {intent.errorReason === "flow_settings_enforcement_refused" &&
              intent.enforcementRefusal ? (
                <TaskEnforcementRefusalNotice
                  refusal={intent.enforcementRefusal}
                />
              ) : intentErrorPublicReason &&
                !(
                  intent.errorReason === "launch_settings_changed" &&
                  refreshedAfterConflict
                ) ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-danger" role="alert">
                    {t(taskLaunchReasonKey(intentErrorPublicReason))}
                  </p>
                  {settingsStale ? (
                    <Button
                      disabled={intent.busy}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={resetPreview}
                    >
                      {t("refreshPreview")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <Button
                disabled={createDisabled}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void launch()}
              >
                {t("createRun")}
              </Button>
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
