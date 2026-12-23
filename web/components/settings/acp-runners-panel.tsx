"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { IsolationState } from "@/lib/execution-isolation/settings";
import type { ReactElement } from "react";

import {
  CheckCircleIcon,
  NoSymbolIcon,
  PencilSquareIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { claudeContextWindow } from "../../../runtime/acp-context";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { ADAPTER_UI } from "@/lib/acp-runners/adapter-ui";
import { apiErrorText, readApiError, readApiErrorBody } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import {
  AcpRunnerModal,
  type PresetRow as ModalPresetRow,
  type RunnerRow,
} from "@/components/settings/acp-runner-modal";
import { AddButton } from "@/components/settings/add-button";

export type { RunnerRow };

type PresetRow = ModalPresetRow & {
  readinessStatus: "Ready" | "NotReady";
  readinessReasons: readonly string[];
};

type Props = {
  defaultRunnerId: string | null;
  presets: PresetRow[];
  runners: RunnerRow[];
  unavailableAdapters?: readonly AdapterId[];
};

type ReadinessLabels = {
  ready: string;
  notReady: string;
  unknown: string;
  ambient: string;
};

// ADR-094: readiness is shown as a color dot + tooltip, never a hardcoded
// label. A Ready native runner without explicit credential env refs
// (`anthropic`, `openai`, `agent_native`, or keyless `google_gemini`) is only
// binary-available (no credential check), so its tooltip says so rather than
// an unqualified "Ready".
function statusDot(runner: RunnerRow, labels: ReadinessLabels): ReactElement {
  const { readinessStatus, provider, readinessReasons } = runner;
  const isNativeAmbient =
    readinessStatus === "Ready" &&
    (provider.kind === "anthropic" ||
      provider.kind === "openai" ||
      provider.kind === "agent_native" ||
      (provider.kind === "google_gemini" && !provider.apiKey));
  const tone =
    readinessStatus === "Ready"
      ? "bg-good"
      : readinessStatus === "NotReady"
        ? "bg-attention"
        : "bg-mute";
  const statusLabel =
    readinessStatus === "Ready"
      ? isNativeAmbient
        ? labels.ambient
        : labels.ready
      : readinessStatus === "NotReady"
        ? labels.notReady
        : labels.unknown;
  const title =
    readinessStatus === "NotReady" && readinessReasons.length > 0
      ? readinessReasons.join("; ")
      : statusLabel;

  return (
    <span
      aria-label={title}
      className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${tone}`}
      role="img"
      title={title}
    />
  );
}

function patchJson(url: string, body: object): Promise<Response> {
  return fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function AcpRunnersPanel({
  defaultRunnerId,
  presets,
  runners,
  unavailableAdapters,
}: Props): ReactElement {
  const t = useTranslations("settings");
  const tApi = useTranslations("apiErrors");
  const contextText = useTranslations("contextUsage");
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [selectedDefaultRunnerId, setSelectedDefaultRunnerId] = useState(
    defaultRunnerId ?? "",
  );

  // The saved default changes underneath this client state on every
  // router.refresh() (a reconcile or a save), so follow the prop instead of
  // keeping the value captured at mount; "" (not set) must stay selectable.
  const [followedDefault, setFollowedDefault] = useState(defaultRunnerId);

  if (followedDefault !== defaultRunnerId) {
    setFollowedDefault(defaultRunnerId);
    setSelectedDefaultRunnerId(defaultRunnerId ?? "");
  }
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<RunnerRow | null>(null);
  const [reloadedIsolation, setReloadedIsolation] = useState<
    Record<string, IsolationState>
  >({});
  const [followedRunners, setFollowedRunners] = useState(runners);

  if (followedRunners !== runners) {
    setFollowedRunners(runners);
    setReloadedIsolation({});
  }
  const [usePresetId, setUsePresetId] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(
    null,
  );

  const [deleteError, setDeleteError] = useState<string | null>(null);

  const refresh = (): void => startTransition(() => router.refresh());
  const effectiveEditing = editing
    ? (() => {
        const latest =
          runners.find((runner) => runner.id === editing.id) ?? editing;
        const freshIsolation = reloadedIsolation[latest.id];

        if (
          freshIsolation &&
          (!latest.isolation || freshIsolation.revision > latest.isolation.revision)
        ) {
          return { ...latest, isolation: freshIsolation };
        }

        return latest;
      })()
    : null;
  const defaultRunner = runners.find(
    (runner) => runner.id === selectedDefaultRunnerId,
  );
  const readinessLabels: ReadinessLabels = {
    ready: t("readinessReady"),
    notReady: t("readinessNotReady"),
    unknown: t("readinessUnknown"),
    ambient: t("readinessAmbient"),
  };

  async function saveDefaultRunner(): Promise<void> {
    setPending("default");
    setError(null);
    try {
      const res = await patchJson("/api/admin/acp-runners", {
        defaultRunnerId: selectedDefaultRunnerId,
      });

      if (!res.ok) {
        setError(await readApiError(res, tApi));

        return;
      }

      refresh();
    } catch {
      setError(tApi("requestFailed"));
    } finally {
      setPending(null);
    }
  }

  async function setRunnerEnabled(
    runnerId: string,
    enabled: boolean,
  ): Promise<void> {
    setPending(runnerId);
    setError(null);
    try {
      const res = await patchJson(
        `/api/admin/acp-runners/${encodeURIComponent(runnerId)}`,
        { enabled },
      );

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        setError(
          failure?.code === "CONFLICT" && !enabled
            ? t("runnerDisableReferenced")
            : apiErrorText(failure, tApi),
        );

        return;
      }

      refresh();
    } catch {
      setError(tApi("requestFailed"));
    } finally {
      setPending(null);
    }
  }

  async function deleteRunner(runnerId: string): Promise<void> {
    if (pending !== null) return;

    setPending(runnerId);
    setDeleteError(null);

    try {
      const res = await fetch(
        `/api/admin/acp-runners/${encodeURIComponent(runnerId)}`,
        {
          method: "DELETE",
        },
      );

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        setDeleteError(
          failure?.code === "CONFLICT"
            ? t("runnerDeleteReferenced")
            : apiErrorText(failure, tApi),
        );

        return;
      }

      setConfirmingDeleteId(null);
      refresh();
    } catch {
      setDeleteError(tApi("requestFailed"));
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="mt-8 first:mt-0">
      <div className="mb-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <SelectField
            className="min-w-[260px] flex-1"
            label={t("platformDefaultRunner")}
            options={[
              ...(!defaultRunnerId
                ? [
                    {
                      value: "",
                      label: t("platformDefaultUnset"),
                      disabled: true,
                    },
                  ]
                : []),
              ...runners.map((runner) => ({
                value: runner.id,
                label: runner.id,
                disabled: !runner.enabled || runner.readinessStatus !== "Ready",
              })),
            ]}
            size="sm"
            value={selectedDefaultRunnerId}
            onChange={setSelectedDefaultRunnerId}
          />
          <Button
            disabled={
              pending !== null ||
              !defaultRunner ||
              !defaultRunner.enabled ||
              defaultRunner.readinessStatus !== "Ready" ||
              selectedDefaultRunnerId === defaultRunnerId
            }
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void saveDefaultRunner()}
          >
            {t("save")}
          </Button>
          <AddButton
            label={t("addRunner")}
            onClick={() => {
              setUsePresetId(null);
              setCreating(true);
            }}
          />
        </div>
        {error ? (
          <p className="m-0 text-[12px] leading-[1.45] text-danger">{error}</p>
        ) : null}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[860px] border-collapse text-left">
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-4 py-3">{t("colId")}</th>
              <th className="px-4 py-3">{t("colAdapter")}</th>
              <th className="px-4 py-3">{t("colModel")}</th>
              <th className="px-4 py-3">{t("colProvider")}</th>
              <th className="px-4 py-3">{t("colPolicy")}</th>
              <th className="px-4 py-3">{t("colReadiness")}</th>
              <th className="px-4 py-3">{t("colEnabled")}</th>
              <th className="px-4 py-3 text-right">{t("colActions")}</th>
            </tr>
          </thead>
          <tbody>
            {runners.map((runner) => (
              <tr
                key={runner.id}
                className="border-b border-line align-middle last:border-b-0 text-[12px]"
              >
                <td className="px-4 py-3 font-mono font-semibold text-ink">
                  {runner.id}
                </td>
                <td className="px-4 py-3 text-ink-2">
                  {ADAPTER_UI[runner.adapter]?.label ?? runner.adapter}
                </td>
                <td className="px-4 py-3 font-mono text-ink-2">
                  {runner.model}
                </td>
                <td className="px-4 py-3 text-ink-2">{runner.provider.kind}</td>
                <td className="px-4 py-3 text-ink-2">
                  {runner.permissionPolicy}
                </td>
                <td className="px-4 py-3">
                  {statusDot(runner, readinessLabels)}
                  {claudeContextWindow({
                    adapter: runner.adapter,
                    providerKind: runner.provider.kind,
                    configured: runner.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS,
                  }).windowAdvisory ? (
                    <p
                      className="mt-1 text-xs text-amber"
                      title={contextText("windowGuidance")}
                    >
                      {contextText("unverified")}
                    </p>
                  ) : null}
                </td>
                <td className="px-4 py-3 text-ink-2">
                  {runner.enabled ? "✓" : "—"}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center justify-end gap-1.5">
                    <Button
                      isIconOnly
                      aria-label={t("editAction")}
                      disabled={pending !== null}
                      size="sm"
                      title={t("editAction")}
                      type="button"
                      variant="secondary"
                      onClick={() => setEditing(runner)}
                    >
                      <PencilSquareIcon
                        aria-hidden="true"
                        className="h-4 w-4"
                      />
                    </Button>
                    <Button
                      disabled={
                        pending !== null ||
                        (runner.id === defaultRunnerId && runner.enabled)
                      }
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        void setRunnerEnabled(runner.id, !runner.enabled)
                      }
                    >
                      {runner.enabled ? (
                        <NoSymbolIcon aria-hidden="true" className="h-4 w-4" />
                      ) : (
                        <CheckCircleIcon
                          aria-hidden="true"
                          className="h-4 w-4"
                        />
                      )}
                      {runner.enabled ? t("disable") : t("enable")}
                    </Button>
                    <Button
                      isIconOnly
                      aria-label={t("deleteRunner")}
                      disabled={pending !== null}
                      size="sm"
                      title={t("deleteRunner")}
                      type="button"
                      variant="danger-soft"
                      onClick={() => {
                        setDeleteError(null);
                        setConfirmingDeleteId(runner.id);
                      }}
                    >
                      <TrashIcon aria-hidden="true" className="h-4 w-4" />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <details className="mt-4 border-t border-line pt-4">
        <summary className="cursor-pointer list-none font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute hover:text-ink-2">
          {t("providerPresetsReference")}
        </summary>
        <ul className="mt-3 grid list-none gap-1.5 p-0">
          {presets.map((preset) => (
            <li
              key={preset.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line bg-paper px-3 py-2"
            >
              <div className="min-w-0">
                <div className="truncate text-[12px] font-semibold text-ink">
                  {preset.id}
                </div>
                <div className="mt-0.5 font-mono text-[11px] leading-[1.4] text-mute">
                  {preset.adapter} · {preset.model} · {preset.provider.kind}
                  {preset.permissionPolicy === "dangerously_skip_permissions"
                    ? " · dangerous"
                    : ""}
                </div>
              </div>
              <Button
                className="shrink-0"
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  setUsePresetId(preset.id);
                  setCreating(true);
                }}
              >
                {t("usePreset")}
              </Button>
            </li>
          ))}
        </ul>
      </details>

      {confirmingDeleteId ? (
        <ConfirmDeleteDialog
          body={t("deleteConfirm", { id: confirmingDeleteId })}
          busy={pending !== null}
          cancelLabel={t("cancel")}
          confirmLabel={t("deleteRunner")}
          error={deleteError}
          testId="runner-row-delete-confirm"
          title={t("deleteRunnerTitle")}
          onClose={() => setConfirmingDeleteId(null)}
          onConfirm={() => void deleteRunner(confirmingDeleteId)}
        />
      ) : null}
      {creating || effectiveEditing ? (
        <AcpRunnerModal
          initialPresetId={usePresetId ?? undefined}
          mode={effectiveEditing ? "edit" : "create"}
          presets={presets}
          runner={effectiveEditing ?? undefined}
          unavailableAdapters={unavailableAdapters}
          onClose={() => {
            setCreating(false);
            setEditing(null);
            setUsePresetId(null);
          }}
          onRefresh={refresh}
          onRunnerIsolationReloaded={(runnerId, isolation) =>
            setReloadedIsolation((current) => ({
              ...current,
              [runnerId]: isolation,
            }))
          }
          onSaved={refresh}
        />
      ) : null}
    </section>
  );
}
