"use client";

import type { AgentSelectedSkillPin } from "@/lib/agents/capability-controls-schema";
import type { ReactElement } from "react";
import type { AttachedAgentSkillDriftView } from "./agents-attach-capability-helpers";

import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";

import { skillPinIdentity } from "./agents-attach-capability-helpers";

const FIELD_LABEL =
  "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

export function AttachSelectedSkillsSection({
  busy,
  availableSkills,
  selectedSkillDrift,
  inheritedSkillPins,
  selectedSkillPins,
  onSelectedSkillPinsChange,
}: {
  busy: boolean;
  availableSkills: readonly AgentSelectedSkillPin[];
  selectedSkillDrift: readonly AttachedAgentSkillDriftView[];
  inheritedSkillPins: readonly AgentSelectedSkillPin[];
  selectedSkillPins: AgentSelectedSkillPin[] | null;
  onSelectedSkillPinsChange: (next: AgentSelectedSkillPin[] | null) => void;
}): ReactElement {
  const t = useTranslations("agentsAttach");

  const isPinnedSkills = selectedSkillPins !== null;
  const pinnedList = selectedSkillPins ?? [];
  const pinnedKeySet = new Set(pinnedList.map(skillPinIdentity));
  const pinnedSlugSet = new Set(pinnedList.map((pin) => pin.slug));
  const available = new Map(
    availableSkills.map((skill) => [skillPinIdentity(skill), skill]),
  );
  const unavailable = pinnedList.filter(
    (pin) => !available.has(skillPinIdentity(pin)),
  );
  const previewSkills = selectedSkillPins ?? inheritedSkillPins;
  const remainingDrift = selectedSkillDrift.filter((entry) => {
    const pin = pinnedList.find(
      (candidate) => skillPinIdentity(candidate) === skillPinIdentity(entry),
    );
    const current = available.get(skillPinIdentity(entry));

    return (
      pin &&
      (!current ||
        pin.treeDigest !== current.treeDigest ||
        pin.packageInstallId !== current.packageInstallId ||
        pin.attachmentId !== current.attachmentId ||
        pin.resolvedRevision !== current.resolvedRevision)
    );
  });

  function toggleSkillPin(
    candidate: AgentSelectedSkillPin,
    checked: boolean,
  ): void {
    const key = skillPinIdentity(candidate);

    if (checked) {
      if (pinnedKeySet.has(key) || pinnedSlugSet.has(candidate.slug)) return;
      onSelectedSkillPinsChange([...pinnedList, candidate]);
    } else {
      onSelectedSkillPinsChange(
        pinnedList.filter((pin) => skillPinIdentity(pin) !== key),
      );
    }
  }

  function remapDriftedSkills(): void {
    onSelectedSkillPinsChange(
      pinnedList.map((pin) => available.get(skillPinIdentity(pin)) ?? pin),
    );
  }

  return (
    <section
      className="flex flex-col gap-2"
      data-testid="agent-selected-skills-control"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={FIELD_LABEL}>{t("selectedSkillsSection")}</span>
        {isPinnedSkills ? (
          <Button
            data-testid="agent-selected-skills-reset-btn"
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onSelectedSkillPinsChange(null)}
          >
            {t("selectedSkillsRestore")}
          </Button>
        ) : null}
      </div>
      <CheckboxField
        disabled={busy}
        isSelected={isPinnedSkills}
        testId="agent-selected-skills-explicit-toggle"
        onChange={(checked) => {
          if (!checked) {
            onSelectedSkillPinsChange(null);
          } else {
            const inherited = inheritedSkillPins.filter(
              (pin) =>
                inheritedSkillPins.findLastIndex(
                  (other) => other.slug === pin.slug,
                ) ===
                inheritedSkillPins.findIndex(
                  (other) => other.slug === pin.slug,
                ),
            );

            onSelectedSkillPinsChange(inherited);
          }
        }}
      >
        {t("selectedSkillsPinExplicit")}
      </CheckboxField>
      {remainingDrift.length > 0 ? (
        <div
          className="flex flex-col gap-1.5 rounded-md border border-attention/50 bg-attention-soft px-2.5 py-2 text-[11px] text-attention"
          data-testid="agent-selected-skills-drift"
        >
          <span>
            {t("selectedSkillsDriftNotice", {
              skills: remainingDrift
                .map((entry) => {
                  const kindLabel =
                    entry.kind === "missing_package"
                      ? t("driftKindMissingPackage")
                      : entry.kind === "missing_skill"
                        ? t("driftKindMissingSkill")
                        : entry.kind === "bundle_changed"
                          ? t("driftKindBundleChanged")
                          : entry.kind;

                  return `${entry.packageName}:${entry.slug} (${kindLabel})`;
                })
                .join(", "),
            })}
          </span>
          <div className="flex flex-wrap gap-2">
            <Button
              data-testid="agent-selected-skills-remap-btn"
              disabled={
                busy ||
                !remainingDrift.some((entry) =>
                  available.has(skillPinIdentity(entry)),
                )
              }
              size="sm"
              type="button"
              variant="secondary"
              onClick={remapDriftedSkills}
            >
              {t("selectedSkillsRemap")}
            </Button>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => onSelectedSkillPinsChange(null)}
            >
              {t("selectedSkillsRestore")}
            </Button>
          </div>
        </div>
      ) : null}
      {isPinnedSkills ? (
        availableSkills.length > 0 || unavailable.length > 0 ? (
          <div className="flex flex-col gap-1.5 pl-1">
            {[...unavailable, ...availableSkills].map((skill) => {
              const key = skillPinIdentity(skill);
              const selected = pinnedKeySet.has(key);
              const slugConflict = !selected && pinnedSlugSet.has(skill.slug);

              return (
                <div key={key} className="flex flex-col gap-0.5">
                  <CheckboxField
                    disabled={busy || slugConflict}
                    isSelected={selected}
                    testId={`agent-skill-pin-${key}`}
                    onChange={(checked) => toggleSkillPin(skill, checked)}
                  >
                    {key}
                  </CheckboxField>
                  {slugConflict ? (
                    <span className="pl-6 font-mono text-[10.5px] text-mute">
                      {t("selectedSkillsSlugConflict", { slug: skill.slug })}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="m-0 font-mono text-[11px] text-mute">
            {t("selectedSkillsNoneAvailable")}
          </p>
        )
      ) : null}
      <p
        className="m-0 font-mono text-[11px] text-mute"
        data-testid="agent-selected-skills-preview"
      >
        {t("selectedSkillsEffectivePreview", {
          mode: isPinnedSkills ? t("originOverride") : t("originInherited"),
          skills:
            previewSkills.length > 0
              ? previewSkills.map(skillPinIdentity).join(", ")
              : "—",
        })}
      </p>
    </section>
  );
}
