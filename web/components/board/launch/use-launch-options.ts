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
  launchPreviewMatches,
} from "@/components/board/launch/launch-pure";

export function useLaunchOptions({
  taskId,
  open,
  forceRelaunch,
  scheduleMode,
  busy,
  intent,
  statusUnavailableMessage,
  executionHostPageUnavailableMessage,
  packageMessages,
  setBusy,
  setError,
  onOptionsLoaded,
}: {
  taskId: string;
  open: boolean;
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
  onOptionsLoaded: (payload: LaunchOptions) => void;
}) {
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [extraHosts, setExtraHosts] = useState<{
    hosts: NonNullable<LaunchOptions["enrolledChoices"]>;
    nextCursor: string | null;
  } | null>(null);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const hostPageRequest = useRef<AbortController | null>(null);

  useEffect(() => () => hostPageRequest.current?.abort(), []);

  const [optionsError, setOptionsError] = useState(false);
  const loadingOptions = open && options === null && !optionsError;
  const [previewSelection, setPreviewSelection] =
    useState<LaunchPreviewSelection | null>(null);
  const [previewRequestVersion, setPreviewRequestVersion] = useState(0);
  const [flowId, setFlowId] = useState("");
  const [executionHostId, setExecutionHostId] = useState<string>();
  const [projectDefault, setProjectDefault] =
    useState<TaskLaunchPlacementPolicy>();
  const previewHostId = scheduleMode ? undefined : executionHostId;
  const [flowRunnerDraft, setFlowRunnerDraft] =
    useState<FlowRunnerDraft | null>(null);
  const draftKey = flowRunnerDraft ? JSON.stringify(flowRunnerDraft) : "";
  const runnerId =
    flowRunnerDraft?.primaryRunnerId ?? options?.selectedRunnerId ?? "";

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
    setExtraHosts(null);
    setLoadingHosts(false);
    setFlowRunnerDraft(null);
    setOptions(null);
    setPreviewSelection(null);
    setExecutionHostId(undefined);
  }, []);

  const retryPreview = useCallback((): void => {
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
    if (!open || options) return;

    const controller = new AbortController();

    fetch(`/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));

        return (await res.json()) as LaunchOptions;
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setOptions(payload);
        setProjectDefault(payload.placementV2);
        setFlowId(payload.selectedFlowId);
        setPreviewSelection({
          flowId: payload.selectedFlowId,
          runnerId: payload.selectedRunnerId ?? "",
        });
        onOptionsLoaded(payload);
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
        setOptionsError(true);
      });

    return () => controller.abort();
  }, [open, options, taskId, previewRequestVersion, onOptionsLoaded]);

  useEffect(() => {
    if (
      !open ||
      !options ||
      launchPreviewMatches(previewSelection, {
        flowId,
        runnerId,
        executionHostId: previewHostId,
        packageVersions: packagePreview,
        draftKey,
      })
    )
      return;

    const controller = new AbortController();
    const query = new URLSearchParams({ taskId });

    if (flowId) query.set("flowId", flowId);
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
        if (!response.ok) throw new Error(String(response.status));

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
        if (controller.signal.aborted) return;
        const resolvedRunnerId =
          flowRunnerDraft?.primaryRunnerId ?? payload.selectedRunnerId ?? "";

        if (!previewHostId) setProjectDefault(payload.placementV2);
        setOptions({
          ...payload,
          selectedFlowId: options.selectedFlowId,
          selectedRunnerId: flowRunnerDraft?.primaryRunnerId
            ? options.selectedRunnerId
            : payload.selectedRunnerId,
        });
        setPreviewSelection({
          flowId,
          runnerId: resolvedRunnerId,
          executionHostId: previewHostId,
          packageVersions: packagePreview,
          draftKey,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setOptionsError(true);
      });

    return () => controller.abort();
  }, [
    open,
    options,
    previewSelection,
    flowId,
    runnerId,
    previewHostId,
    packagePreview,
    draftKey,
    flowRunnerDraft,
    taskId,
    previewRequestVersion,
  ]);

  const previewPending =
    options !== null &&
    !launchPreviewMatches(previewSelection, {
      flowId,
      runnerId,
      executionHostId: previewHostId,
      packageVersions: packagePreview,
      draftKey,
    });

  const runnerTargetPending =
    previewSelection?.flowId !== flowId ||
    (previewSelection?.packageVersions ?? "") !== packagePreview;

  const chooseRunnerForLaunch = useCallback(
    (slotKey: string | null, value: string): void => {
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
    [flowRunnerDraft, options?.selectedFlowRevisionId],
  );

  const moreHostCursor = extraHosts
    ? extraHosts.nextCursor
    : options?.enrolledChoicesCursor;

  const loadMoreHosts = useCallback(async (): Promise<void> => {
    if (!moreHostCursor || loadingHosts) return;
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
        if ([401, 403, 404].includes(response.status)) {
          setExtraHosts(null);
          setOptions(null);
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
      if (!controller.signal.aborted) setLoadingHosts(false);
    }
  }, [
    executionHostPageUnavailableMessage,
    loadingHosts,
    moreHostCursor,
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
