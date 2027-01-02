"use client";

import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { CheckboxField } from "@/components/ui/checkbox-field";

const FIELD_LABEL =
  "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

export function AttachPermissionsSection({
  busy,
  attachAgentId,
  sharesSession,
  reachInert,
  canReadBrain,
  canWriteBrain,
  memoryEnabled,
  memoryWritePolicy,
  crossProjectReach,
  onCanReadBrainChange,
  onCanWriteBrainChange,
  onMemoryEnabledChange,
  onMemoryWritePolicyChange,
  onCrossProjectReachChange,
}: {
  busy: boolean;
  attachAgentId?: string;
  sharesSession: boolean;
  reachInert: boolean;
  canReadBrain: boolean;
  canWriteBrain: boolean;
  memoryEnabled: boolean;
  memoryWritePolicy: "auto" | "review";
  crossProjectReach: boolean;
  onCanReadBrainChange: (next: boolean) => void;
  onCanWriteBrainChange: (next: boolean) => void;
  onMemoryEnabledChange: (next: boolean) => void;
  onMemoryWritePolicyChange: (next: "auto" | "review") => void;
  onCrossProjectReachChange: (next: boolean) => void;
}): ReactElement {
  const t = useTranslations("agentsAttach");

  return (
    <details
      open
      className="group/section rounded-lg border border-line-soft p-3"
    >
      <summary className="cursor-pointer text-sm font-semibold text-ink">
        {t("accessGrants")}
      </summary>
      <div className="mt-3 space-y-4">
        <section className="flex flex-col gap-2" data-testid="brain-section">
          <span className={FIELD_LABEL}>{t("brainSection")}</span>
          <CheckboxField
            disabled={busy}
            isSelected={canReadBrain}
            testId="brain-read"
            onChange={onCanReadBrainChange}
          >
            {t("brainRead")}
          </CheckboxField>
          <CheckboxField
            disabled={busy}
            isSelected={canWriteBrain}
            testId="brain-write"
            onChange={onCanWriteBrainChange}
          >
            {t("brainWrite")}
          </CheckboxField>
          {!attachAgentId ? (
            <>
              <CheckboxField
                disabled={busy || sharesSession}
                isSelected={memoryEnabled && !sharesSession}
                testId="memory-enabled"
                onChange={onMemoryEnabledChange}
              >
                {t("memoryToggle")}
              </CheckboxField>
              {memoryEnabled && !sharesSession ? (
                <CheckboxField
                  disabled={busy}
                  isSelected={memoryWritePolicy === "review"}
                  onChange={(nextValue) =>
                    onMemoryWritePolicyChange(nextValue ? "review" : "auto")
                  }
                >
                  {t("reviewMemoryWrites")}
                </CheckboxField>
              ) : null}
              {sharesSession ? (
                <p className="m-0 font-mono text-[11px] text-mute">
                  {t("memorySharedSession")}
                </p>
              ) : null}
            </>
          ) : null}
        </section>

        {/* (ADR-156) Cross-project reach — a security grant, so the copy names
            the whole admitted set AND what it never admits. */}
        <section
          className="flex flex-col gap-2"
          data-testid="cross-project-section"
        >
          <span className={FIELD_LABEL}>{t("crossProjectSection")}</span>
          <CheckboxField
            disabled={busy || reachInert}
            isSelected={crossProjectReach}
            testId="cross-project-reach"
            onChange={onCrossProjectReachChange}
          >
            {t("crossProjectToggle")}
          </CheckboxField>
          <p className="m-0 font-mono text-[11px] text-mute">
            {t("crossProjectAdmits")}
          </p>
          <p className="m-0 font-mono text-[11px] text-mute">
            {t("crossProjectDenies")}
          </p>
          {/* State as a glyph, never a word: ✓ while the grant is live, and
              the amber reason whenever the control is inert — a disabled
              control without its reason teaches nothing (D22). */}
          <p
            aria-live="polite"
            className="m-0 font-mono text-[11px]"
            data-testid="cross-project-state"
          >
            {reachInert ? (
              <span className="text-attention">
                <span aria-hidden="true">⚠</span> {t("crossProjectInert")}
              </span>
            ) : crossProjectReach ? (
              <span className="text-good">
                <span aria-hidden="true">✓</span> {t("crossProjectActive")}
              </span>
            ) : null}
          </p>
        </section>
      </div>
    </details>
  );
}
