"use client";

import type { IsolationPolicyRestriction } from "../../../runtime/isolation-access-policy";
import type { ApiErrorBody } from "@/lib/api-error";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { apiErrorText } from "@/lib/api-error";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField } from "@/components/ui/text-field";

export function isolationPolicyText(
  value: IsolationPolicyRestriction | null,
): string {
  return JSON.stringify(value, null, 2);
}

export function parseIsolationPolicyDraft(
  draft: string,
): IsolationPolicyRestriction | null {
  const value: unknown = JSON.parse(draft);

  if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
    throw new TypeError("Expected an isolation policy object or null");
  }

  return value as IsolationPolicyRestriction | null;
}

export function isolationSettingsErrorText(
  body: ApiErrorBody,
  tSettings: ReturnType<typeof useTranslations<"settings">>,
  tApi: ReturnType<typeof useTranslations<"apiErrors">>,
): string {
  if (body?.details?.reason === "isolation_settings_unavailable") {
    return tSettings("isolationRequiredUnavailable");
  }

  return apiErrorText(body, tApi);
}

export function IsolationPolicyField({
  disabled,
  label,
  value,
  onChange,
}: {
  disabled?: boolean;
  label?: string;
  value: string;
  onChange: (value: string) => void;
}): ReactElement {
  const t = useTranslations("settings");
  let policy: IsolationPolicyRestriction | null | undefined;

  try {
    policy = parseIsolationPolicyDraft(value);
  } catch {
    // Keep invalid input editable so an operator can correct it in place.
    policy = undefined;
  }

  function selectRestriction(
    field: "network" | "workspace",
    selection: string,
  ): void {
    if (!policy) return;
    const { [field]: _omitted, ...rest } = policy;

    onChange(
      JSON.stringify(
        selection ? { ...rest, [field]: selection } : rest,
        null,
        2,
      ),
    );
  }

  return (
    <fieldset
      className="grid min-w-0 gap-3 rounded-lg border border-line p-3"
      disabled={disabled}
    >
      <legend className="px-1 font-semibold">
        {label ?? t("isolationPolicy")}
      </legend>
      <p className="text-sm text-mute">{t("isolationRequiredUnavailable")}</p>
      <SelectField
        disabled={disabled || policy === undefined}
        label={t("isolationPolicyMode")}
        options={[
          { value: "inherit", label: t("isolationInherit") },
          { value: "explicit", label: t("isolationExplicit") },
        ]}
        value={policy === null ? "inherit" : "explicit"}
        onChange={(next) => onChange(next === "inherit" ? "null" : "{}")}
      />
      {policy ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            disabled={disabled}
            label={t("isolationNetwork")}
            options={[
              { value: "", label: t("isolationInherit") },
              { value: "none", label: t("isolationNone") },
              { value: "allowlist", label: t("isolationAllowlist") },
              { value: "public", label: t("isolationPublic") },
            ]}
            value={policy.network ?? ""}
            onChange={(next) => selectRestriction("network", next)}
          />
          <SelectField
            disabled={disabled}
            label={t("isolationWorkspace")}
            options={[
              { value: "", label: t("isolationInherit") },
              { value: "none", label: t("isolationNone") },
              { value: "repo_read", label: t("isolationRepoRead") },
              { value: "worktree", label: t("isolationWorktree") },
            ]}
            value={policy.workspace ?? ""}
            onChange={(next) => selectRestriction("workspace", next)}
          />
        </div>
      ) : null}
      {policy !== null ? (
        <details>
          <summary className="cursor-pointer text-sm">
            {t("isolationAdvanced")}
          </summary>
          <TextareaField
            className="mt-2"
            description={t("isolationAdvancedHint")}
            disabled={disabled}
            errorMessage={
              policy === undefined ? t("isolationInvalidJson") : undefined
            }
            label={t("isolationPolicyJson")}
            rows={6}
            spellCheck={false}
            value={value}
            onChange={onChange}
          />
        </details>
      ) : null}
    </fieldset>
  );
}
