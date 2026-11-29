"use client";

import type { AutoPromotionLane } from "@/lib/auto-promotion/config";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { TextareaField } from "@/components/ui/text-field";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";

// ADR-126: applies one validated lane. The parent aggregates and saves all lanes.
const LANE_MODES = ["local_merge", "rebase_merge", "pull_request"] as const;

type LaneModeChoice = "default" | (typeof LANE_MODES)[number];

export interface AutoPromotionLaneModalProps {
  lane: AutoPromotionLane;
  onApply: (lane: AutoPromotionLane) => void;
  onClose: () => void;
}

function parseExcludeGlobs(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function AutoPromotionLaneModal({
  lane,
  onApply,
  onClose,
}: AutoPromotionLaneModalProps): ReactElement {
  const t = useTranslations("settings.autoPromotion");
  const tSettings = useTranslations("settings");

  const [enabled, setEnabled] = useState(lane.enabled);
  const [mode, setMode] = useState<LaneModeChoice>(lane.mode ?? "default");
  const [delay, setDelay] = useState(String(lane.delayMinutes));
  const [checkId, setCheckId] = useState(lane.requireExternalCheckId ?? "");
  const [excludeGlobs, setExcludeGlobs] = useState(
    (lane.excludeGlobs ?? []).join("\n"),
  );

  const delayNum = Number.parseInt(delay.trim(), 10);
  const delayValid =
    delay.trim() !== "" &&
    Number.isInteger(delayNum) &&
    delayNum >= 0 &&
    delayNum <= 1440;
  const globs = parseExcludeGlobs(excludeGlobs);
  const globsValid = globs.length <= 64;
  const valid = delayValid && globsValid;

  function apply(): void {
    if (!valid) return;

    const next: AutoPromotionLane = {
      class: lane.class,
      enabled,
      delayMinutes: delayNum,
      ...(mode !== "default" ? { mode } : {}),
      ...(checkId.trim() ? { requireExternalCheckId: checkId.trim() } : {}),
      ...(globs.length > 0 ? { excludeGlobs: globs } : {}),
    };

    onApply(next);
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-4"
      closeLabel={tSettings("cancel")}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <Button size="sm" type="button" variant="secondary" onClick={onClose}>
            {tSettings("cancel")}
          </Button>
          <Button
            data-testid="auto-promotion-lane-apply"
            disabled={!valid}
            size="sm"
            type="button"
            variant="primary"
            onClick={apply}
          >
            {tSettings("save")}
          </Button>
        </div>
      }
      size="lg"
      testId="auto-promotion-lane-modal"
      title={t("editLaneTitle", { class: t(`class.${lane.class}`) })}
      titleId="auto-promotion-lane-title"
      onClose={onClose}
    >
      <CheckboxField
        isSelected={enabled}
        onChange={(nextValue) => setEnabled(nextValue)}
      >
        {t("fieldEnabled")}
      </CheckboxField>

      <SelectField
        label={t("fieldMode")}
        options={[
          { value: "default", label: t("mode.default") },
          ...LANE_MODES.map((m) => ({ value: m, label: t(`mode.${m}`) })),
        ]}
        size="sm"
        value={mode}
        onChange={(nextValue) => setMode(nextValue as LaneModeChoice)}
      />

      <TextField
        inputMode="numeric"
        invalid={!delayValid}
        label={t("fieldDelay")}
        max={1440}
        min={0}
        size="sm"
        type="number"
        value={delay}
        onChange={(nextValue) => setDelay(nextValue)}
      />

      <TextField
        label={t("fieldCheck")}
        placeholder={t("fieldCheckPlaceholder")}
        size="sm"
        spellCheck={false}
        type="text"
        value={checkId}
        onChange={(nextValue) => setCheckId(nextValue)}
      />

      <TextareaField
        description={t("fieldExcludeHint")}
        label={t("fieldExclude")}
        placeholder={t("fieldExcludePlaceholder")}
        spellCheck={false}
        value={excludeGlobs}
        onChange={setExcludeGlobs}
      />
    </ModalSurface>
  );
}
