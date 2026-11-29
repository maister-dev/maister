"use client";

import type { ReactElement } from "react";

import { CheckCircleIcon, XCircleIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { readApiError } from "@/lib/api-error";

// ADR-132 §c (T16): the Studio cut dialog. Cutting is the primary action; the
// multi-select additionally advances ALREADY-ATTACHED projects (only those
// whose attachment points at a cut of THIS package — server-validated again
// pre-cut) to the new cut. Default: none selected — adopting is an explicit
// per-project choice, never background. Failed adopts are retryable: the cut
// is content-addressed, so re-submitting with the failed projects re-uses the
// identical install and only re-runs the adopts.
export type CutAdoptTarget = { projectId: string; name: string };

type Adoption = {
  projectId: string;
  status: "adopted" | "failed";
  error?: string;
  flowLinkPending?: { memberRef: string };
};

type Step =
  | { kind: "pick" }
  | { kind: "cutting" }
  | { kind: "error"; message: string }
  | { kind: "done"; versionLabel: string; adoptions: Adoption[] };

type Props = {
  packageId: string;
  packageName: string;
  adoptTargets: CutAdoptTarget[];
  onClose: () => void;
  // Fired once per successful cut so the parent can surface its notice +
  // refresh; the dialog stays open to show per-project adopt results.
  onCut: (versionLabel: string) => void;
};

export function CutVersionDialog({
  packageId,
  packageName,
  adoptTargets,
  onClose,
  onCut,
}: Props): ReactElement {
  const t = useTranslations("studio");
  const tApiErrors = useTranslations("apiErrors");

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [step, setStep] = useState<Step>({ kind: "pick" });

  const busy = step.kind === "cutting";
  const nameByProject = new Map(
    adoptTargets.map((tgt) => [tgt.projectId, tgt.name]),
  );

  function toggle(projectId: string): void {
    setSelected((prev) => {
      const next = new Set(prev);

      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);

      return next;
    });
  }

  async function cut(adoptIds: string[]): Promise<void> {
    setStep({ kind: "cutting" });
    try {
      const res = await fetch(
        `/api/studio/local-packages/${packageId}/cut-version`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            adoptIds.length > 0 ? { adoptInProjectIds: adoptIds } : {},
          ),
        },
      );

      if (!res.ok) {
        setStep({
          kind: "error",
          message: await readApiError(res, tApiErrors),
        });

        return;
      }
      const result = (await res.json()) as {
        versionLabel: string;
        adoptions?: Adoption[];
      };

      onCut(result.versionLabel);
      setStep({
        kind: "done",
        versionLabel: result.versionLabel,
        adoptions: result.adoptions ?? [],
      });
    } catch {
      setStep({
        kind: "error",
        message: tApiErrors("requestFailed"),
      });
    }
  }

  const failedIds =
    step.kind === "done"
      ? step.adoptions
          .filter((a) => a.status === "failed")
          .map((a) => a.projectId)
      : [];

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={step.kind === "cutting"}
      closeLabel={t("local.cutDialogClose")}
      size="md"
      title={t("local.cutDialogTitle", { name: packageName })}
      titleId="cut-version-dialog-title"
      onClose={onClose}
    >
      {step.kind === "done" ? (
        <div className="flex flex-col gap-3">
          <p className="m-0 text-[13px] text-ink">
            <CheckCircleIcon className="mr-1.5 inline h-4 w-4 text-emerald-600" />
            {t("local.cutDialogDone", { label: step.versionLabel })}
          </p>
          {step.adoptions.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {step.adoptions.map((adoption) => (
                <li
                  key={adoption.projectId}
                  className="flex items-center gap-2 text-[12.5px] text-ink"
                  data-testid={`cut-adopt-${adoption.status}`}
                >
                  {adoption.status === "adopted" ? (
                    <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-600" />
                  ) : (
                    <XCircleIcon className="h-4 w-4 shrink-0 text-rose-600" />
                  )}
                  <span className="font-medium">
                    {nameByProject.get(adoption.projectId) ??
                      adoption.projectId}
                  </span>
                  {adoption.flowLinkPending ? (
                    <span className="text-[11.5px] text-mute">
                      {t("local.cutFlowLinkPending", {
                        memberRef: adoption.flowLinkPending.memberRef,
                      })}
                    </span>
                  ) : null}
                  {adoption.error ? (
                    <span className="text-[11.5px] text-mute">
                      {adoption.error}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex justify-end gap-2">
            {failedIds.length > 0 ? (
              <Button
                data-testid="cut-retry-failed"
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void cut(failedIds)}
              >
                {t("local.cutDialogRetryFailed")}
              </Button>
            ) : null}
            <Button
              data-testid="cut-dialog-done-close"
              size="sm"
              type="button"
              variant="primary"
              onClick={onClose}
            >
              {t("local.cutDialogClose")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {adoptTargets.length > 0 ? (
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-[12.5px] leading-[1.5] text-mute">
                {t("local.cutDialogAdoptLead")}
              </legend>
              {adoptTargets.map((target) => (
                <CheckboxField
                  key={target.projectId}
                  disabled={busy}
                  isSelected={selected.has(target.projectId)}
                  testId={`cut-adopt-check-${target.projectId}`}
                  onChange={() => toggle(target.projectId)}
                >
                  {target.name}
                </CheckboxField>
              ))}
            </fieldset>
          ) : (
            <p className="m-0 text-[12.5px] leading-[1.5] text-mute">
              {t("local.cutDialogNoTargets")}
            </p>
          )}

          {step.kind === "error" ? (
            <p
              className="m-0 rounded-[10px] border border-danger-line bg-danger-soft px-3 py-2 text-[12px] text-danger"
              role="alert"
            >
              {step.message}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onClose}
            >
              {t("local.cutDialogCancel")}
            </Button>
            <Button
              data-testid="cut-dialog-submit"
              disabled={busy}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void cut([...selected])}
            >
              {t("local.cutDialogCut")}
            </Button>
          </div>
        </div>
      )}
    </ModalSurface>
  );
}
