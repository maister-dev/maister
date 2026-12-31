"use client";

import type {
  FlowRunnerDraft,
  TaskLaunchPlacementPolicy,
} from "@/lib/tasks/launch-schema";
import type {
  AvailablePackageVersion,
  LaunchOptions,
  LaunchPreviewSelection,
  VersionChoice,
} from "@/components/board/launch/launch-pure";
import type { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  deriveInitialDisclosureState,
  launchHostValue,
  launchPreviewMatches,
} from "@/components/board/launch/launch-pure";
import { readApiErrorBody } from "@/lib/api-error";
import {
  isIsolationLaunchReason,
  taskLaunchPublicReason,
  taskLaunchReasonKey,
} from "@/lib/tasks/launch-reason";

async function launchOptionsErrorKey(response: Response): Promise<string> {
  const body = await readApiErrorBody(response);
  const reason = body?.details?.reason;

  return typeof reason === "string" && isIsolationLaunchReason(reason)
    ? taskLaunchReasonKey(taskLaunchPublicReason(body?.code, reason))
    : "optionsError";
}

export function useLaunchOptions({
  taskId,
  open,
  tracking,
  forceRelaunch,
  scheduleMode,
  busy,
  intent,
  statusUnavailableMessage,
  executionHostPageUnavailableMessage,
  packageMessages,
  setBusy,
  setError,
}: {
  taskId: string;
  open: boolean;
  tracking: boolean;
  forceRelaunch: boolean;
  scheduleMode: boolean;
  busy: boolean;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  statusUnavailableMessage: string;
  executionHostPageUnavailableMessage: string;
  packageMessages: {
    setupFailed: string;
    packageForbidden: string;
    packageConflict: string;
    setupPartial: string;
    setupApplied: string;
    setupUnknown: string;
  };
  setBusy: (value: boolean) => void;
  setError: (value: string | null) => void;
}) {
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [extraHosts, setExtraHosts] = useState<{
    hosts: NonNullable<LaunchOptions["enrolledChoices"]>;
    nextCursor: string | null;
  } | null>(null);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const hostPageRequest = useRef<AbortController | null>(null);

  useEffect(() => () => hostPageRequest.current?.abort(), []);

  const [optionsErrorKey, setOptionsError] = useState<string | false>(false);
  const optionsError = Boolean(optionsErrorKey);
  const [submittedSettingsToken, setSubmittedSettingsToken] = useState<
    string | null
  >(null);
  const settingsStale =
    intent.errorReason === "launch_settings_changed" &&
    submittedSettingsToken !== null &&
    submittedSettingsToken === options?.settingsToken;
  const loadingOptions = open && options === null && !optionsError;
  const [previewSelection, setPreviewSelection] =
    useState<LaunchPreviewSelection | null>(null);
  const [previewRequestVersion, setPreviewRequestVersion] = useState(0);
  const [flowId, setFlowId] = useState("");
  const [executionHostId, setExecutionHostId] = useState<string>();
  const [projectDefault, setProjectDefault] =
    useState<TaskLaunchPlacementPolicy>();
  // Check replacement eligibility against the request's actual placement.
  // The project default can be ineligible even when a pinned host is valid.
  const tracked = tracking ? intent.versionedReceipt : null;
  const trackedPlacement = tracked && "placement" in tracked
    ? tracked.placement
    : tracked?.kind === "held" && tracked.requestId === options?.activeVersionedLaunch?.receipt.requestId
      ? options.activeLaunchPlacement
      : undefined;
  // A worker may hold the request while the dialog stays on the same host.
  // Recheck eligibility for each such decision before offering replacement.
  const heldKey = tracked?.kind === "held" ? `${tracked.requestId}:${tracked.stateVersion}` : undefined;
  const selectedHostId = trackedPlacement ? launchHostValue(trackedPlacement) : executionHostId;
  const previewHostId = scheduleMode ? undefined : selectedHostId;
  const [flowRunnerDraft, setFlowRunnerDraft] =
    useState<FlowRunnerDraft | null>(null);
  const [agentRunnerOverride, setAgentRunnerOverride] = useState<string>("");
  const draftKey = flowRunnerDraft ? JSON.stringify(flowRunnerDraft) : "";
  const runnerId = options?.assignedAgent
    ? agentRunnerOverride || (options.selectedRunnerId ?? "")
    : (flowRunnerDraft?.primaryRunnerId ?? options?.selectedRunnerId ?? "");

  const [packageVersions, setPackageVersions] = useState<
    Record<string, VersionChoice>
  >({});
  const [packageVersionsOpen, setPackageVersionsOpen] = useState(false);
  const [setupNotice, setSetupNotice] = useState<string | null>(null);

  const packagePreview = useMemo(() => {
    const entries = Object.entries(packageVersions)
      .filter(([, choice]) => choice === "try_once")
      .sort(([left], [right]) => left.localeCompare(right));

    return entries.length ? JSON.stringify(Object.fromEntries(entries)) : "";
  }, [packageVersions]);

  const hasPackageSetup = Object.values(packageVersions).some(
    (choice) => choice === "adopt" || choice === "cut_and_adopt",
  );

  const resetOptionsState = useCallback((): void => {
    hostPageRequest.current?.abort();
    hostPageRequest.current = null;
    setSubmittedSettingsToken(null);
    setExtraHosts(null);
    setLoadingHosts(false);
    setFlowRunnerDraft(null);
    setAgentRunnerOverride("");
    setOptions(null);
    setPreviewSelection(null);
    setExecutionHostId(undefined);
  }, []);

  const reportOptionsFailure = useCallback(
    async (response: Response, signal: AbortSignal): Promise<void> => {
      const key = await launchOptionsErrorKey(response);

      if (signal.aborted) return;
      if ([401, 403, 404].includes(response.status)) resetOptionsState();
      setOptionsError(key);
    },
    [resetOptionsState],
  );

  const retryPreview = useCallback((): void => {
    setSubmittedSettingsToken(null);
    setOptionsError(false);
    setPreviewSelection(null);
    setPreviewRequestVersion((version) => version + 1);
  }, []);

  useEffect(() => {
    if (
      forceRelaunch ||
      intent.receipt ||
      intent.versionedReceipt ||
      intent.attempt ||
      intent.errorReason === "launch_not_found"
    )
      return;
    if (options?.activeVersionedLaunch)
      intent.observeLifecycle(options.activeVersionedLaunch);
    else if (options?.activeLaunch) intent.observe(options.activeLaunch);
  }, [
    forceRelaunch,
    options?.activeLaunch,
    options?.activeVersionedLaunch,
    intent.receipt,
    intent.versionedReceipt,
    intent.attempt,
    intent.errorReason,
    intent.observe,
    intent.observeLifecycle,
  ]);

  useEffect(() => {
    if (
      !open ||
      forceRelaunch ||
      intent.errorReason !== "launch_already_reserved"
    )
      return;
    const controller = new AbortController();

    // A competing launch may have committed since the original preview. Show
    // its actual admission basis rather than treating our losing click as accepted.
    void fetch(
      `/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`,
      { signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok)
          throw new Error("Competing task launch status is unavailable");
        const payload = (await response.json()) as LaunchOptions;

        if (controller.signal.aborted) return;
        if (payload.activeVersionedLaunch)
          intent.observeLifecycle(payload.activeVersionedLaunch);
        else if (payload.activeLaunch) intent.observe(payload.activeLaunch);
        else if (payload.competingLaunch) setOptions(payload);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(statusUnavailableMessage);
      });

    return () => controller.abort();
  }, [
    forceRelaunch,
    intent.errorReason,
    intent.observe,
    intent.observeLifecycle,
    open,
    setError,
    statusUnavailableMessage,
    taskId,
  ]);

  useEffect(() => {
    if (!open || options || optionsError) return;

    const controller = new AbortController();

    fetch(`/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          await reportOptionsFailure(res, controller.signal);

          return undefined;
        }

        return (await res.json()) as LaunchOptions;
      })
      .then((payload) => {
        if (payload === undefined || controller.signal.aborted) return;
        setOptions(payload);
        setProjectDefault(payload.placementV2);
        setFlowId(payload.selectedFlowId);
        setPreviewSelection({
          flowId: payload.selectedFlowId,
          runnerId: payload.selectedRunnerId ?? "",
        });
        setPackageVersions(
          Object.fromEntries(
            (payload.availablePackageVersions ?? []).map((v) => [
              v.packageInstallId,
              "keep" as VersionChoice,
            ]),
          ),
        );
        setPackageVersionsOpen(
          payload.availablePackageVersions.some((version) =>
            deriveInitialDisclosureState({
              hasNewerCut: version.newerVersionLabel !== null,
              hasUncutEdits: version.hasUncutEdits,
            }),
          ),
        );
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setOptionsError("optionsError");
      });

    return () => controller.abort();
  }, [
    open,
    options,
    optionsError,
    taskId,
    previewRequestVersion,
    reportOptionsFailure,
  ]);

  const previewPending =
    options !== null &&
    !launchPreviewMatches(previewSelection, {
      flowId,
      runnerId,
      executionHostId: previewHostId,
      packageVersions: packagePreview,
      draftKey,
      heldKey,
    });

  useEffect(() => {
    if (!open || !options || !previewPending) return;

    const controller = new AbortController();
    const query = new URLSearchParams({ taskId });

    if (flowId) query.set("flowId", flowId);
    if (options.assignedAgent && agentRunnerOverride) {
      query.set("runnerId", agentRunnerOverride);
    }
    if (previewHostId === "anyEligible") query.set("placement", "anyEligible");
    else if (previewHostId) query.set("executionHostId", previewHostId);
    if (packagePreview) query.set("packageVersions", packagePreview);

    const request = flowRunnerDraft
      ? fetch("/api/runs/launch-options", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            taskId,
            flowId,
            ...(previewHostId === "anyEligible"
              ? { placement: { kind: previewHostId } }
              : previewHostId
                ? { executionHostId: previewHostId }
                : {}),
            ...(packagePreview
              ? { packageVersions: JSON.parse(packagePreview) }
              : {}),
            flowRunnerDraft,
          }),
          signal: controller.signal,
        })
      : fetch(`/api/runs/launch-options?${query}`, {
          signal: controller.signal,
        });

    request
      .then(async (response) => {
        if (!response.ok) {
          await reportOptionsFailure(response, controller.signal);

          return undefined;
        }

        if (!flowRunnerDraft) return (await response.json()) as LaunchOptions;
        const result = (await response.json()) as {
          options: LaunchOptions;
          enabledFlowRevisionId: string | null;
        };

        return {
          ...result.options,
          enabledFlowRevisionId: result.enabledFlowRevisionId,
        };
      })
      .then((payload) => {
        if (payload === undefined || controller.signal.aborted) return;
        const resolvedRunnerId = options.assignedAgent
          ? agentRunnerOverride || (payload.selectedRunnerId ?? "")
          : (flowRunnerDraft?.primaryRunnerId ?? payload.selectedRunnerId ?? "");

        if (!previewHostId) setProjectDefault(payload.placementV2);
        setOptions({
          ...payload,
          selectedFlowId: options.selectedFlowId,
          selectedRunnerId:
            flowRunnerDraft?.primaryRunnerId || (options.assignedAgent && agentRunnerOverride)
              ? options.selectedRunnerId
              : payload.selectedRunnerId,
        });
        setPreviewSelection({
          flowId,
          runnerId: resolvedRunnerId,
          executionHostId: previewHostId,
          packageVersions: packagePreview,
          draftKey,
          heldKey,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setOptionsError("optionsError");
      });

    return () => controller.abort();
  }, [
    open,
    options,
    previewPending,
    flowId,
    runnerId,
    agentRunnerOverride,
    previewHostId,
    packagePreview,
    draftKey,
    heldKey,
    flowRunnerDraft,
    taskId,
    previewRequestVersion,
    reportOptionsFailure,
  ]);

  const previewBlocked =
    previewPending ||
    optionsError ||
    settingsStale ||
    options?.isolation?.slots.some((slot) => !slot.eligible) === true;

  const runnerTargetPending =
    previewSelection?.flowId !== flowId ||
    (previewSelection?.packageVersions ?? "") !== packagePreview;

  const chooseRunnerForLaunch = useCallback(
    (slotKey: string | null, value: string): void => {
      if (options?.assignedAgent && slotKey === null) {
        setOptionsError(false);
        // R15: Toggling runner back to the inherited baseline clears the override
        // so preview and submit hash the exact same selection.runnerId (null).
        setAgentRunnerOverride(
          value === (options.selectedRunnerId ?? "") ? "" : value,
        );

        return;
      }
      const flowRevisionId = options?.selectedFlowRevisionId;

      if (!flowRevisionId) return;
      const existing =
        flowRunnerDraft?.flowRevisionId === flowRevisionId
          ? flowRunnerDraft
          : null;
      const slots = { ...existing?.slots };
      const primaryRunnerId =
        slotKey === null ? value : existing?.primaryRunnerId;

      if (slotKey !== null) {
        if (value) slots[slotKey] = value;
        else delete slots[slotKey];
      }
      setOptionsError(false);
      setFlowRunnerDraft(
        primaryRunnerId || Object.keys(slots).length
          ? {
              flowRevisionId,
              ...(primaryRunnerId ? { primaryRunnerId } : {}),
              ...(Object.keys(slots).length ? { slots } : {}),
            }
          : null,
      );
    },
    [flowRunnerDraft, options],
  );

  const moreHostCursor = extraHosts
    ? extraHosts.nextCursor
    : options?.enrolledChoicesCursor;

  const loadMoreHosts = useCallback(async (): Promise<void> => {
    if (!moreHostCursor || loadingHosts) return;
    hostPageRequest.current?.abort();
    const controller = new AbortController();

    hostPageRequest.current = controller;
    setLoadingHosts(true);
    setError(null);
    try {
      const query = new URLSearchParams({ taskId, cursor: moreHostCursor });
      const response = await fetch(`/api/task-launch-intents/hosts?${query}`, {
        signal: controller.signal,
        cache: "no-store",
      });

      if (!response.ok) {
        if (controller.signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) {
          resetOptionsState();
          setOptionsError("executionHostPageUnavailable");

          return;
        }
        throw new Error("Supervisor choices could not be refreshed");
      }
      const page: NonNullable<typeof extraHosts> = await response.json();

      if (!controller.signal.aborted)
        setExtraHosts((current) => ({
          hosts: [...(current?.hosts ?? []), ...page.hosts],
          nextCursor: page.nextCursor,
        }));
    } catch {
      if (!controller.signal.aborted)
        setError(executionHostPageUnavailableMessage);
    } finally {
      if (hostPageRequest.current === controller) {
        hostPageRequest.current = null;
        setLoadingHosts(false);
      }
    }
  }, [
    executionHostPageUnavailableMessage,
    loadingHosts,
    moreHostCursor,
    resetOptionsState,
    setError,
    taskId,
  ]);

  const applyPackageUpdate = useCallback(
    async (pkg: AvailablePackageVersion): Promise<void> => {
      if (!options || !options.canManagePackages || busy) return;
      const choice = packageVersions[pkg.packageInstallId];

      if (choice !== "adopt" && choice !== "cut_and_adopt") return;
      setBusy(true);
      setSetupNotice(null);
      setError(null);
      try {
        if (choice === "adopt" && !pkg.newerCutInstallId) {
          setError(packageMessages.setupFailed);

          return;
        }
        const response = await fetch(
          choice === "adopt"
            ? `/api/projects/${encodeURIComponent(options.task.projectSlug)}/packages/${encodeURIComponent(pkg.attachmentId)}/upgrade`
            : `/api/studio/local-packages/${encodeURIComponent(pkg.localPackageId)}/cut-version`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              choice === "adopt"
                ? { packageInstallId: pkg.newerCutInstallId }
                : { adoptInProjectIds: [options.task.projectId] },
            ),
          },
        );
        const payload = (await response.json()) as {
          adoptions?: Array<{ projectId: string; status: string }>;
        };

        if (!response.ok)
          setError(
            response.status === 403
              ? packageMessages.packageForbidden
              : response.status === 409
                ? packageMessages.packageConflict
                : packageMessages.setupFailed,
          );
        else if (
          choice === "cut_and_adopt" &&
          !payload.adoptions?.some(
            (adoption) =>
              adoption.projectId === options.task.projectId &&
              adoption.status === "adopted",
          )
        )
          setError(packageMessages.setupPartial);
        else setSetupNotice(packageMessages.setupApplied);
      } catch {
        setError(packageMessages.setupUnknown);
      } finally {
        setPackageVersions((current) => ({
          ...current,
          [pkg.packageInstallId]: "keep",
        }));
        retryPreview();
        setBusy(false);
      }
    },
    [busy, options, packageMessages, packageVersions, retryPreview, setBusy, setError],
  );

  const enrolledChoices = useMemo(
    () => [
      ...new Map(
        [...(options?.enrolledChoices ?? []), ...(extraHosts?.hosts ?? [])].map(
          (host) => [host.id, host],
        ),
      ).values(),
    ],
    [extraHosts?.hosts, options?.enrolledChoices],
  );

  return {
    options,
    setOptions,
    optionsError,
    setOptionsError,
    optionsErrorKey,
    settingsStale,
    setSubmittedSettingsToken,
    previewBlocked,
    loadingOptions,
    extraHosts,
    enrolledChoices,
    moreHostCursor,
    loadingHosts,
    loadMoreHosts,
    previewSelection,
    setPreviewSelection,
    previewPending,
    runnerTargetPending,
    retryPreview,
    flowId,
    setFlowId,
    executionHostId,
    setExecutionHostId,
    trackedPlacement,
    projectDefault,
    flowRunnerDraft,
    setFlowRunnerDraft,
    runnerId,
    chooseRunnerForLaunch,
    packageVersions,
    setPackageVersions,
    packageVersionsOpen,
    setPackageVersionsOpen,
    hasPackageSetup,
    setupNotice,
    applyPackageUpdate,
    resetOptionsState,
  };
}
