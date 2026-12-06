"use client";

import type { ReactElement } from "react";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";

import { useTranslations } from "next-intl";

import { ADAPTER_UI } from "@/lib/acp-runners/adapter-ui";

export function TaskEnforcementRefusalNotice({
  refusal,
}: {
  refusal: NodeEnforcementRefusal;
}): ReactElement {
  const t = useTranslations("launch");

  return (
    <p className="text-sm text-danger" role="alert">
      {t("admission.enforcementRefused", {
        node: refusal.nodeId,
        capability: t(`admission.enforcementClass.${refusal.capabilityClass}`),
        agent: ADAPTER_UI[refusal.capabilityAgent].label,
      })}
    </p>
  );
}
