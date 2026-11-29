"use client";

import type { JudgePanelRow, PanelRoleBinding } from "./types";
import type { ReactElement } from "react";

import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { evalErrorKey, evalRequest } from "@/components/evaluations/api-error";
import { useFeedback } from "@/components/feedback/feedback-provider";

type Props = {
  mode: "create" | "edit";
  panel?: JudgePanelRow;
  onClose: () => void;
};

const NUMERIC_FIELDS = [
  "attempts",
  "maxParallelAttempts",
  "quorum",
  "timeoutMs",
  "maxRetries",
] as const;

type NumericField = (typeof NUMERIC_FIELDS)[number];

// Client mirror of the server contract (lib/evaluations/config-schemas.ts
// panelPolicySchema): ints within these bounds, plus quorum <= attempts.
const NUMERIC_BOUNDS: Record<NumericField, { min: number; max: number }> = {
  attempts: { min: 1, max: 64 },
  maxParallelAttempts: { min: 1, max: 64 },
  quorum: { min: 1, max: 64 },
  timeoutMs: { min: 1, max: 3_600_000 },
  maxRetries: { min: 0, max: 16 },
};

const DEFAULT_POLICY = {
  attempts: 3,
  maxParallelAttempts: 2,
  quorum: 2,
  timeoutMs: 600_000,
  maxRetries: 1,
  blindLabels: true,
  randomizeOrder: true,
};

export function JudgePanelModal({
  mode,
  panel,
  onClose,
}: Props): ReactElement | null {
  const t = useTranslations("settingsEvaluations");
  const tErr = useTranslations("evaluationsErrors");
  const feedback = useFeedback();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [name, setName] = useState(panel?.name ?? "");
  const [roles, setRoles] = useState<PanelRoleBinding[]>(
    panel?.roleBindings.length
      ? panel.roleBindings.map((r) => ({ role: r.role, agentId: r.agentId }))
      : [{ role: "reviewer", agentId: "" }],
  );
  const [policy, setPolicy] = useState({
    ...DEFAULT_POLICY,
    ...(panel?.policy ?? {}),
  });
  const [allowedMcps, setAllowedMcps] = useState(
    (panel?.policy.allowedMcps ?? []).join(", "),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function requestClose(): void {
    if (!saving) onClose();
  }

  function setNumeric(field: NumericField, value: string): void {
    setPolicy((p) => ({
      ...p,
      [field]: value === "" ? Number.NaN : Number(value),
    }));
  }

  function fieldInvalid(field: NumericField): boolean {
    const value = policy[field];
    const bounds = NUMERIC_BOUNDS[field];

    return !Number.isInteger(value) || value < bounds.min || value > bounds.max;
  }

  const boundsInvalid = NUMERIC_FIELDS.some(fieldInvalid);
  const quorumExceedsAttempts =
    !boundsInvalid && policy.quorum > policy.attempts;
  const policyInvalid = boundsInvalid || quorumExceedsAttempts;

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    const body = {
      name: name.trim(),
      roleBindings: roles.map((r) => ({
        role: r.role.trim(),
        agentId: r.agentId.trim(),
      })),
      policy: {
        attempts: policy.attempts,
        maxParallelAttempts: policy.maxParallelAttempts,
        quorum: policy.quorum,
        timeoutMs: policy.timeoutMs,
        maxRetries: policy.maxRetries,
        blindLabels: policy.blindLabels,
        randomizeOrder: policy.randomizeOrder,
        allowedMcps: allowedMcps
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      },
    };

    try {
      if (mode === "create") {
        await evalRequest("/api/admin/evaluations/judge-panels", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      } else {
        await evalRequest(`/api/admin/evaluations/judge-panels/${panel!.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "if-match": String(panel!.revision),
          },
          body: JSON.stringify(body),
        });
      }

      feedback.success({
        mutationId: `eval-panel:${mode}:${panel?.id ?? "new"}:${Date.now()}`,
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
            disabled={saving || name.trim().length === 0 || policyInvalid}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void save()}
          >
            {t("save")}
          </Button>
        </>
      }
      size="lg"
      title={mode === "create" ? t("panelCreate") : t("panelEdit")}
      titleId="judge-panel-modal-title"
      onClose={requestClose}
    >
      <TextField
        label={t("panelName")}
        size="sm"
        value={name}
        onChange={(nextValue) => setName(nextValue)}
      />

      <fieldset className="mb-4 border-0 p-0">
        <legend className="mb-2 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
          {t("panelRoles")}
        </legend>
        <div className="flex flex-col gap-2">
          {roles.map((role, index) => (
            <div key={index} className="flex items-center gap-2">
              <TextField
                aria-label={t("panelRole")}
                placeholder={t("panelRole")}
                size="sm"
                value={role.role}
                onChange={(nextValue) =>
                  setRoles((rs) =>
                    rs.map((r, i) =>
                      i === index ? { ...r, role: nextValue } : r,
                    ),
                  )
                }
              />
              <TextField
                aria-label={t("panelAgentId")}
                placeholder="package:agent"
                size="sm"
                value={role.agentId}
                onChange={(nextValue) =>
                  setRoles((rs) =>
                    rs.map((r, i) =>
                      i === index ? { ...r, agentId: nextValue } : r,
                    ),
                  )
                }
              />
              <Button
                isIconOnly
                aria-label={t("panelRoleRemove")}
                disabled={roles.length === 1}
                size="sm"
                type="button"
                variant="danger-soft"
                onClick={() =>
                  setRoles((rs) => rs.filter((_, i) => i !== index))
                }
              >
                <TrashIcon aria-hidden="true" className="h-4 w-4" />
              </Button>
            </div>
          ))}
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => setRoles((rs) => [...rs, { role: "", agentId: "" }])}
          >
            <PlusIcon aria-hidden="true" className="h-4 w-4" />
            {t("panelRoleAdd")}
          </Button>
        </div>
      </fieldset>

      <fieldset className="mb-4 border-0 p-0">
        <legend className="mb-2 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
          {t("panelPolicy")}
        </legend>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {NUMERIC_FIELDS.map((field) => (
            <TextField
              key={field}
              invalid={fieldInvalid(field)}
              label={t(field)}
              max={NUMERIC_BOUNDS[field].max}
              min={NUMERIC_BOUNDS[field].min}
              size="sm"
              type="number"
              value={
                Number.isFinite(policy[field]) ? String(policy[field]) : ""
              }
              onChange={(nextValue) => setNumeric(field, nextValue)}
            />
          ))}
        </div>
        {policyInvalid ? (
          <p className="mt-2 text-[12px] text-danger" role="alert">
            {quorumExceedsAttempts ? t("quorumBound") : t("policyBounds")}
          </p>
        ) : null}
        <div className="mt-3 flex flex-wrap gap-4">
          <CheckboxField
            isSelected={policy.blindLabels}
            onChange={(nextValue) =>
              setPolicy((p) => ({ ...p, blindLabels: nextValue }))
            }
          >
            {t("blindLabels")}
          </CheckboxField>
          <CheckboxField
            isSelected={policy.randomizeOrder}
            onChange={(nextValue) =>
              setPolicy((p) => ({ ...p, randomizeOrder: nextValue }))
            }
          >
            {t("randomizeOrder")}
          </CheckboxField>
        </div>
        <TextField
          label={t("allowedMcps")}
          placeholder="mcp-a, mcp-b"
          size="sm"
          value={allowedMcps}
          onChange={(nextValue) => setAllowedMcps(nextValue)}
        />
      </fieldset>

      {error ? (
        <p className="mb-3 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </ModalSurface>
  );
}
