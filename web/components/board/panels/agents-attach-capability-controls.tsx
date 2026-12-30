"use client";

import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type {
  DeliveryPolicyOverride,
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
} from "@/lib/runs/delivery-policy";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

export type AttachedAgentSkillDriftView = Readonly<{
  kind: string;
  packageName: string;
  bundleId: string;
  slug: string;
}>;

export type AttachedAgentProjectDeliveryContext = Readonly<{
  strategy: DeliveryPolicyStrategy;
  push: DeliveryPolicyPush;
  trigger: DeliveryPolicyTrigger;
  targetBranch: string;
  allowedStrategies: readonly DeliveryPolicyStrategy[] | null;
  allowAutoPush: boolean;
  allowAutoTrigger: boolean;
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

function normalizeToolAuthorityOverride(
  next: AgentToolAuthorityOverride,
): AgentToolAuthorityOverride | null {
  const cleaned: AgentToolAuthorityOverride = {
    ...(next.withheldOptionalMcps && next.withheldOptionalMcps.length > 0
      ? { withheldOptionalMcps: next.withheldOptionalMcps }
      : {}),
    ...(next.allowedTools && next.allowedTools.length > 0
      ? { allowedTools: next.allowedTools }
      : {}),
    ...(next.allowedMcpServers && next.allowedMcpServers.length > 0
      ? { allowedMcpServers: next.allowedMcpServers }
      : {}),
    ...(next.strictEnforcement === true ? { strictEnforcement: true } : {}),
  };

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function normalizeDeliveryOverride(
  next: DeliveryPolicyOverride,
): DeliveryPolicyOverride | null {
  const cleaned: DeliveryPolicyOverride = {
    ...(next.strategy !== undefined ? { strategy: next.strategy } : {}),
    ...(next.push !== undefined ? { push: next.push } : {}),
    ...(next.trigger !== undefined ? { trigger: next.trigger } : {}),
    ...(next.targetBranch !== undefined && next.targetBranch !== null
      ? { targetBranch: next.targetBranch }
      : {}),
  };

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function AttachCapabilityControls({
  busy,
  availableSkills,
  selectedSkillDrift,
  effectiveSkillSlugs,
  selectedSkillPins,
  onSelectedSkillPinsChange,
  optionalMcpRefs,
  toolAuthorityOverride,
  onToolAuthorityOverrideChange,
  nativeSubagentPolicy,
  onNativeSubagentPolicyChange,
  deliveryPolicyOverride,
  projectDelivery,
  onDeliveryPolicyOverrideChange,
}: {
  busy: boolean;
  availableSkills: readonly AgentSelectedSkillPin[];
  selectedSkillDrift: readonly AttachedAgentSkillDriftView[];
  effectiveSkillSlugs: readonly string[];
  selectedSkillPins: AgentSelectedSkillPin[] | null;
  onSelectedSkillPinsChange: (next: AgentSelectedSkillPin[] | null) => void;
  optionalMcpRefs: readonly string[];
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  onToolAuthorityOverrideChange: (
    next: AgentToolAuthorityOverride | null,
  ) => void;
  nativeSubagentPolicy: NativeSubagentPolicy;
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
  const pinnedKeySet = new Set(
    pinnedList.map((pin) => `${pin.packageName}:${pin.bundleId}:${pin.slug}`),
  );
  const pinnedSlugSet = new Set(pinnedList.map((pin) => pin.slug));
  const previewSlugs = isPinnedSkills
    ? pinnedList.map((pin) => pin.slug)
    : effectiveSkillSlugs;

  function toggleSkillPin(
    candidate: AgentSelectedSkillPin,
    checked: boolean,
  ): void {
    const key = `${candidate.packageName}:${candidate.bundleId}:${candidate.slug}`;

    if (checked) {
      if (pinnedKeySet.has(key) || pinnedSlugSet.has(candidate.slug)) return;
      onSelectedSkillPinsChange([...pinnedList, candidate]);
    } else {
      onSelectedSkillPinsChange(
        pinnedList.filter(
          (pin) => `${pin.packageName}:${pin.bundleId}:${pin.slug}` !== key,
        ),
      );
    }
  }

  function remapDriftedSkills(): void {
    const byPkgSlug = new Map(
      availableSkills.map((s) => [`${s.packageName}:${s.slug}`, s] as const),
    );
    const bySlug = new Map(availableSkills.map((s) => [s.slug, s] as const));
    const remapped: AgentSelectedSkillPin[] = [];
    const seenSlugs = new Set<string>();

    for (const pin of pinnedList) {
      const replacement =
        byPkgSlug.get(`${pin.packageName}:${pin.slug}`) ?? bySlug.get(pin.slug);

      if (replacement && !seenSlugs.has(replacement.slug)) {
        remapped.push(replacement);
        seenSlugs.add(replacement.slug);
      }
    }
    onSelectedSkillPinsChange(remapped);
  }

  const currentToolOverride: AgentToolAuthorityOverride =
    toolAuthorityOverride ?? {};
  const withheldSet = new Set(currentToolOverride.withheldOptionalMcps ?? []);

  const currentDelivery: DeliveryPolicyOverride = deliveryPolicyOverride ?? {};
  const effectiveStrategy =
    currentDelivery.strategy ?? projectDelivery?.strategy ?? "pull_request";
  const effectivePush =
    currentDelivery.push ?? projectDelivery?.push ?? "never";
  const effectiveTrigger =
    currentDelivery.trigger ?? projectDelivery?.trigger ?? "manual";
  const effectiveTargetBranch =
    currentDelivery.targetBranch ?? projectDelivery?.targetBranch ?? "main";
  const allowedStrategies = projectDelivery?.allowedStrategies ?? null;

  const strategyAllowed = (strategy: DeliveryPolicyStrategy): boolean =>
    allowedStrategies === null || allowedStrategies.includes(strategy);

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
              const initial = availableSkills.filter((skill) =>
                effectiveSkillSlugs.includes(skill.slug),
              );

              onSelectedSkillPinsChange(initial);
            }
          }}
        >
          {t("selectedSkillsPinExplicit")}
        </CheckboxField>
        {selectedSkillDrift.length > 0 ? (
          <div
            className="flex flex-col gap-1.5 rounded-md border border-attention/50 bg-attention-soft px-2.5 py-2 text-[11px] text-attention"
            data-testid="agent-selected-skills-drift"
          >
            <span>
              {t("selectedSkillsDriftNotice", {
                skills: selectedSkillDrift
                  .map((entry) => `${entry.packageName}:${entry.slug} (${entry.kind})`)
                  .join(", "),
              })}
            </span>
            <div className="flex flex-wrap gap-2">
              <Button
                data-testid="agent-selected-skills-remap-btn"
                disabled={busy || availableSkills.length === 0}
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
          availableSkills.length > 0 ? (
            <div className="flex flex-col gap-1.5 pl-1">
              {availableSkills.map((skill) => {
                const key = `${skill.packageName}:${skill.bundleId}:${skill.slug}`;
                const selected = pinnedKeySet.has(key);
                const slugConflict = !selected && pinnedSlugSet.has(skill.slug);

                return (
                  <CheckboxField
                    key={key}
                    disabled={busy || slugConflict}
                    isSelected={selected}
                    testId={`agent-skill-pin-${skill.slug}`}
                    onChange={(checked) => toggleSkillPin(skill, checked)}
                  >
                    {`${skill.packageName}:${skill.slug}`}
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
            mode: isPinnedSkills
              ? t("originOverride")
              : t("originInherited"),
            skills: previewSlugs.length > 0 ? previewSlugs.join(", ") : "—",
          })}
        </p>
      </section>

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
              onClick={() => onToolAuthorityOverrideChange(null)}
            >
              {t("toolAuthorityReset")}
            </Button>
          ) : null}
        </div>
        <CheckboxField
          disabled={busy}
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
        <TextField
          disabled={busy}
          label={t("toolAuthorityAllowedTools")}
          placeholder={t("toolAuthorityAllowedToolsPlaceholder")}
          size="sm"
          testId="agent-allowed-tools-input"
          value={(currentToolOverride.allowedTools ?? []).join(", ")}
          onChange={(raw) =>
            onToolAuthorityOverrideChange(
              normalizeToolAuthorityOverride({
                ...currentToolOverride,
                allowedTools: parseCsvList(raw),
              }),
            )
          }
        />
        <TextField
          disabled={busy}
          label={t("toolAuthorityAllowedMcps")}
          placeholder={t("toolAuthorityAllowedMcpsPlaceholder")}
          size="sm"
          testId="agent-allowed-mcps-input"
          value={(currentToolOverride.allowedMcpServers ?? []).join(", ")}
          onChange={(raw) =>
            onToolAuthorityOverrideChange(
              normalizeToolAuthorityOverride({
                ...currentToolOverride,
                allowedMcpServers: parseCsvList(raw),
              }),
            )
          }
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
        <p className="m-0 font-mono text-[11px] text-mute">
          {toolAuthorityOverride !== null
            ? t("toolAuthorityPreviewRestricted")
            : t("toolAuthorityPreviewInherited")}
        </p>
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
            { value: "forbidden", label: t("nativeSubagentForbidden") },
          ]}
          size="sm"
          testId="agent-native-subagent-policy-select"
          value={nativeSubagentPolicy}
          onChange={(nextValue) =>
            onNativeSubagentPolicyChange(nextValue as NativeSubagentPolicy)
          }
        />
        <p className="m-0 text-[11px] text-mute">
          {t("nativeSubagentPolicyHint")}
        </p>
      </section>

      {/* Delivery policy override (F19 / DAD-07) */}
      <section
        className="flex flex-col gap-2"
        data-testid="agent-delivery-policy-override-control"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={fieldLabel}>{t("deliveryPolicySection")}</span>
          {deliveryPolicyOverride !== null ? (
            <Button
              data-testid="agent-delivery-policy-reset-btn"
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => onDeliveryPolicyOverrideChange(null)}
            >
              {t("deliveryPolicyReset")}
            </Button>
          ) : null}
        </div>
        <SelectField
          disabled={busy}
          label={t("deliveryStrategyLabel")}
          options={[
            {
              value: "",
              label: t("deliveryInheritValue", {
                value: projectDelivery?.strategy ?? "pull_request",
              }),
            },
            {
              value: "pull_request",
              label: "pull_request",
              disabled: !strategyAllowed("pull_request"),
            },
            {
              value: "merge",
              label: "merge",
              disabled: !strategyAllowed("merge"),
            },
            {
              value: "rebase_merge",
              label: "rebase_merge",
              disabled: !strategyAllowed("rebase_merge"),
            },
            {
              value: "ai_rebase_merge",
              label: "ai_rebase_merge",
              disabled: !strategyAllowed("ai_rebase_merge"),
            },
            {
              value: "publish_branch",
              label: "publish_branch",
              disabled: !strategyAllowed("publish_branch"),
            },
          ]}
          size="sm"
          testId="agent-delivery-strategy-select"
          value={currentDelivery.strategy ?? ""}
          onChange={(nextValue) =>
            onDeliveryPolicyOverrideChange(
              normalizeDeliveryOverride({
                ...currentDelivery,
                strategy:
                  nextValue === ""
                    ? undefined
                    : (nextValue as DeliveryPolicyStrategy),
              }),
            )
          }
        />
        <SelectField
          disabled={busy}
          label={t("deliveryPushLabel")}
          options={[
            {
              value: "",
              label: t("deliveryInheritValue", {
                value: projectDelivery?.push ?? "never",
              }),
            },
            { value: "never", label: "never" },
            {
              value: "on_success",
              label: "on_success",
              disabled: projectDelivery?.allowAutoPush === false,
            },
          ]}
          size="sm"
          testId="agent-delivery-push-select"
          value={currentDelivery.push ?? ""}
          onChange={(nextValue) =>
            onDeliveryPolicyOverrideChange(
              normalizeDeliveryOverride({
                ...currentDelivery,
                push:
                  nextValue === ""
                    ? undefined
                    : (nextValue as DeliveryPolicyPush),
              }),
            )
          }
        />
        <SelectField
          disabled={busy}
          label={t("deliveryTriggerLabel")}
          options={[
            {
              value: "",
              label: t("deliveryInheritValue", {
                value: projectDelivery?.trigger ?? "manual",
              }),
            },
            { value: "manual", label: "manual" },
            {
              value: "auto_on_ready",
              label: "auto_on_ready",
              disabled: projectDelivery?.allowAutoTrigger === false,
            },
          ]}
          size="sm"
          testId="agent-delivery-trigger-select"
          value={currentDelivery.trigger ?? ""}
          onChange={(nextValue) =>
            onDeliveryPolicyOverrideChange(
              normalizeDeliveryOverride({
                ...currentDelivery,
                trigger:
                  nextValue === ""
                    ? undefined
                    : (nextValue as DeliveryPolicyTrigger),
              }),
            )
          }
        />
        <TextField
          disabled={busy}
          label={t("deliveryTargetBranchLabel")}
          placeholder={projectDelivery?.targetBranch ?? "main"}
          size="sm"
          testId="agent-delivery-target-branch-input"
          value={currentDelivery.targetBranch ?? ""}
          onChange={(raw) =>
            onDeliveryPolicyOverrideChange(
              normalizeDeliveryOverride({
                ...currentDelivery,
                targetBranch: raw.trim() === "" ? undefined : raw.trim(),
              }),
            )
          }
        />
        <p
          className="m-0 font-mono text-[11px] text-mute"
          data-testid="agent-delivery-policy-preview"
        >
          {t("deliveryPolicyEffectivePreview", {
            origin:
              deliveryPolicyOverride !== null
                ? t("originOverride")
                : t("originInherited"),
            summary: `${effectiveStrategy} · push:${effectivePush} · ${effectiveTrigger} · ${effectiveTargetBranch}`,
          })}
        </p>
      </section>
    </div>
  );
}
