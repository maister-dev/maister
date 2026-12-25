"use client";

import type { FlowRunnerSlotPreview } from "@/lib/acp-runners/flow-preflight";
import type { LaunchOptions } from "@/components/board/launch/launch-pure";

import { useCallback, useState } from "react";

export type BindingFeedbackState = "saving" | "saved" | "failed" | "unknown";

export function useRunnerBinding({
  options,
  busy,
  pending,
  previewPending,
  optionsError,
  invalidatePreview,
}: {
  options: LaunchOptions | null;
  busy: boolean;
  pending: boolean;
  previewPending: boolean;
  optionsError: boolean;
  invalidatePreview: () => void;
}) {
  const [bindingChoices, setBindingChoices] = useState<Record<string, string>>(
    {},
  );
  const [savingBinding, setSavingBinding] = useState<string | null>(null);
  const [bindingFeedback, setBindingFeedback] = useState<
    Record<string, BindingFeedbackState>
  >({});

  const resetBindings = useCallback((): void => {
    setBindingChoices({});
    setBindingFeedback({});
  }, []);

  const setBindingChoice = useCallback((key: string, value: string): void => {
    setBindingChoices((current) => ({ ...current, [key]: value }));
  }, []);

  const saveRunnerBinding = useCallback(
    async (
      slot: FlowRunnerSlotPreview,
      mappedRunnerId: string,
    ): Promise<void> => {
      const revisionId = options?.selectedFlowRevisionId;

      if (
        !options?.canConfigureRunnerBindings ||
        !revisionId ||
        busy ||
        pending ||
        savingBinding ||
        previewPending ||
        optionsError
      )
        return;

      const key = `${revisionId}:${slot.slotKey}`;

      if (
        mappedRunnerId === (slot.mappedRunnerId ?? "") &&
        bindingFeedback[key] !== "failed" &&
        bindingFeedback[key] !== "unknown"
      )
        return;

      setSavingBinding(key);
      setBindingChoices((current) => ({ ...current, [key]: mappedRunnerId }));
      setBindingFeedback((current) => ({ ...current, [key]: "saving" }));

      try {
        const response = await fetch(
          `/api/projects/${encodeURIComponent(options.task.projectSlug)}/flow-runner-remaps`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              flowRevisionId: revisionId,
              slotKey: slot.slotKey,
              mappedRunnerId: mappedRunnerId || null,
            }),
          },
        );

        if (!response.ok) {
          setBindingFeedback((current) => ({
            ...current,
            [key]: response.status >= 500 ? "unknown" : "failed",
          }));

          return;
        }
        const result = (await response.json()) as {
          remap?: {
            flowRevisionId: string;
            slotKey: string;
            mappedRunnerId: string | null;
          };
        };

        if (
          result.remap?.flowRevisionId !== revisionId ||
          result.remap.slotKey !== slot.slotKey ||
          result.remap.mappedRunnerId !== (mappedRunnerId || null)
        )
          throw new Error("Runner mapping receipt was not confirmed");
        setBindingFeedback((current) => ({ ...current, [key]: "saved" }));
        invalidatePreview();
      } catch {
        setBindingFeedback((current) => ({ ...current, [key]: "unknown" }));
      } finally {
        setSavingBinding(null);
      }
    },
    [
      bindingFeedback,
      busy,
      invalidatePreview,
      options,
      optionsError,
      pending,
      previewPending,
      savingBinding,
    ],
  );

  const checkRunnerBinding = useCallback(
    async (slot: FlowRunnerSlotPreview, selected: string): Promise<void> => {
      const revisionId = options?.selectedFlowRevisionId;

      if (!options?.canConfigureRunnerBindings || !revisionId || savingBinding)
        return;
      const key = `${revisionId}:${slot.slotKey}`;
      const query = new URLSearchParams({ flowRevisionId: revisionId });

      setSavingBinding(key);
      try {
        const response = await fetch(
          `/api/projects/${encodeURIComponent(options.task.projectSlug)}/flow-runner-remaps?${query}`,
          { cache: "no-store" },
        );

        if (!response.ok) return;
        const { remaps } = (await response.json()) as {
          remaps: ReadonlyArray<{
            flowRevisionId: string;
            slotKey: string;
            mappedRunnerId: string | null;
            status: "Mapped" | "Pending";
          }>;
        };
        const confirmed = remaps.some(
          (row) =>
            row.flowRevisionId === revisionId &&
            row.slotKey === slot.slotKey &&
            row.status === (selected ? "Mapped" : "Pending") &&
            row.mappedRunnerId === (selected || null),
        );

        setBindingFeedback((current) => ({
          ...current,
          [key]: confirmed ? "saved" : "failed",
        }));
        invalidatePreview();
      } catch {
        setBindingFeedback((current) => ({ ...current, [key]: "unknown" }));
      } finally {
        setSavingBinding(null);
      }
    },
    [invalidatePreview, options, savingBinding],
  );

  return {
    bindingChoices,
    savingBinding,
    bindingFeedback,
    setBindingChoice,
    saveRunnerBinding,
    checkRunnerBinding,
    resetBindings,
  };
}
