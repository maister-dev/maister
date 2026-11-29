"use client";

import type { JudgePanelRow, MethodologyRow, ProfileRow } from "./types";
import type { ReactElement } from "react";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { evalErrorKey, evalRequest } from "@/components/evaluations/api-error";
import { useFeedback } from "@/components/feedback/feedback-provider";

type Props = {
  mode: "create" | "edit";
  profile?: ProfileRow;
  methodologies: MethodologyRow[];
  panels: JudgePanelRow[];
  onClose: () => void;
};

// Method + Panel are IMMUTABLE after creation (patchProfileBodySchema forbids
// them) — a Profile pins a specific method revision + panel so historical
// executions stay reproducible. Edit changes only name / bounds / activation.
export function ProfileModal({
  mode,
  profile,
  methodologies,
  panels,
  onClose,
}: Props): ReactElement | null {
  const t = useTranslations("settingsEvaluations");
  const tErr = useTranslations("evaluationsErrors");
  const feedback = useFeedback();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const readyMethods = methodologies.filter((m) => m.health === "ready");
  const enabledPanels = panels.filter((p) => p.enabled);
  const [name, setName] = useState(profile?.name ?? "");
  const [methodRevisionId, setMethodRevisionId] = useState(
    profile?.methodRevisionId ?? readyMethods[0]?.id ?? "",
  );
  const [panelId, setPanelId] = useState(
    profile?.panelId ?? enabledPanels[0]?.id ?? "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function requestClose(): void {
    if (!saving) onClose();
  }

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      if (mode === "create") {
        await evalRequest("/api/admin/evaluations/profiles", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: name.trim(),
            methodRevisionId,
            panelId,
          }),
        });
      } else {
        await evalRequest(`/api/admin/evaluations/profiles/${profile!.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "if-match": String(profile!.revision),
          },
          body: JSON.stringify({ name: name.trim() }),
        });
      }

      feedback.success({
        mutationId: `eval-profile:${mode}:${profile?.id ?? "new"}:${Date.now()}`,
        message: t("toastSaved"),
      });
      startTransition(() => router.refresh());
      onClose();
    } catch (err) {
      setError(tErr(evalErrorKey(err)));
    } finally {
      setSaving(false);
    }
  }

  const methodLabel = (id: string): string =>
    methodologies.find((m) => m.id === id)?.qualifiedId ?? id;
  const panelLabel = (id: string): string =>
    panels.find((p) => p.id === id)?.name ?? id;

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-4"
      busy={saving}
      closeLabel={t("close")}
      footer={
        <>
          <Button
            disabled={saving}
            size="sm"
            type="button"
            variant="secondary"
            onClick={requestClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={
              saving ||
              name.trim().length === 0 ||
              (mode === "create" && (!methodRevisionId || !panelId))
            }
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void save()}
          >
            {t("save")}
          </Button>
        </>
      }
      size="md"
      title={mode === "create" ? t("profileCreate") : t("profileEdit")}
      titleId="profile-modal-title"
      onClose={requestClose}
    >
      <TextField
        label={t("profileName")}
        size="sm"
        value={name}
        onChange={(nextValue) => setName(nextValue)}
      />

      <div className="mb-4 flex flex-col gap-1.5">
        <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
          {t("profileMethod")}
        </span>
        {mode === "edit" ? (
          <span className="font-mono text-[12px] text-ink-2">
            {methodLabel(methodRevisionId)}
          </span>
        ) : (
          <SelectField
            aria-label={t("profileMethod")}
            options={
              readyMethods.length
                ? readyMethods.map((item) => ({
                    value: item.id,
                    label: `${item.qualifiedId} · ${item.versionLabel}`,
                  }))
                : [{ value: "", label: t("noReadyMethods") }]
            }
            value={methodRevisionId}
            onChange={setMethodRevisionId}
          />
        )}
      </div>

      <div className="mb-4 flex flex-col gap-1.5">
        <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
          {t("profilePanel")}
        </span>
        {mode === "edit" ? (
          <span className="text-[12px] text-ink-2">{panelLabel(panelId)}</span>
        ) : (
          <SelectField
            aria-label={t("profilePanel")}
            options={
              enabledPanels.length
                ? enabledPanels.map((item) => ({
                    value: item.id,
                    label: item.name,
                  }))
                : [{ value: "", label: t("noEnabledPanels") }]
            }
            value={panelId}
            onChange={setPanelId}
          />
        )}
      </div>

      {error ? (
        <p className="mb-3 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </ModalSurface>
  );
}
