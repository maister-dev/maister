"use client";

import type {
  DeliveryPolicyOverride,
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
} from "@/lib/runs/delivery-policy";
import type { ReactElement } from "react";
import type { AttachedAgentProjectDeliveryContext } from "./attachment-delivery-helpers";

import { useTranslations } from "next-intl";
import { useState } from "react";

import { deliveryStrategyLabel } from "@/components/runs/delivery-strategy-label";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { apiErrorText } from "@/lib/api-error";
import { automaticDeliveryPushesRemote } from "@/lib/runs/delivery-policy";

import {
  evaluateAttachmentDeliveryPreview,
  normalizeDeliveryOverride,
} from "./attachment-delivery-helpers";

export {
  attachmentDeliveryPreview,
  evaluateAttachmentDeliveryPreview,
  isReportOnlyAttachment,
  type AttachedAgentProjectDeliveryContext,
  type AttachmentDeliveryPreviewResult,
} from "./attachment-delivery-helpers";

export function AttachmentDeliveryControls({
  busy,
  deliveryPolicyOverride,
  projectDelivery,
  onDeliveryPolicyOverrideChange,
}: {
  busy: boolean;
  deliveryPolicyOverride: DeliveryPolicyOverride | null;
  projectDelivery?: AttachedAgentProjectDeliveryContext;
  onDeliveryPolicyOverrideChange: (next: DeliveryPolicyOverride | null) => void;
}): ReactElement | null {
  const t = useTranslations("agentsAttach");
  const tLaunch = useTranslations("launch");
  const tApiErrors = useTranslations("apiErrors");
  const previewResult = evaluateAttachmentDeliveryPreview(
    projectDelivery,
    deliveryPolicyOverride,
  );
  const preview = previewResult.policy;
  const isBlocked = Boolean(
    projectDelivery && !projectDelivery.reportOnly && !preview,
  );
  const [expanded, setExpanded] = useState<boolean>(
    () => isBlocked || deliveryPolicyOverride !== null,
  );
  const [wasBlocked, setWasBlocked] = useState(isBlocked);

  if (isBlocked && !wasBlocked) {
    setWasBlocked(true);
    setExpanded(true);
  } else if (!isBlocked && wasBlocked) {
    setWasBlocked(false);
  }

  if (!projectDelivery) return null;
  const reset =
    deliveryPolicyOverride !== null ? (
      <Button
        data-testid="agent-delivery-policy-reset-btn"
        disabled={busy}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => onDeliveryPolicyOverrideChange(null)}
      >
        {t(
          projectDelivery.reportOnly
            ? "deliveryPolicyClear"
            : "deliveryPolicyReset",
        )}
      </Button>
    ) : null;

  if (projectDelivery.reportOnly) {
    return (
      <div className="flex flex-col gap-2">
        <p
          className="text-xs text-mute"
          data-testid="agent-delivery-policy-preview"
        >
          {t("deliveryPolicyReport")}
        </p>
        {reset}
      </div>
    );
  }
  const currentDelivery: DeliveryPolicyOverride = deliveryPolicyOverride ?? {};
  const effectiveStrategy =
    currentDelivery.strategy ?? projectDelivery.strategy;
  const publishesBranch = effectiveStrategy === "publish_branch";
  const automaticPushAllowed =
    projectDelivery.allowAutoPush && projectDelivery.allowAutoTrigger;
  const automaticTriggerAllowed =
    projectDelivery.allowAutoTrigger &&
    (projectDelivery.allowAutoPush ||
      !automaticDeliveryPushesRemote(
        effectiveStrategy,
        currentDelivery.push ?? projectDelivery.push,
      ));
  const strategyAllowed = (strategy: DeliveryPolicyStrategy): boolean =>
    projectDelivery.allowedStrategies?.includes(strategy) ?? true;
  const strategyLabel = (value: DeliveryPolicyStrategy): string =>
    deliveryStrategyLabel(value, (key) => t(key));
  const pushLabel = (value: DeliveryPolicyPush): string =>
    value === "on_success" ? t("pushOnSuccess") : t("pushNever");
  const triggerLabel = (value: DeliveryPolicyTrigger): string =>
    value === "auto_on_ready" ? t("triggerAutoOnReady") : t("triggerManual");
  const blockedMessage = ((): string => {
    const err = previewResult.error;

    if (!err) return t("deliveryPolicyBlocked");
    if (err.reason === "delivery_ai_rebase_flow_only") {
      return t("deliveryPolicyAiRebaseFlowOnly");
    }
    if (err.reason === "delivery_policy_inconsistent") {
      return t("deliveryPolicyInconsistent");
    }
    if (err.reason === "delivery_policy_restricted") {
      if (err.field === "strategy") return t("deliveryPolicyRestrictedStrategy");
      if (err.field === "push") return t("deliveryPolicyRestrictedPush");
      if (err.field === "trigger") return t("deliveryPolicyRestrictedTrigger");
      if (err.field === "targetBranch") {
        return t("deliveryPolicyRestrictedTargetBranch");
      }

      return t("deliveryPolicyBlocked");
    }
    if (err.code || err.reason) {
      const apiText = apiErrorText(
        {
          code: err.code ?? undefined,
          details: err.reason ? { reason: err.reason } : undefined,
        },
        tApiErrors,
      );

      if (apiText !== tApiErrors("requestFailed")) return apiText;
    }

    return t("deliveryPolicyBlocked");
  })();
  const hasProjectRestrictions =
    !projectDelivery.allowAutoPush ||
    !automaticTriggerAllowed ||
    (projectDelivery.allowedStrategies !== null &&
      projectDelivery.allowedStrategies.length < 5);

  return (
    <details
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      data-testid="agent-delivery-policy-override-control"
    >
      <summary className="cursor-pointer text-xs font-semibold text-ink">
        {t("deliveryPolicySection")}
        <span
          className="mt-1 block font-mono text-[11px] text-mute"
          data-testid="agent-delivery-policy-preview"
        >
          {preview ? (
            t("deliveryPolicyEffectivePreview", {
              origin:
                deliveryPolicyOverride !== null
                  ? t("originOverride")
                  : t("originInherited"),
              summary:
                preview.strategy === "pull_request"
                  ? `${strategyLabel(preview.strategy)} · ${preview.targetBranch} · ${preview.trigger === "auto_on_ready" ? tLaunch("prAutomaticPush") : tLaunch("prManualPush")}`
                  : `${strategyLabel(preview.strategy)} · ${pushLabel(preview.push)} · ${triggerLabel(preview.trigger)} · ${preview.targetBranch}`,
            })
          ) : (
            <span role="alert" className="text-danger">
              {blockedMessage}
            </span>
          )}
        </span>
      </summary>
      <div className="flex flex-col gap-2 pt-2">
        {reset}
        {hasProjectRestrictions ? (
          <p className="m-0 font-mono text-[11px] text-mute">
            {t("deliveryPolicyRestrictionsHint")}
          </p>
        ) : null}
        <SelectField
          disabled={busy}
          label={t("deliveryStrategyLabel")}
          options={[
            {
              value: "",
              label: t("deliveryInheritValue", {
                value: strategyLabel(projectDelivery.strategy),
              }),
            },
            {
              value: "pull_request",
              label: strategyLabel("pull_request"),
              disabled: !strategyAllowed("pull_request"),
            },
            {
              value: "merge",
              label: strategyLabel("merge"),
              disabled: !strategyAllowed("merge"),
            },
            {
              value: "rebase_merge",
              label: strategyLabel("rebase_merge"),
              disabled: !strategyAllowed("rebase_merge"),
            },
            {
              value: "ai_rebase_merge",
              label: strategyLabel("ai_rebase_merge"),
              disabled:
                !projectDelivery.flowBacked ||
                !strategyAllowed("ai_rebase_merge"),
            },
            {
              value: "publish_branch",
              label: strategyLabel("publish_branch"),
              disabled:
                !strategyAllowed("publish_branch") || !automaticPushAllowed,
            },
          ]}
          size="sm"
          testId="agent-delivery-strategy-select"
          value={currentDelivery.strategy ?? ""}
          onChange={(value) => {
            const strategy =
              value === "" ? undefined : (value as DeliveryPolicyStrategy);
            const resolved = strategy ?? projectDelivery.strategy;

            onDeliveryPolicyOverrideChange(
              normalizeDeliveryOverride({
                ...currentDelivery,
                strategy,
                ...(resolved === "publish_branch"
                  ? {
                      trigger: undefined,
                      push: undefined,
                      targetBranch: undefined,
                    }
                  : !projectDelivery.flowBacked &&
                      resolved !== "pull_request" &&
                      (currentDelivery.trigger ?? projectDelivery.trigger) ===
                        "auto_on_ready"
                    ? { trigger: "manual" as const }
                    : {}),
              }),
            );
          }}
        />
        {!publishesBranch ? (
          <>
            {effectiveStrategy !== "pull_request" ? (
              <SelectField
                disabled={busy}
                label={t("deliveryPushLabel")}
                options={[
                  {
                    value: "",
                    label: t("deliveryInheritValue", {
                      value: pushLabel(projectDelivery.push),
                    }),
                  },
                  { value: "never", label: pushLabel("never") },
                  {
                    value: "on_success",
                    label: pushLabel("on_success"),
                    disabled: !projectDelivery.allowAutoPush,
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
            ) : null}
            <SelectField
              disabled={busy}
              label={t("deliveryTriggerLabel")}
              options={[
                {
                  value: "",
                  label: t("deliveryInheritValue", {
                    value: triggerLabel(projectDelivery.trigger),
                  }),
                },
                { value: "manual", label: triggerLabel("manual") },
                {
                  value: "auto_on_ready",
                  label: triggerLabel("auto_on_ready"),
                  disabled:
                    !automaticTriggerAllowed ||
                    (!projectDelivery.flowBacked &&
                      effectiveStrategy !== "pull_request"),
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
          </>
        ) : null}
        {!publishesBranch ? (
          <TextField
            disabled={busy}
            label={t("deliveryTargetBranchLabel")}
            placeholder={
              projectDelivery.targetBranch ??
              projectDelivery.baseBranch ??
              projectDelivery.mainBranch
            }
            size="sm"
            testId="agent-delivery-target-branch-input"
            value={currentDelivery.targetBranch ?? ""}
            onBlur={() => {
              const trimmed = (currentDelivery.targetBranch ?? "").trim();

              if (trimmed !== (currentDelivery.targetBranch ?? "")) {
                onDeliveryPolicyOverrideChange(
                  normalizeDeliveryOverride({
                    ...currentDelivery,
                    targetBranch: trimmed === "" ? undefined : trimmed,
                  }),
                );
              }
            }}
            onChange={(raw) =>
              onDeliveryPolicyOverrideChange(
                normalizeDeliveryOverride({
                  ...currentDelivery,
                  targetBranch: raw === "" ? undefined : raw,
                }),
              )
            }
          />
        ) : null}
      </div>
    </details>
  );
}
