"use client";

import type {
  AdapterId,
  PermissionPolicy,
  ProviderKind,
  RunnerDraft,
} from "@/lib/acp-runners/runner-form";
import type { IsolationState } from "@/lib/execution-isolation/settings";
import type { ReactElement } from "react";

import { TrashIcon } from "@heroicons/react/24/outline";
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { SelectField } from "@/components/ui/select-field";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import {
  KeyValueRows,
  recordFromRows,
  rowsFromRecord,
  type KeyValueRow,
} from "@/components/settings/key-value-rows";
import { ADAPTER_IDS } from "@/lib/acp-runners/adapter-support";
import { ADAPTER_UI } from "@/lib/acp-runners/adapter-ui";
import {
  buildCreateBody,
  buildPatchBody,
  permissionPoliciesForAdapter,
  providerKindsForAdapter,
  validateRunnerDraft,
} from "@/lib/acp-runners/runner-form";
import { adapterSetupHint } from "@/lib/acp-runners/setup-hints";
import { ModelAutocomplete } from "@/components/settings/model-autocomplete";
import { useModelSuggestions } from "@/components/settings/use-model-suggestions";
import { useConflictReload } from "@/lib/hooks/use-conflict-reload";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import {
  IsolationPolicyField,
  isolationPolicyText,
  isolationSettingsErrorText,
  parseIsolationPolicyDraft,
} from "@/components/settings/isolation-policy-field";

type Provider = {
  kind: string;
  baseUrl?: string;
  authToken?: string;
  apiKey?: string;
  projectId?: string;
  location?: string;
  wireApi?: "responses";
};

export interface RunnerRow {
  id: string;
  adapter: AdapterId;
  capabilityAgent: AdapterId;
  model: string;
  env?: Record<string, string>;
  provider: Provider;
  permissionPolicy: PermissionPolicy;
  readinessStatus: "Unknown" | "Ready" | "NotReady";
  readinessReasons: readonly string[];
  enabled: boolean;
  isolation?: IsolationState;
}

export interface PresetRow {
  id: string;
  adapter: AdapterId;
  model: string;
  env?: Record<string, string>;
  provider: Provider;
  permissionPolicy: PermissionPolicy;
}

export interface AcpRunnerModalProps {
  mode: "create" | "edit";
  runner?: RunnerRow;
  presets: PresetRow[];
  initialPresetId?: string;
  unavailableAdapters?: readonly AdapterId[];
  onClose: () => void;
  onSaved: () => void;
  onRefresh?: () => void;
  onRunnerIsolationReloaded?: (
    runnerId: string,
    isolation: IsolationState,
  ) => void;
}

function draftFromProvider(
  adapter: AdapterId,
  provider: Provider,
  permissionPolicy: PermissionPolicy,
  enabled: boolean,
  id: string,
  model: string,
  env?: Record<string, string>,
): RunnerDraft {
  return {
    id,
    adapter,
    model,
    env,
    providerKind: provider.kind as ProviderKind,
    baseUrl: provider.baseUrl,
    authToken: provider.authToken,
    apiKey: provider.apiKey,
    projectId: provider.projectId,
    location: provider.location,
    wireApi: provider.wireApi === "responses",
    permissionPolicy,
    enabled,
  };
}

function seedDraft(mode: "create" | "edit", runner?: RunnerRow): RunnerDraft {
  if (mode === "edit" && runner) {
    return draftFromProvider(
      runner.adapter,
      runner.provider,
      runner.permissionPolicy,
      runner.enabled,
      runner.id,
      runner.model,
      runner.env,
    );
  }

  return {
    id: "",
    adapter: "claude",
    model: "",
    providerKind: "anthropic",
    permissionPolicy: "default",
    enabled: true,
  };
}

function draftWithEnv(draft: RunnerDraft, rows: KeyValueRow[]): RunnerDraft {
  const env = recordFromRows(rows);

  return env ? { ...draft, env } : { ...draft, env: undefined };
}

export function AcpRunnerModal({
  mode,
  runner,
  presets,
  initialPresetId,
  unavailableAdapters,
  onClose,
  onSaved,
  onRefresh,
  onRunnerIsolationReloaded,
}: AcpRunnerModalProps): ReactElement {
  const t = useTranslations("settings");
  const tApi = useTranslations("apiErrors");
  const propIsolation: IsolationState | undefined =
    mode === "create"
      ? { version: 1, revision: 0, value: null }
      : runner?.isolation;
  const [savedIsolation, setSavedIsolation] = useState<
    IsolationState | undefined
  >(propIsolation);
  const [trackedIsolationRevision, setTrackedIsolationRevision] = useState<
    number | undefined
  >(propIsolation?.revision);
  const [isolationDraft, setIsolationDraft] = useState(() =>
    isolationPolicyText(propIsolation?.value ?? null),
  );
  const isolationConflict = useConflictReload();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (
    propIsolation &&
    trackedIsolationRevision !== propIsolation.revision
  ) {
    setTrackedIsolationRevision(propIsolation.revision);
    if (
      propIsolation.revision !== savedIsolation?.revision &&
      !isolationConflict.stale
    ) {
      setSavedIsolation(propIsolation);
      setIsolationDraft(isolationPolicyText(propIsolation.value));
      isolationConflict.clearStale();
      setError(null);
    }
  }

  const isolation = savedIsolation;
  const initialIsolation = isolationPolicyText(isolation?.value ?? null);
  const [draft, setDraft] = useState<RunnerDraft>(() => {
    if (mode === "create" && initialPresetId) {
      const preset = presets.find((item) => item.id === initialPresetId);

      if (preset) {
        return draftFromProvider(
          preset.adapter,
          preset.provider,
          preset.permissionPolicy,
          true,
          "",
          preset.model,
          preset.env,
        );
      }
    }

    return seedDraft(mode, runner);
  });
  const [envRows, setEnvRows] = useState<KeyValueRow[]>(() => {
    if (mode === "create" && initialPresetId) {
      const preset = presets.find((item) => item.id === initialPresetId);

      if (preset) return rowsFromRecord(preset.env);
    }

    return rowsFromRecord(seedDraft(mode, runner).env);
  });
  const [selectedPresetId, setSelectedPresetId] = useState(
    initialPresetId ?? "",
  );
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const originalDraft = useRef<RunnerDraft>(seedDraft(mode, runner));

  const submitDraft = draftWithEnv(draft, envRows);
  const { ok, errors } = validateRunnerDraft(submitDraft);
  const providerKind = draft.providerKind;
  const modelSuggestions = useModelSuggestions(draft, presets);
  const unknownModel =
    draft.model.trim().length > 0 &&
    !modelSuggestions.groups.some((group) =>
      group.models.some((model) => model.id === draft.model),
    );

  function patchDraft(patch: Partial<RunnerDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function changeAdapter(adapter: AdapterId): void {
    setSelectedPresetId("");
    setEnvRows([]);
    patchDraft({
      adapter,
      providerKind: providerKindsForAdapter(adapter)[0],
      permissionPolicy: permissionPoliciesForAdapter(adapter)[0],
      baseUrl: undefined,
      authToken: undefined,
      apiKey: undefined,
      projectId: undefined,
      location: undefined,
      wireApi: undefined,
      env: undefined,
    });
  }

  function applyPreset(presetId: string): void {
    const preset = presets.find((p) => p.id === presetId);

    if (!preset) return;

    setDraft((current) =>
      draftFromProvider(
        preset.adapter,
        preset.provider,
        preset.permissionPolicy,
        true,
        current.id,
        preset.model,
        preset.env,
      ),
    );
    setEnvRows(rowsFromRecord(preset.env));
  }

  function errorFor(field: string): string | undefined {
    if (!errors[field]) return undefined;
    if (field === "id") return t("validId");
    if (field === "baseUrl") return t("validUrl");
    if (field === "authToken" || field === "apiKey") return t("validEnvRef");
    if (field === "env") return t("validEnvMap");

    return errors[field];
  }

  async function reloadIsolation(): Promise<void> {
    if (busy || isolationConflict.reloading) return;
    setError(null);

    if (mode === "edit" && runner) {
      try {
        await isolationConflict.reload(async () => {
          const response = await fetch("/api/admin/acp-runners", {
            cache: "no-store",
          });

          if (!response.ok) {
            throw new Error("Failed to reload runner settings");
          }

          const payload = (await response.json()) as {
            runners?: RunnerRow[];
          };
          const fresh = payload.runners?.find((item) => item.id === runner.id);

          if (!fresh?.isolation) {
            throw new Error("Runner isolation settings missing");
          }

          setSavedIsolation(fresh.isolation);
          setIsolationDraft(isolationPolicyText(fresh.isolation.value));
          onRunnerIsolationReloaded?.(runner.id, fresh.isolation);
          onRefresh?.();
        });
      } catch {
        setError(tApi("requestFailed"));
      }

      return;
    }

    onRefresh?.();
  }

  async function submit(): Promise<void> {
    if (busy || isolationConflict.stale || isolationConflict.reloading) return;
    let isolationValue:
      ReturnType<typeof parseIsolationPolicyDraft> | undefined;

    if (isolation && isolationDraft !== initialIsolation) {
      try {
        isolationValue = parseIsolationPolicyDraft(isolationDraft);
      } catch {
        setError(t("isolationInvalidJson"));

        return;
      }
    }

    setBusy(true);
    setError(null);

    try {
      const creating = mode === "create";
      const endpoint = creating
        ? "/api/admin/acp-runners"
        : `/api/admin/acp-runners/${encodeURIComponent(runner?.id ?? "")}`;
      const body = creating
        ? buildCreateBody(submitDraft)
        : buildPatchBody(submitDraft, originalDraft.current);
      const isolationPatch =
        isolation && isolationValue !== undefined
          ? { expectedRevision: isolation.revision, value: isolationValue }
          : undefined;
      const res = await fetch(endpoint, {
        method: creating ? "POST" : "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...body,
          ...(isolationPatch ? { isolation: isolationPatch } : {}),
        }),
      });

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        if (
          failure?.details?.reason === "isolation_settings_revision_changed"
        ) {
          isolationConflict.markStale();
          (onRefresh ?? onSaved)();
        }
        setError(
          failure?.code === "CONFLICT" && !failure.details?.reason
            ? t(creating ? "runnerIdInUse" : "runnerDisableReferenced")
            : isolationSettingsErrorText(failure, t, tApi),
        );

        return;
      }
    } catch {
      setError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onSaved();
    onClose();
  }

  async function remove(): Promise<void> {
    if (!runner || busy) return;

    setBusy(true);
    setDeleteError(null);

    try {
      const res = await fetch(
        `/api/admin/acp-runners/${encodeURIComponent(runner.id)}`,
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
    } catch {
      setDeleteError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onSaved();
    onClose();
  }

  const editor = (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div>
            {mode === "edit" ? (
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="danger-soft"
                onClick={() => {
                  setDeleteError(null);
                  setConfirmingDelete(true);
                }}
              >
                <TrashIcon aria-hidden="true" className="size-4" />
                {t("deleteRunner")}
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button disabled={busy} size="sm" type="button" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              disabled={
                busy ||
                isolationConflict.stale ||
                isolationConflict.reloading ||
                !ok
              }
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void submit()}
            >
              {busy ? t("saving") : t("save")}
            </Button>
          </div>
        </div>
      }
      size="lg"
      title={mode === "create" ? t("createRunnerTitle") : t("editRunnerTitle")}
      titleId="acp-runner-modal-title"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {mode === "create" && presets.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <SelectField
              disabled={busy}
              label={t("fromPreset")}
              options={[
                { value: "", label: "—" },
                ...presets.map((preset) => ({
                  value: String(preset.id),
                  label: preset.id,
                })),
              ]}
              size="sm"
              value={selectedPresetId}
              onChange={(nextValue) => {
                setSelectedPresetId(nextValue);
                applyPreset(nextValue);
              }}
            />
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          {mode !== "create" ? (
            <span className={FIELD_LABEL_CLASS}>{t("fieldId")}</span>
          ) : null}
          {mode === "create" ? (
            <TextField
              autoComplete="off"
              disabled={busy}
              errorMessage={errorFor("id") ?? undefined}
              label={t("fieldId")}
              size="sm"
              spellCheck={false}
              type="text"
              value={draft.id}
              onChange={(nextValue) => patchDraft({ id: nextValue })}
            />
          ) : (
            <code className="font-mono text-[12px] text-ink">{draft.id}</code>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          {mode !== "create" ? (
            <span className={FIELD_LABEL_CLASS}>{t("colAdapter")}</span>
          ) : null}
          {mode === "create" ? (
            <SelectField
              disabled={busy}
              label={t("colAdapter")}
              options={[
                ...ADAPTER_IDS.map((adapter) => ({
                  value: String(adapter),
                  label: ADAPTER_UI[adapter].label,
                })),
              ]}
              size="sm"
              value={draft.adapter}
              onChange={(nextValue) => changeAdapter(nextValue as AdapterId)}
            />
          ) : (
            <span className="text-[12px] font-medium text-ink">
              {ADAPTER_UI[draft.adapter]?.label ?? draft.adapter}
            </span>
          )}
          {unavailableAdapters?.includes(draft.adapter) ? (
            <span className="rounded-lg border border-amber-line bg-amber-soft px-2.5 py-1.5 text-[11px] leading-[1.45] text-ink-2">
              {t(adapterSetupHint(draft.adapter))}
            </span>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <ModelAutocomplete
            error={modelSuggestions.error}
            groups={modelSuggestions.groups}
            label={t("fieldModel")}
            loading={modelSuggestions.loading}
            unknownModel={unknownModel}
            value={draft.model}
            onRefresh={modelSuggestions.refresh}
            onValueChange={(model) => patchDraft({ model })}
          />
          {errorFor("model") ? (
            <span className="font-mono text-[10.5px] text-danger">
              {errorFor("model")}
            </span>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <SelectField
            disabled={busy}
            errorMessage={errorFor("providerKind") ?? undefined}
            label={t("fieldProviderKind")}
            options={[
              ...providerKindsForAdapter(draft.adapter).map((kind) => ({
                value: String(kind),
                label: kind,
              })),
            ]}
            size="sm"
            value={providerKind}
            onChange={(nextValue) =>
              patchDraft({ providerKind: nextValue as ProviderKind })
            }
          />
        </div>

        {providerKind === "anthropic_compatible" ? (
          <>
            <div className="flex flex-col gap-1.5">
              <TextField
                autoComplete="off"
                disabled={busy}
                errorMessage={errorFor("baseUrl") ?? undefined}
                label={t("fieldBaseUrl")}
                size="sm"
                spellCheck={false}
                type="text"
                value={draft.baseUrl ?? ""}
                onChange={(nextValue) =>
                  patchDraft({ baseUrl: nextValue || undefined })
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <TextField
                autoComplete="off"
                disabled={busy}
                errorMessage={errorFor("authToken") ?? undefined}
                label={t("fieldAuthToken")}
                size="sm"
                spellCheck={false}
                type="text"
                value={draft.authToken ?? ""}
                onChange={(nextValue) =>
                  patchDraft({ authToken: nextValue || undefined })
                }
              />
            </div>
          </>
        ) : null}

        {providerKind === "openai_compatible" ? (
          <>
            <div className="flex flex-col gap-1.5">
              <TextField
                autoComplete="off"
                disabled={busy}
                errorMessage={errorFor("baseUrl") ?? undefined}
                label={t("fieldBaseUrl")}
                size="sm"
                spellCheck={false}
                type="text"
                value={draft.baseUrl ?? ""}
                onChange={(nextValue) =>
                  patchDraft({ baseUrl: nextValue || undefined })
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <TextField
                autoComplete="off"
                disabled={busy}
                errorMessage={errorFor("apiKey") ?? undefined}
                label={t("fieldApiKey")}
                size="sm"
                spellCheck={false}
                type="text"
                value={draft.apiKey ?? ""}
                onChange={(nextValue) =>
                  patchDraft({ apiKey: nextValue || undefined })
                }
              />
            </div>
            <CheckboxField
              disabled={busy}
              isSelected={draft.wireApi ?? false}
              onChange={(nextValue) => patchDraft({ wireApi: nextValue })}
            >
              {t("fieldWireApi")}
            </CheckboxField>
          </>
        ) : null}

        {providerKind === "google_gateway" ? (
          <div className="flex flex-col gap-1.5">
            <TextField
              autoComplete="off"
              disabled={busy}
              errorMessage={errorFor("baseUrl") ?? undefined}
              label={t("fieldBaseUrl")}
              size="sm"
              spellCheck={false}
              type="text"
              value={draft.baseUrl ?? ""}
              onChange={(nextValue) =>
                patchDraft({ baseUrl: nextValue || undefined })
              }
            />
          </div>
        ) : null}

        {providerKind === "google_vertex" ? (
          <>
            <TextField
              autoComplete="off"
              disabled={busy}
              label={t("fieldProjectId")}
              size="sm"
              spellCheck={false}
              type="text"
              value={draft.projectId ?? ""}
              onChange={(nextValue) =>
                patchDraft({ projectId: nextValue || undefined })
              }
            />
            <TextField
              autoComplete="off"
              disabled={busy}
              label={t("fieldLocation")}
              size="sm"
              spellCheck={false}
              type="text"
              value={draft.location ?? ""}
              onChange={(nextValue) =>
                patchDraft({ location: nextValue || undefined })
              }
            />
          </>
        ) : null}

        {providerKind === "google_gemini" ||
        providerKind === "google_vertex" ||
        providerKind === "google_gateway" ? (
          <div className="flex flex-col gap-1.5">
            <TextField
              autoComplete="off"
              disabled={busy}
              errorMessage={errorFor("apiKey") ?? undefined}
              label={t("fieldApiKey")}
              size="sm"
              spellCheck={false}
              type="text"
              value={draft.apiKey ?? ""}
              onChange={(nextValue) =>
                patchDraft({ apiKey: nextValue || undefined })
              }
            />
          </div>
        ) : null}

        <KeyValueRows
          disabled={busy}
          error={errorFor("env")}
          labels={{
            title: t("fieldEnv"),
            hint: t("fieldEnvHint"),
            key: t("fieldEnvKey"),
            value: t("fieldEnvValue"),
            add: t("addEnv"),
            remove: t("removeEnv"),
          }}
          rows={envRows}
          onChange={setEnvRows}
        />

        <div className="flex flex-col gap-1.5">
          <SelectField
            disabled={busy}
            errorMessage={errorFor("permissionPolicy") ?? undefined}
            label={t("fieldPermissionPolicy")}
            options={[
              ...permissionPoliciesForAdapter(draft.adapter).map((policy) => ({
                value: String(policy),
                label:
                  policy === "default"
                    ? t("policyDefault")
                    : t("policyDangerous"),
              })),
            ]}
            size="sm"
            value={draft.permissionPolicy}
            onChange={(nextValue) =>
              patchDraft({
                permissionPolicy: nextValue as PermissionPolicy,
              })
            }
          />
        </div>

        <CheckboxField
          disabled={busy}
          isSelected={draft.enabled}
          onChange={(nextValue) => patchDraft({ enabled: nextValue })}
        >
          {t("fieldEnabled")}
        </CheckboxField>

        {isolation ? (
          <div className="grid gap-2">
            <IsolationPolicyField
              disabled={busy || isolationConflict.reloading}
              inheritedHint={t("isolationRunnerCeilingHint")}
              label={t("isolationRunner")}
              value={isolationDraft}
              onChange={(next) => {
                setIsolationDraft(next);
                if (!isolationConflict.stale) setError(null);
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-mute">
                {t("isolationRevision", { revision: isolation.revision })}
              </p>
              {isolationConflict.stale ? (
                <Button
                  disabled={busy || isolationConflict.reloading}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => void reloadIsolation()}
                >
                  {isolationConflict.reloading
                    ? t("reloading")
                    : t("isolationReload")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {error ? (
          <div
            aria-live="assertive"
            className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
            role="alert"
          >
            {error}
          </div>
        ) : null}
      </div>
    </ModalSurface>
  );

  return (
    <>
      {editor}
      {confirmingDelete ? (
        <ConfirmDeleteDialog
          body={t("deleteConfirm", { id: runner?.id ?? "" })}
          busy={busy}
          cancelLabel={t("cancel")}
          confirmLabel={t("deleteRunner")}
          error={deleteError}
          testId="runner-delete-confirm"
          title={t("deleteRunnerTitle")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </>
  );
}
