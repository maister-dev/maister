"use client";

import { useTranslations } from "next-intl";
import { useRef, useState, type FormEvent, type ReactElement } from "react";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { useIsClient } from "@/lib/use-is-client";
import {
  integrityValueSchema,
  workspaceIntegrityFields,
  workspaceIntegrityFieldNames,
  type IntegrityField,
  type IntegrityPatch,
  type IntegritySettings,
} from "@/lib/workspace-integrity/settings-schema";

type Draft = Partial<Record<IntegrityField, string | null>>;

export function WorkspaceIntegritySettingsCard({
  initial,
  invalidFields,
}: {
  initial: Partial<IntegritySettings> | null;
  invalidFields: readonly IntegrityField[];
}): ReactElement {
  const t = useTranslations("workspaceIntegrity");
  const [settings, setSettings] = useState(initial);
  const [unresolvedFields, setUnresolvedFields] = useState(invalidFields);
  const [draft, setDraft] = useState<Draft>({});
  const [error, setError] = useState<{
    kind: "range" | "invalidEnvironment" | "unavailable";
    field?: IntegrityField;
  } | null>(initial ? null : { kind: "unavailable" });
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const disabled = !useIsClient() || busy;

  function edit(field: IntegrityField, value: string | null): void {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setSaved(false);
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (inFlight.current) return;
    const patch: IntegrityPatch = {};

    for (const field of workspaceIntegrityFieldNames) {
      const value = draft[field];

      if (value === undefined) continue;
      if (value === null) {
        patch[field] = null;
        continue;
      }
      const parsed = integrityValueSchema(field).safeParse(
        /^[0-9]+$/.test(value) ? Number(value) : undefined,
      );

      if (!parsed.success) {
        setError({ kind: "range", field });

        return;
      }
      patch[field] = parsed.data;
    }

    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/platform/workspace-integrity", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });

      if (!response.ok) {
        const body = await response.json();
        const field = workspaceIntegrityFieldNames.find(
          (name) => name === body?.details?.field,
        );

        setError({
          kind:
            body?.details?.reason === "invalid_environment"
              ? "invalidEnvironment"
              : body?.details?.reason === "invalid_value" && field
                ? "range"
                : "unavailable",
          field,
        });

        return;
      }
      setSettings((await response.json()) as IntegritySettings);
      setDraft({});
      setUnresolvedFields([]);
      setSaved(true);
    } catch {
      setError({ kind: "unavailable" });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="workspace-integrity-heading"
      className="mt-5 rounded-2xl border border-line bg-paper p-7"
    >
      <h2 className="text-lg font-semibold" id="workspace-integrity-heading">
        {t("title")}
      </h2>
      <form noValidate className="mt-4 max-w-xl space-y-4" onSubmit={save}>
        {workspaceIntegrityFieldNames.map((field) => {
          const definition = workspaceIntegrityFields[field];
          const current = settings?.[field];
          const fieldError =
            error?.field === field
              ? error.kind
              : unresolvedFields.includes(field)
                ? "invalidEnvironment"
                : null;

          return (
            <div key={field} className="space-y-1">
              <label className="block font-medium" htmlFor={definition.anchor}>
                {t(`fields.${field}`)}
              </label>
              <div className="flex items-center gap-2">
                <TextField
                  aria-describedby={`${definition.anchor}-status`}
                  disabled={disabled}
                  id={definition.anchor}
                  inputMode="numeric"
                  invalid={fieldError !== null}
                  size="sm"
                  type="text"
                  value={
                    draft[field] === null
                      ? ""
                      : String(draft[field] ?? current?.value ?? "")
                  }
                  onChange={(nextValue) => edit(field, nextValue)}
                />
                <Button
                  aria-label={t("resetField", { field: t(`fields.${field}`) })}
                  isDisabled={
                    disabled ||
                    current?.source !== "platform" ||
                    draft[field] === null
                  }
                  type="button"
                  variant="secondary"
                  onPress={() => edit(field, null)}
                >
                  {t("reset")}
                </Button>
              </div>
              <div
                className="text-sm text-mute"
                id={`${definition.anchor}-status`}
              >
                {current && (
                  <p>
                    {t("effective", {
                      value: current.value,
                      source: t(`sources.${current.source}`),
                    })}
                  </p>
                )}
                {draft[field] === null && <p>{t("pendingReset")}</p>}
                {fieldError && (
                  <p role="alert">{t(fieldError, { max: definition.max })}</p>
                )}
              </div>
            </div>
          );
        })}
        <Button
          isDisabled={disabled || Object.keys(draft).length === 0}
          type="submit"
          variant="primary"
        >
          {t("save")}
        </Button>
        {saved && <p role="status">{t("saved")}</p>}
        {error && !error.field && <p role="alert">{t("unavailable")}</p>}
      </form>
    </section>
  );
}
