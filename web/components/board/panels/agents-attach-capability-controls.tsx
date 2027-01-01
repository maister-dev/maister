"use client";

import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import {
  AttachmentDeliveryControls,
  type AttachedAgentProjectDeliveryContext,
} from "./attachment-delivery-controls";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

export type { AttachedAgentProjectDeliveryContext };

export type AttachedAgentSkillDriftView = Readonly<{
  kind: string;
  packageName: string;
  bundleId: string;
  slug: string;
}>;

function parseCsvList(raw: string): string[] | undefined {
  const items = [
    ...new Set(
      raw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ];

  return items.length > 0 ? items : undefined;
}

// Preserve separators while editing, but replace the local text when the
// parent resets or replaces the parsed list.
function useListDraft(value: readonly string[] | undefined): [string, (raw: string) => void] {
  const [raw, setRaw] = useState((value ?? []).join(", "));
  const external = (value ?? []).join(", ");
  const edited = (parseCsvList(raw) ?? []).join(", ");

  if (edited !== external) setRaw(external);

  return [raw, setRaw];
}

export function missingStrictAllowlist(override: AgentToolAuthorityOverride | null): boolean {
  return override?.strictEnforcement === true &&
    override.allowedTools === undefined &&
    override.allowedMcpServers === undefined;
}

function normalizeToolAuthorityOverride(
  next: AgentToolAuthorityOverride,
): AgentToolAuthorityOverride | null {
  const cleaned: AgentToolAuthorityOverride = {
    ...(next.withheldOptionalMcps && next.withheldOptionalMcps.length > 0
      ? { withheldOptionalMcps: next.withheldOptionalMcps }
      : {}),
    ...(next.allowedTools !== undefined
      ? { allowedTools: next.allowedTools }
      : {}),
    ...(next.allowedMcpServers !== undefined
      ? { allowedMcpServers: next.allowedMcpServers }
      : {}),
    ...(next.strictEnforcement === true
      ? { strictEnforcement: true }
      : {}),
  };

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function AttachCapabilityControls({
  busy,
  definitionUnavailable,
  flowBacked = false,
  availableSkills,
  selectedSkillDrift,
  inheritedSkillPins,
  selectedSkillPins,
  onSelectedSkillPinsChange,
  requiredMcpRefs = [],
  optionalMcpRefs,
  toolAuthorityOverride,
  toolAuthorityChanged,
  onToolAuthorityOverrideChange,
  nativeSubagentPolicy,
  nativeSubagentProhibitionAvailable,
  onNativeSubagentPolicyChange,
  deliveryPolicyOverride,
  projectDelivery,
  onDeliveryPolicyOverrideChange,
}: {
  busy: boolean;
  definitionUnavailable?: boolean;
  flowBacked?: boolean;
  availableSkills: readonly AgentSelectedSkillPin[];
  selectedSkillDrift: readonly AttachedAgentSkillDriftView[];
  inheritedSkillPins: readonly AgentSelectedSkillPin[];
  selectedSkillPins: AgentSelectedSkillPin[] | null;
  onSelectedSkillPinsChange: (next: AgentSelectedSkillPin[] | null) => void;
  requiredMcpRefs?: readonly string[];
  optionalMcpRefs: readonly string[];
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  toolAuthorityChanged?: boolean;
  onToolAuthorityOverrideChange: (
    next: AgentToolAuthorityOverride | null,
  ) => void;
  nativeSubagentPolicy: NativeSubagentPolicy;
  nativeSubagentProhibitionAvailable?: boolean | null;
  onNativeSubagentPolicyChange: (next: NativeSubagentPolicy) => void;
  deliveryPolicyOverride: DeliveryPolicyOverride | null;
  projectDelivery?: AttachedAgentProjectDeliveryContext;
  onDeliveryPolicyOverrideChange: (next: DeliveryPolicyOverride | null) => void;
}): ReactElement {
  const t = useTranslations("agentsAttach");
  const fieldLabel =
    "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

  const isPinnedSkills = selectedSkillPins !== null;
  const pinnedList = selectedSkillPins ?? [];
  const identity = (
    pin: Pick<AgentSelectedSkillPin, "packageName" | "bundleId" | "slug">,
  ): string => `${pin.packageName}:${pin.bundleId}:${pin.slug}`;
  const pinnedKeySet = new Set(pinnedList.map(identity));
  const pinnedSlugSet = new Set(pinnedList.map((pin) => pin.slug));
  const available = new Map(
    availableSkills.map((skill) => [identity(skill), skill]),
  );
  const unavailable = pinnedList.filter((pin) => !available.has(identity(pin)));
  const previewSkills = selectedSkillPins ?? inheritedSkillPins;
  const remainingDrift = selectedSkillDrift.filter((entry) => {
    const pin = pinnedList.find(
      (candidate) => identity(candidate) === identity(entry),
    );
    const current = available.get(identity(entry));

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
    const key = identity(candidate);

    if (checked) {
      if (pinnedKeySet.has(key) || pinnedSlugSet.has(candidate.slug)) return;
      onSelectedSkillPinsChange([...pinnedList, candidate]);
    } else {
      onSelectedSkillPinsChange(
        pinnedList.filter((pin) => identity(pin) !== key),
      );
    }
  }

  function remapDriftedSkills(): void {
    onSelectedSkillPinsChange(
      pinnedList.map((pin) => available.get(identity(pin)) ?? pin),
    );
  }

  const currentToolOverride: AgentToolAuthorityOverride =
    toolAuthorityOverride ?? {};
  const withheldSet = new Set(currentToolOverride.withheldOptionalMcps ?? []);
  const [toolsText, setToolsText] = useListDraft(currentToolOverride.allowedTools);
  const [mcpText, setMcpText] = useListDraft(currentToolOverride.allowedMcpServers);
  const denyExternalMcps = currentToolOverride.allowedMcpServers?.length === 0;
  const hasAllowlist =
    currentToolOverride.allowedTools !== undefined ||
    currentToolOverride.allowedMcpServers !== undefined;

  return (
    <div className="flex flex-col gap-4 border-t border-line-soft pt-3">
      {/* Selected package skills (F19 / DAD-05) */}
      <section
        className="flex flex-col gap-2"
        data-testid="agent-selected-skills-control"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={fieldLabel}>{t("selectedSkillsSection")}</span>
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
                    available.has(identity(entry)),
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
                const key = identity(skill);
                const selected = pinnedKeySet.has(key);
                const slugConflict = !selected && pinnedSlugSet.has(skill.slug);

                return (
                  <CheckboxField
                    key={key}
                    disabled={busy || slugConflict}
                    isSelected={selected}
                    testId={`agent-skill-pin-${key}`}
                    onChange={(checked) => toggleSkillPin(skill, checked)}
                  >
                    {key}
                  </CheckboxField>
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
                ? previewSkills.map(identity).join(", ")
                : "—",
          })}
        </p>
      </section>

      {definitionUnavailable ? (
        <p className="text-xs text-attention" role="alert">{t("blockerReason_definition_unavailable")}</p>
      ) : flowBacked ? (
        toolAuthorityOverride !== null || nativeSubagentPolicy === "forbidden" ? (
          <div className="flex flex-col items-start gap-2 text-xs text-attention">
            <p role="alert">{t("flowCapabilityUnsupported")}</p>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                if (toolAuthorityOverride !== null) onToolAuthorityOverrideChange(null);
                if (nativeSubagentPolicy === "forbidden") onNativeSubagentPolicyChange("inherited");
              }}
            >
              {t("resetUnsupportedCapabilities")}
            </Button>
          </div>
        ) : null
      ) : (
        <>
          {/* Tool & MCP authority (F19 / DAD-06) */}
          <section
            className="flex flex-col gap-2"
            data-testid="agent-tool-authority-control"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={fieldLabel}>{t("toolAuthoritySection")}</span>
              {toolAuthorityOverride !== null ? (
                <Button
                  data-testid="agent-tool-authority-reset-btn"
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setToolsText("");
                    setMcpText("");
                    onToolAuthorityOverrideChange(null);
                  }}
                >
                  {t("toolAuthorityReset")}
                </Button>
              ) : null}
            </div>
            <CheckboxField
              disabled={
                busy || (!hasAllowlist && !currentToolOverride.strictEnforcement)
              }
              isSelected={currentToolOverride.strictEnforcement === true}
              testId="agent-tool-authority-strict"
              onChange={(checked) =>
                onToolAuthorityOverrideChange(
                  normalizeToolAuthorityOverride({
                    ...currentToolOverride,
                    strictEnforcement: checked ? true : undefined,
                  }),
                )
              }
            >
              {t("toolAuthorityStrict")}
            </CheckboxField>
            {missingStrictAllowlist(toolAuthorityOverride) ? (
              <p className="m-0 text-xs text-attention" role="alert">
                {t("strictNeedsAllowlist")}
              </p>
            ) : null}
            <TextField
              disabled={busy}
              label={t("toolAuthorityAllowedTools")}
              placeholder={t("toolAuthorityAllowedToolsPlaceholder")}
              size="sm"
              testId="agent-allowed-tools-input"
              value={toolsText}
              onChange={(raw) => {
                setToolsText(raw);
                onToolAuthorityOverrideChange(
                  normalizeToolAuthorityOverride({
                    ...currentToolOverride,
                    allowedTools: parseCsvList(raw),
                  }),
                );
              }}
            />
            <CheckboxField
              disabled={busy}
              isSelected={denyExternalMcps}
              testId="agent-deny-external-mcps"
              onChange={(checked) => {
                setMcpText("");
                onToolAuthorityOverrideChange(
                  normalizeToolAuthorityOverride({
                    ...currentToolOverride,
                    allowedMcpServers: checked ? [] : undefined,
                  }),
                );
              }}
            >
              {t("toolAuthorityDenyExternalMcps")}
            </CheckboxField>
            <TextField
              disabled={busy || denyExternalMcps}
              label={t("toolAuthorityAllowedMcps")}
              placeholder={t("toolAuthorityAllowedMcpsPlaceholder")}
              size="sm"
              testId="agent-allowed-mcps-input"
              value={mcpText}
              onChange={(raw) => {
                setMcpText(raw);
                onToolAuthorityOverrideChange(
                  normalizeToolAuthorityOverride({
                    ...currentToolOverride,
                    allowedMcpServers: parseCsvList(raw),
                  }),
                );
              }}
            />
            {optionalMcpRefs.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-mute">
                  {t("toolAuthorityWithholdMcps")}
                </span>
                {optionalMcpRefs.map((refId) => (
                  <CheckboxField
                    key={refId}
                    disabled={busy}
                    isSelected={withheldSet.has(refId)}
                    testId={`agent-withhold-mcp-${refId}`}
                    onChange={(checked) => {
                      const next = new Set(withheldSet);

                      if (checked) next.add(refId);
                      else next.delete(refId);
                      onToolAuthorityOverrideChange(
                        normalizeToolAuthorityOverride({
                          ...currentToolOverride,
                          withheldOptionalMcps: [...next].sort(),
                        }),
                      );
                    }}
                  >
                    {refId}
                  </CheckboxField>
                ))}
              </div>
            ) : null}
            {(() => {
              const candidateMcps = [
                ...new Set([
                  ...requiredMcpRefs,
                  ...optionalMcpRefs.filter((ref) => !withheldSet.has(ref)),
                ]),
              ].sort((a, b) => a.localeCompare(b));
              const effectiveMcps =
                currentToolOverride.allowedMcpServers !== undefined
                  ? candidateMcps.filter((ref) =>
                      currentToolOverride.allowedMcpServers!.includes(ref),
                    )
                  : candidateMcps;

              return (
                <p
                  className="m-0 font-mono text-[11px] text-mute"
                  data-testid="agent-effective-mcps-preview"
                >
                  {effectiveMcps.length > 0
                    ? t("toolAuthorityEffectiveMcps", {
                        mcps: effectiveMcps.join(", "),
                      })
                    : t("toolAuthorityNoEffectiveMcps")}{" "}
                  ·{" "}
                  {toolAuthorityOverride !== null
                    ? t("toolAuthorityPreviewRestricted")
                    : t("toolAuthorityPreviewInherited")}
                </p>
              );
            })()}
          </section>

          {/* Native subagent policy (F19 / EDGE-DAD-01) */}
          <section
            className="flex flex-col gap-1.5"
            data-testid="agent-native-subagent-policy-control"
          >
            <SelectField
              disabled={busy}
              label={t("nativeSubagentPolicyLabel")}
              options={[
                { value: "inherited", label: t("nativeSubagentInherited") },
                { value: "allowed", label: t("nativeSubagentAllowed") },
                {
                  value: "forbidden",
                  label: t("nativeSubagentForbidden"),
                  disabled:
                    nativeSubagentProhibitionAvailable !== true &&
                    nativeSubagentPolicy !== "forbidden",
                },
              ]}
              size="sm"
              testId="agent-native-subagent-policy-select"
              value={nativeSubagentPolicy}
              onChange={(nextValue) =>
                onNativeSubagentPolicyChange(nextValue as NativeSubagentPolicy)
              }
            />
            {nativeSubagentPolicy === "forbidden" &&
            nativeSubagentProhibitionAvailable !== true ? (
              <div
                className="flex flex-col items-start gap-1.5 rounded-md border border-attention/50 bg-attention-soft px-2.5 py-2 text-[11px] text-attention"
                role="alert"
              >
                <p className="m-0">
                  {toolAuthorityChanged
                    ? t("nativeSubagentRecheck")
                    : t("nativeSubagentForbiddenUnavailable")}
                </p>
                <Button
                  data-testid="agent-native-subagent-reset-btn"
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => onNativeSubagentPolicyChange("inherited")}
                >
                  {t("nativeSubagentResetToInherited")}
                </Button>
              </div>
            ) : (
              <p className="m-0 text-[11px] text-mute">
                {toolAuthorityChanged
                  ? t("nativeSubagentRecheck")
                  : nativeSubagentProhibitionAvailable !== true
                    ? t("nativeSubagentForbiddenUnavailable")
                    : t("nativeSubagentPolicyHint")}
              </p>
            )}
          </section>
        </>
      )}

      <AttachmentDeliveryControls
        busy={busy}
        deliveryPolicyOverride={deliveryPolicyOverride}
        projectDelivery={projectDelivery}
        onDeliveryPolicyOverrideChange={onDeliveryPolicyOverrideChange}
      />
    </div>
  );
}
