"use client";

import type {
  AdapterId,
  PermissionPolicy,
  ProviderKind,
  RunnerDraft,
} from "@/lib/acp-runners/runner-form";
import type { ReactElement } from "react";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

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
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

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

async function sendJson(
  url: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<{ ok: boolean; code?: string; message?: string }> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as {
      code?: string;
      message?: string;
    } | null;

    return {
      ok: false,
      code: payload?.code,
      message:
        payload?.message ?? payload?.code ?? `Request failed: ${res.status}`,
    };
  }

  return { ok: true };
}

export function AcpRunnerModal({
  mode,
  runner,
  presets,
  initialPresetId,
  unavailableAdapters,
  onClose,
  onSaved,
}: AcpRunnerModalProps): ReactElement {
  const t = useTranslations("settings");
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteBlocked, setDeleteBlocked] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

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
    patchDraft({
      adapter,
      providerKind: providerKindsForAdapter(adapter)[0],
      permissionPolicy: permissionPoliciesForAdapter(adapter)[0],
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

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const result =
        mode === "create"
          ? await sendJson(
              "/api/admin/acp-runners",
              "POST",
              buildCreateBody(submitDraft),
            )
          : await sendJson(
              `/api/admin/acp-runners/${runner?.id ?? ""}`,
              "PATCH",
              buildPatchBody(submitDraft, originalDraft.current),
            );

      if (!result.ok) {
        setError(`${t("saveFailed")}: ${result.message ?? ""}`);

        return;
      }

      onSaved();
      onClose();
    } catch (err) {
      setError(
        `${t("saveFailed")}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!confirmingDelete) {
      setConfirmingDelete(true);

      return;
    }

    setBusy(true);
    setError(null);
    setDeleteBlocked(false);

    try {
      const res = await fetch(`/api/admin/acp-runners/${runner?.id ?? ""}`, {
        method: "DELETE",
      });

      if (res.status === 204) {
        onSaved();
        onClose();

        return;
      }

      const payload = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;

      if (payload?.code === "CONFLICT") {
        setDeleteBlocked(true);
        setError(payload.message ?? "");
      } else {
        setError(payload?.message ?? `Request failed: ${res.status}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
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
                  label: adapter,
                })),
              ]}
              size="sm"
              value={draft.adapter}
              onChange={(nextValue) => changeAdapter(nextValue as AdapterId)}
            />
          ) : (
            <code className="font-mono text-[12px] text-ink">
              {draft.adapter}
            </code>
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

        {error ? (
          <div
            aria-live="assertive"
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
            role="alert"
          >
            {deleteBlocked ? (
              <div className="mb-1.5 flex flex-col gap-1">
                <span>{t("deleteBlockedTitle")}</span>
                <span className="font-normal">{t("deleteBlockedIntro")}</span>
              </div>
            ) : null}
            {error}
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-4">
        <div>
          {mode === "edit" ? (
            <Button
              disabled={busy}
              size="sm"
              title={confirmingDelete ? t("deleteConfirm") : undefined}
              type="button"
              variant="danger-soft"
              onClick={() => void remove()}
            >
              {confirmingDelete ? t("deleteConfirm") : t("deleteRunner")}
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={busy || !ok}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void submit()}
          >
            {busy ? t("saving") : t("save")}
          </Button>
        </div>
      </div>
    </ModalSurface>
  );
}
