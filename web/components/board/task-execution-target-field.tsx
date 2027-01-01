"use client";

import type { SelectOption } from "@/components/ui/select-field";
import type { ReactElement } from "react";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { SelectField } from "@/components/ui/select-field";

/** One choice encodes exactly one target. Keep the existing Flow picker for projects with no agents. */
export function TaskExecutionTargetField({
  flowLabel,
  flowNone,
  flowId,
  agentLinkId,
  flows,
  agents,
  disabled,
  unavailableReason,
  manageAgentsHref,
  manageAgentsLabel,
  onChange,
}: {
  flowLabel: string;
  flowNone: string;
  flowId: string;
  agentLinkId: string;
  flows: readonly SelectOption[];
  agents: readonly SelectOption[];
  disabled: boolean;
  unavailableReason?: string | null;
  manageAgentsHref?: string;
  manageAgentsLabel?: string;
  onChange: (flowId: string, agentLinkId: string) => void;
}): ReactElement {
  const t = useTranslations("board");
  const hasAgents = agents.length > 0 || agentLinkId !== "";
  const choices =
    agentLinkId && !agents.some((agent) => agent.value === agentLinkId)
      ? [
          ...agents,
          {
            value: agentLinkId,
            label: t("editAgentUnavailable"),
            disabled: true,
          },
        ]
      : agents;

  return (
    <div className="grid gap-1.5">
      <SelectField
        disabled={disabled}
        label={hasAgents ? t("executionTarget") : flowLabel}
        options={
          hasAgents
            ? [
                { value: "", label: t("unassignedTarget") },
                ...flows.map((flow) => ({
                  ...flow,
                  value: "flow:" + flow.value,
                  label: flowLabel + " · " + flow.label,
                })),
                ...choices.map((agent) => ({
                  ...agent,
                  value: "agent:" + agent.value,
                  label: t("agentTarget") + " · " + agent.label,
                })),
              ]
            : [{ value: "", label: flowNone }, ...flows]
        }
        testId="task-execution-target"
        value={
          !hasAgents
            ? flowId
            : agentLinkId
              ? "agent:" + agentLinkId
              : flowId
                ? "flow:" + flowId
                : ""
        }
        onChange={(next) => {
          if (!hasAgents) onChange(next, "");
          else if (next.startsWith("agent:")) onChange("", next.slice(6));
          else onChange(next.slice(5), "");
        }}
      />
      {unavailableReason ? (
        <p
          className="m-0 text-xs text-attention"
          data-testid="task-edit-agent-unavailable-notice"
          role="alert"
        >
          {unavailableReason}
          {manageAgentsHref && manageAgentsLabel ? (
            <>
              {" "}
              <Link
                className="underline"
                data-testid="task-edit-manage-agents-link"
                href={manageAgentsHref}
              >
                {manageAgentsLabel}
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
