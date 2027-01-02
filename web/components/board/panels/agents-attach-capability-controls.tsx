"use client";

import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { ReactElement } from "react";
import type { AttachedAgentSkillDriftView } from "./agents-attach-capability-helpers";
import type { AttachedAgentProjectDeliveryContext } from "./attachment-delivery-controls";

import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

import { AttachSelectedSkillsSection } from "./agents-attach-selected-skills-section";
import { AttachToolAuthoritySection } from "./agents-attach-tool-authority-section";
import { AttachmentDeliveryControls } from "./attachment-delivery-controls";

export type { AttachedAgentProjectDeliveryContext };
export type { AttachedAgentSkillDriftView } from "./agents-attach-capability-helpers";
export { missingStrictAllowlist } from "./agents-attach-capability-helpers";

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

  return (
    <div className="flex flex-col gap-4 border-t border-line-soft pt-3">
      {/* Selected package skills (F19 / DAD-05) */}
      <AttachSelectedSkillsSection
        availableSkills={availableSkills}
        busy={busy}
        inheritedSkillPins={inheritedSkillPins}
        selectedSkillDrift={selectedSkillDrift}
        selectedSkillPins={selectedSkillPins}
        onSelectedSkillPinsChange={onSelectedSkillPinsChange}
      />

      {definitionUnavailable ? (
        <p className="text-xs text-attention" role="alert">
          {t("blockerReason_definition_unavailable")}
        </p>
      ) : flowBacked ? (
        toolAuthorityOverride !== null ||
        nativeSubagentPolicy === "forbidden" ? (
          <div className="flex flex-col items-start gap-2 text-xs text-attention">
            <p role="alert">{t("flowCapabilityUnsupported")}</p>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                if (toolAuthorityOverride !== null)
                  onToolAuthorityOverrideChange(null);
                if (nativeSubagentPolicy === "forbidden")
                  onNativeSubagentPolicyChange("inherited");
              }}
            >
              {t("resetUnsupportedCapabilities")}
            </Button>
          </div>
        ) : null
      ) : (
        <AttachToolAuthoritySection
          busy={busy}
          nativeSubagentPolicy={nativeSubagentPolicy}
          nativeSubagentProhibitionAvailable={
            nativeSubagentProhibitionAvailable
          }
          optionalMcpRefs={optionalMcpRefs}
          requiredMcpRefs={requiredMcpRefs}
          toolAuthorityChanged={toolAuthorityChanged}
          toolAuthorityOverride={toolAuthorityOverride}
          onNativeSubagentPolicyChange={onNativeSubagentPolicyChange}
          onToolAuthorityOverrideChange={onToolAuthorityOverrideChange}
        />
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
