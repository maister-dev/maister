"use client";

import type { ReactElement } from "react";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

export type HostChoice = Readonly<{ id: string; displayName: string }>;

type ReplacementSummary = Readonly<{
  versioned?: true;
  placement?: TaskLaunchPlacementPolicy;
}> | null;

export function useTaskAgentLaunchHosts({
  taskId,
  allowEnrolledHosts,
  latestSnapshot,
  replacementCurrent,
  hostChoiceTouched,
  executionHostChoice,
  onUnauthorized,
}: {
  taskId: string;
  allowEnrolledHosts: boolean;
  latestSnapshot: TaskLaunchOptionsSnapshot | null;
  replacementCurrent: ReplacementSummary;
  hostChoiceTouched: boolean;
  executionHostChoice: string;
  onUnauthorized: () => void;
}) {
  const [extraHosts, setExtraHosts] = useState<{
    hosts: ReadonlyArray<HostChoice>;
    nextCursor: string | null;
  } | null>(null);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [hostPageError, setHostPageError] = useState(false);
  const hostPageRequestRef = useRef<AbortController | null>(null);

  const enrolledChoices = useMemo(() => {
    if (!allowEnrolledHosts) return [];
    const merged = [
      ...(latestSnapshot?.enrolledChoices ?? []),
      ...(extraHosts?.hosts ?? []),
    ];
    const unique = new Map<string, HostChoice>();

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
    const unique = new Map<string, HostChoice>();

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

  const pinnedHostId =
    effectiveHostSelectValue && effectiveHostSelectValue !== "anyEligible"
      ? effectiveHostSelectValue
      : undefined;

  function abortHostPage(): void {
    hostPageRequestRef.current?.abort();
    hostPageRequestRef.current = null;
  }

  function resetHostPage(): void {
    setExtraHosts(null);
    setLoadingHosts(false);
    setHostPageError(false);
  }

  function clearHostPageError(): void {
    setHostPageError(false);
  }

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
          onUnauthorized();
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
              (host): host is HostChoice =>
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

  return {
    hostChoices,
    moreHostCursor,
    defaultHostName,
    showHostSelector,
    effectiveHostSelectValue,
    pinnedHostId,
    loadingHosts,
    hostPageError,
    abortHostPage,
    resetHostPage,
    clearHostPageError,
    loadMoreHosts,
  };
}

export function TaskAgentLaunchHostPicker({
  busy,
  showHostSelector,
  defaultHostName,
  includeAutomaticOption,
  pinnedHostId,
  hostChoices,
  effectiveHostSelectValue,
  moreHostCursor,
  loadingHosts,
  hostPageError,
  onSelectHost,
  onLoadMoreHosts,
}: {
  busy: boolean;
  showHostSelector: boolean;
  defaultHostName: string | null;
  includeAutomaticOption: boolean;
  pinnedHostId: string | undefined;
  hostChoices: ReadonlyArray<HostChoice>;
  effectiveHostSelectValue: string;
  moreHostCursor: string | null;
  loadingHosts: boolean;
  hostPageError: boolean;
  onSelectHost: (value: string) => void;
  onLoadMoreHosts: () => void;
}): ReactElement {
  const t = useTranslations("launch");
  const unavailablePinnedOption =
    pinnedHostId && !hostChoices.some((host) => host.id === pinnedHostId)
      ? [
          {
            value: pinnedHostId,
            label: t("admission.reason.executionHostUnavailable"),
            disabled: true,
          },
        ]
      : [];

  return (
    <>
      {showHostSelector ? (
        <div className="flex flex-col gap-1">
          <SelectField
            disabled={busy}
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
              ...(includeAutomaticOption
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
            onChange={onSelectHost}
          />
          {moreHostCursor ? (
            <Button
              disabled={busy || loadingHosts}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onLoadMoreHosts}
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
    </>
  );
}
