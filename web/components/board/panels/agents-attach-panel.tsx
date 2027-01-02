"use client";

import type {
  AttachedAgentProjectDeliveryContext,
  AttachedAgentSkillDriftView,
} from "@/components/board/panels/agents-attach-capability-controls";
import type { BindingReview } from "@/lib/agents/binding-review";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { AgentActivitySummary } from "@/lib/agents/activity-queries";
import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { ReactElement } from "react";
import type {
  AgentConfigParam,
  AgentRouteWhenSource,
} from "@/lib/agents/definition";
import type { ProjectSourceReview } from "@/lib/agents/project-source-review-types";
import type { AttachmentEligibilityBlocker } from "@/lib/tasks/execution-target-schema";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";

import { Tooltip } from "@heroui/react";
import { useState, useTransition } from "react";
import { DocumentTextIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { deliveryStrategyLabel } from "@/components/runs/delivery-strategy-label";
import { formatCronSummary } from "@/components/schedules/cron-summary-text";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { SelectField } from "@/components/ui/select-field";
import { AgentRetryBatchControl } from "@/components/agents/agent-retry-batch-control";
import { isReportOnlyAttachment } from "@/components/board/panels/attachment-delivery-controls";
import {
  AttachEditModal,
  sendJson,
} from "@/components/board/panels/agents-attach-edit-modal";
import { countActiveEventFilters } from "@/lib/agents/event-match";
import {
  eventCatalogMessageKey,
  getEventCatalogEntry,
} from "@/lib/domain-events/event-catalog";

export type AttachScheduleView = {
  id?: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr?: string;
  timezone?: string;
  eventKinds?: string[];
  eventFilters?: AgentEventMatchFilters | null;
  enabled: boolean;
  requestAtLaunch?: string | null;
  assignmentReview?: ProjectSourceReview | null;
};

export type AutoApplyMode = "off" | "permissions" | "full";
export type OnBudgetBreachMode =
  "escalate" | "terminate" | "terminate_restorable";

// (ADR-106) Instance runner-policy override projection (the AgentRunnerPolicy
// `{autoApply, onBudgetBreach}` shape). Each field unset → inherit the agent
// `recommended`, then the project/platform default.
export type ExecutionPolicyOverrideView = {
  autoApply?: AutoApplyMode;
  onBudgetBreach?: OnBudgetBreachMode;
};

// (ADR-106) Package-recommended bindings — seed the attach/edit modal and act
// as the inherit fallback when an instance leaves a field unset.
export type AgentRecommendedView = {
  runner?: string;
  branchBase?: string;
  cron?: { expr: string; timezone: string };
  events?: string[];
  eventFilters?: AgentEventMatchFilters;
  // (ADR-151) Prefills a mention binding row; the operator still has to save.
  mention?: boolean;
  executionPolicy?: ExecutionPolicyOverrideView;
};

export type AttachedAgentRow = {
  definitionUnavailable?: boolean;
  review?: BindingReview;
  promptDiverged?: boolean;
  activity?: AgentActivitySummary;
  linkId: string;
  linkRevision?: number;
  taskParticipation?: AgentTaskParticipation;
  maxConcurrentRuns?: number | null;
  routeWhenOverride?: string | null;
  selectedSkillPins?: AgentSelectedSkillPin[] | null;
  toolAuthorityOverride?: AgentToolAuthorityOverride | null;
  nativeSubagentPolicy?: NativeSubagentPolicy;
  nativeSubagentProhibitionAvailable?: boolean | null;
  nativeSubagentProhibitionByRunner?: Record<string, boolean>;
  deliveryPolicyOverride?: DeliveryPolicyOverride | null;
  availableSkills?: readonly AgentSelectedSkillPin[];
  inheritedSkillPins?: readonly AgentSelectedSkillPin[];
  selectedSkillDrift?: readonly AttachedAgentSkillDriftView[];
  requiredMcpRefs?: readonly string[];
  effectiveMcpRefs?: readonly string[];
  optionalMcpRefs?: readonly string[];
  projectDelivery?: AttachedAgentProjectDeliveryContext;
  definitionRouteWhen?: string | null;
  effectiveRouteWhen?: string | null;
  routeWhenSource?: AgentRouteWhenSource;
  packageVersionLabel?: string | null;
  taskAssignment?: {
    eligible: boolean;
    canParticipate: boolean;
    blockers: readonly AttachmentEligibilityBlocker[];
    assignedTaskCount: number;
    activeAssignedTaskCount: number;
  };
  enabled: boolean;
  runnerOverrideId: string | null;
  // (ADR-106) Per-instance overrides; null → inherit the agent `recommended`.
  branchBase: string | null;
  executionPolicyOverride: ExecutionPolicyOverrideView | null;
  // (ADR-111) Per-instance config values keyed by declared param key; null →
  // every declared default. The modal seeds each control from instance ?? default.
  config: Record<string, unknown> | null;
  // (ADR-122) Per-link Project Brain axes: read gates memory_recall, write gates
  // memory_retain (separate axis — a read grant never opens write). Both default
  // false.
  canReadBrain: boolean;
  canWriteBrain: boolean;
  // (ADR-152) Per-link agent-memory axis — a SEPARATE store from Brain.
  memoryEnabled: boolean;
  memoryWritePolicy?: "auto" | "review";
  // (ADR-156) Per-link cross-project reach grant — admits an agent token minted
  // for ANOTHER project into this one, and only while the link is enabled.
  crossProjectReach: boolean;
  schedulesRevision: number;
  schedules: AttachScheduleView[];
  agent: {
    id: string;
    name: string;
    packageName: string;
    kind?: "code_delivery" | "operational";
    completion?: { contract: "operational_v1" } | null;
    workspace: string;
    workspaceRef?: string | null;
    mode: string;
    triggers: string[];
    riskTier: string;
    enabled: boolean;
    quarantinedAt: string | null;
    // (ADR-152/ADR-106) The same-package flow this agent drives, when any. A
    // flow-bound agent's launch diverts to a run_kind='flow' run that never
    // reaches the prompt seam, so it can carry no memory — the Memory toggle
    // renders disabled WITH that reason rather than hidden.
    flowRef: string | null;
    recommended: AgentRecommendedView | null;
    // (ADR-111) The package-declared config params; null → no config section.
    configSchema: AgentConfigParam[] | null;
    // (ADR-129 W-G, T7.2) The agent's declared MCP refs resolved through the
    // project's bindings — read-only "effective MCPs" (D5). Empty when the agent
    // declares none or the link is disabled (no materialization).
    effectiveMcps: Array<{ refId: string; classification: string }>;
  };
};

export type AvailableAgentRow = {
  kind?: "code_delivery" | "operational";
  workspace?: string;
  workspaceRef?: string | null;
  flowRef?: string | null;
  review?: BindingReview;
  id: string;
  name: string;
  packageName: string;
  // RD5: package-recommended bindings — pre-fill the attach modal; nothing
  // applies without Save.
  recommended: AgentRecommendedView | null;
  // (ADR-111) Declared config params — the attach modal renders one control per
  // param seeded from each declared default.
  configSchema: AgentConfigParam[] | null;
  availableSkills?: readonly AgentSelectedSkillPin[];
  optionalMcpRefs?: readonly string[];
  projectDelivery?: AttachedAgentProjectDeliveryContext;
};

type Props = {
  slug: string;
  canManage: boolean;
  attached: AttachedAgentRow[];
  available: AvailableAgentRow[];
  runners: Array<{ id: string; label: string }>;
  eventKinds: string[];
  availableFlows?: Array<{ id: string; label: string }>;
};

function scheduleSummary(
  schedules: AttachScheduleView[],
  tBuilder: (key: string, values?: Record<string, string | number>) => string,
): string {
  if (schedules.length === 0) return "—";

  return schedules
    .map((s) => {
      if (s.triggerType === "mention") {
        return tBuilder("panel.triggerKind.mention");
      }

      if (s.triggerType === "cron") {
        const expr = s.cronExpr ?? "?";
        const tzSuffix = s.timezone ? ` · ${s.timezone}` : "";
        const human = s.cronExpr ? formatCronSummary(s.cronExpr, tBuilder) : "";

        return human
          ? `${human} (${expr}${tzSuffix})`
          : `${tBuilder("panel.triggerKind.cron")} ${expr}${tzSuffix}`;
      }

      const filterCount = countActiveEventFilters(s.eventFilters);
      const eventLabels = (s.eventKinds ?? []).map((kind) => {
        const entry = getEventCatalogEntry(kind);

        return entry
          ? tBuilder(
              `events.catalog.${eventCatalogMessageKey(entry.kind)}.title`,
            )
          : kind;
      });
      const base = `${tBuilder("panel.triggerKind.event")}: ${eventLabels.join(", ")}`;

      return filterCount > 0
        ? `${base} (${tBuilder("panel.filtersBadge", { count: filterCount })})`
        : base;
    })
    .join(" · ");
}

// (ADR-106) Terse view-only summary of the per-instance policy overrides; "—"
// when every field inherits. Editing happens in the modal (view-only table).
function policySummary(
  row: AttachedAgentRow,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  const parts: string[] = [];

  if (row.branchBase) parts.push(row.branchBase);
  if (row.executionPolicyOverride?.autoApply) {
    parts.push(`auto:${row.executionPolicyOverride.autoApply}`);
  }
  if (row.executionPolicyOverride?.onBudgetBreach) {
    parts.push(`budget:${row.executionPolicyOverride.onBudgetBreach}`);
  }
  // (ADR-122) surface the brain grants compactly: r, w, or rw.
  if (row.canReadBrain || row.canWriteBrain) {
    parts.push(
      `brain:${row.canReadBrain ? "r" : ""}${row.canWriteBrain ? "w" : ""}`,
    );
  }
  // (ADR-152) the agent-memory axis, a sibling of brain:rw and NOT implied by it.
  if (row.memoryEnabled) {
    parts.push("mem");
  }
  // (ADR-156) a cross-project grant is security-relevant, so it must be visible
  // in the view-only row rather than only behind the edit popup. `reach!` when
  // granted but inert (attachment disabled) — a grant that looks active and is
  // not would be the dishonest reading.
  if (row.crossProjectReach) {
    parts.push(row.enabled ? "reach" : "reach!");
  }
  if (row.selectedSkillDrift && row.selectedSkillDrift.length > 0) {
    parts.push(t("policyBadgeSkillsDrift"));
  } else if (row.selectedSkillPins !== undefined && row.selectedSkillPins !== null) {
    parts.push(t("policyBadgeSkillsPinned", { count: row.selectedSkillPins.length }));
  }
  if (row.toolAuthorityOverride) {
    parts.push(t("policyBadgeToolsRestricted"));
  }
  if (row.nativeSubagentPolicy && row.nativeSubagentPolicy !== "inherited") {
    const policyLabel =
      row.nativeSubagentPolicy === "allowed"
        ? t("nativeSubagentAllowed")
        : t("nativeSubagentForbidden");

    parts.push(t("policyBadgeSubagents", { policy: policyLabel }));
  }
  if (row.deliveryPolicyOverride && !isReportOnlyAttachment(row.agent)) {
    const strategyLabel = row.deliveryPolicyOverride.strategy
      ? deliveryStrategyLabel(
          row.deliveryPolicyOverride.strategy,
          (key) => t(key),
          t("originOverride"),
        )
      : t("originOverride");

    parts.push(t("policyBadgeDelivery", { strategy: strategyLabel }));
  }

  return parts.length > 0 ? parts.join(" · ") : "—";
}

// (ADR-111) Terse summary of how many declared config params the instance has
// overridden away from their declared default; "—" when none (or no schema).
function configSummary(
  row: AttachedAgentRow,
  formatCount: (count: number) => string,
): string {
  const schema = row.agent.configSchema;

  if (!schema || schema.length === 0) return "—";

  const instance = row.config ?? {};
  const overridden = schema
    .filter(
      (param) =>
        Object.prototype.hasOwnProperty.call(instance, param.key) &&
        instance[param.key] !== param.default,
    )
    .map((param) => param.key);

  if (overridden.length === 0) return "—";

  return overridden.length <= 2
    ? overridden.join(" · ")
    : formatCount(overridden.length);
}

// (ADR-129 W-G, T7.2) Colour an effective-MCP chip by its resolution class:
// resolved (bound/auto) green, withheld/not-ready amber, unresolved red.
function mcpClassTone(classification: string): string {
  if (classification === "bound" || classification === "auto")
    return "border-good bg-good-soft text-good";
  if (classification === "not_ready")
    return "border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft text-attention";

  return "border-danger bg-danger-soft text-danger";
}

// M34 (ADR-089 D11): the per-project attach panel — links CRUD, runner
// override, cron + domain-event trigger bindings.
export function AgentsAttachPanel({
  slug,
  canManage,
  attached,
  available,
  runners,
  eventKinds,
  availableFlows = [],
}: Props): ReactElement {
  const activityLabels = useTranslations("agentActivity");
  const t = useTranslations("agentsAttach");
  const tLaunch = useTranslations("launch");
  const tBuilder = useTranslations("scheduleBuilder");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [pending, setPending] = useState<string | null>(null);
  const [selectedAttachId, setSelectedAttachId] = useState(
    available[0]?.id ?? "",
  );
  const attachId = available.some((row) => row.id === selectedAttachId)
    ? selectedAttachId
    : (available[0]?.id ?? "");
  const [editing, setEditing] = useState<AttachedAgentRow | null>(null);
  const [attaching, setAttaching] = useState<AvailableAgentRow | null>(null);
  const [detaching, setDetaching] = useState<AttachedAgentRow | null>(null);
  const [detachError, setDetachError] = useState<string | null>(null);
  const [retryOffer, setRetryOffer] = useState<{
    agentId: string;
    runnerId: string | null;
    revision: number;
  } | null>(null);

  const refresh = (): void => startTransition(() => router.refresh());

  function saved(change?: {
    agentId: string;
    runnerId: string | null;
    runnerChanged: boolean;
  }): void {
    refresh();
    if (change?.runnerChanged) {
      setRetryOffer((previous) => ({
        ...change,
        revision: (previous?.revision ?? 0) + 1,
      }));
    }
  }

  async function confirmDetach(): Promise<void> {
    if (!detaching) return;
    setPending(detaching.linkId);
    setDetachError(null);
    const hasAssignedTasks =
      (detaching.taskAssignment?.assignedTaskCount ?? 0) > 0;
    try {
      await sendJson(
        `/api/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(detaching.agent.id)}`,
        "DELETE",
        {
          review: detaching.review,
          ...(hasAssignedTasks ? { clearAssignedTasks: true } : {}),
        },
        undefined,
        tApiErrors,
      );
      setDetaching(null);
      refresh();
    } catch (err) {
      setDetachError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="rounded-[16px] border border-line bg-paper p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-[15px] font-semibold text-ink">{t("title")}</h2>
        {canManage && available.length > 0 ? (
          <div className="flex items-center gap-2">
            <SelectField
              aria-label={t("attachPicker")}
              options={available.map((agent) => ({
                value: agent.id,
                label: `${agent.name} (${agent.packageName})`,
              }))}
              value={attachId}
              onChange={setSelectedAttachId}
            />
            <Button
              disabled={pending !== null || attachId === ""}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => {
                const agent = available.find((a) => a.id === attachId);

                if (agent) setAttaching(agent);
              }}
            >
              <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {t("attach")}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[940px] border-collapse text-left">
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-4 py-3">{t("colAgent")}</th>
              <th className="px-4 py-3">{t("colWorkspace")}</th>
              <th className="px-4 py-3">{t("colRunnerOverride")}</th>
              <th className="px-4 py-3">{t("colPolicy")}</th>
              <th className="px-4 py-3">{t("colConfig")}</th>
              <th className="px-4 py-3">{t("colEffectiveMcps")}</th>
              <th className="px-4 py-3">{t("colSchedules")}</th>
              <th className="px-4 py-3">{t("colEnabled")}</th>
              {canManage ? (
                <th className="px-4 py-3 text-right">{t("colActions")}</th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {attached.length === 0 ? (
              <tr>
                <td
                  className="px-4 py-6 text-[12px] text-mute"
                  colSpan={canManage ? 9 : 8}
                >
                  {t("empty")}
                </td>
              </tr>
            ) : null}
            {attached.map((row) => (
              <tr
                key={row.linkId}
                className="border-b border-line align-middle text-[12px] last:border-b-0"
              >
                <td className="px-4 py-3">
                  <Link
                    className="font-mono font-semibold text-ink underline underline-offset-2"
                    href={`/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(row.agent.id)}`}
                  >
                    {row.agent.id}
                  </Link>
                  {row.promptDiverged ? (
                    <Tooltip>
                      <Link
                        aria-label={activityLabels("instanceDiverged")}
                        className="ml-2 inline-flex h-6 w-6 items-center justify-center rounded border border-line text-xs font-semibold text-ink"
                        href={`/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(row.agent.id)}?tab=definition&compare=1`}
                      >
                        !
                      </Link>
                      <Tooltip.Content>
                        {activityLabels("instanceDiverged")}
                      </Tooltip.Content>
                    </Tooltip>
                  ) : null}
                  <span className="mt-1 block text-[11px] text-mute">
                    {row.activity
                      ? activityLabels("summaryCounts", {
                          count: row.activity.retainedRunCount,
                          active: row.activity.activeRunCount,
                        })
                      : activityLabels("unavailable")}
                  </span>
                  {row.activity?.lastLaunched ? (
                    <Link
                      className="mt-1 block text-[11px] text-mute hover:underline"
                      href={`/runs/${encodeURIComponent(row.activity.lastLaunched.runId)}`}
                    >
                      {activityLabels("lastLaunched")}:{" "}
                      {activityLabels(
                        `status.${row.activity.lastLaunched.status}`,
                      )}{" "}
                      · <LocalTime iso={row.activity.lastLaunched.at} />
                    </Link>
                  ) : null}
                  {row.agent.quarantinedAt ? (
                    <span className="ml-2 rounded-full border border-danger bg-danger-soft px-2 py-0.5 text-[10.5px] font-semibold text-danger">
                      {t("quarantined")}
                    </span>
                  ) : null}
                  {row.taskParticipation === "manual" ||
                  row.taskParticipation === "automatic" ? (
                    <span
                      className="mt-1 inline-flex items-center gap-1 rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] font-semibold text-ink-2"
                      data-testid={`agent-task-participation-${row.agent.id}`}
                    >
                      {row.taskParticipation === "automatic"
                        ? t("taskParticipationBadgeAutomatic")
                        : t("taskParticipationBadgeManual")}
                      {row.taskAssignment &&
                      row.taskAssignment.assignedTaskCount > 0
                        ? ` · ${t("taskParticipationAssignedCount", { count: row.taskAssignment.assignedTaskCount })}`
                        : ""}
                    </span>
                  ) : null}
                  {!row.agent.flowRef && row.maxConcurrentRuns != null ? (
                    <span
                      className="ml-1 mt-1 inline-flex items-center rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] font-semibold text-ink-2"
                      data-testid={`agent-max-concurrent-${row.agent.id}`}
                    >
                      {t("maxConcurrentRunsBadge", {
                        count: row.maxConcurrentRuns,
                      })}
                    </span>
                  ) : null}
                </td>
                <td className="px-4 py-3 text-ink-2">
                  {tLaunch("workspace." + row.agent.workspace)} ·{" "}
                  {row.agent.mode === "session" ? t("modeSession") : t("modeSubagent")} ·{" "}
                  {t(
                    row.agent.kind === "operational"
                      ? "kindOperational"
                      : "kindCodeDelivery",
                  )}
                </td>
                <td className="px-4 py-3 font-mono text-ink-2">
                  {row.runnerOverrideId ?? "—"}
                </td>
                <td className="px-4 py-3 font-mono text-[11px] text-ink-2">
                  {policySummary(row, (k, v) => t(k, v))}
                </td>
                <td className="px-4 py-3 font-mono text-[11px] text-ink-2">
                  {configSummary(row, (count) =>
                    t("configOverridesCount", { count }),
                  )}
                </td>
                <td
                  className="px-4 py-3"
                  data-testid={`agent-mcps-${row.agent.id}`}
                >
                  {row.agent.effectiveMcps.length === 0 ? (
                    <span className="text-mute">—</span>
                  ) : (
                    <span className="flex flex-wrap gap-1">
                      {row.agent.effectiveMcps.map((mcp) => (
                        <span
                          key={mcp.refId}
                          className={`rounded-full border px-1.5 py-0.5 font-mono text-[10px] ${mcpClassTone(
                            mcp.classification,
                          )}`}
                          title={mcp.classification}
                        >
                          {mcp.refId}
                        </span>
                      ))}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 font-mono text-[11px] text-ink-2">
                  {scheduleSummary(row.schedules, (k, v) => tBuilder(k, v))}
                </td>
                <td className="px-4 py-3 text-ink-2">
                  <span aria-hidden="true">{row.enabled ? "✓" : "—"}</span>
                  <span className="sr-only">
                    {row.enabled ? t("statusEnabled") : t("statusDisabled")}
                  </span>
                </td>
                {canManage ? (
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center gap-2">
                      <Button
                        size="sm"
                        type="button"
                        variant="secondary"
                        onClick={() => setEditing(row)}
                      >
                        {t("edit")}
                      </Button>
                      {/* Icon-only, per the UI affordance convention — the row's
                          action cluster is scanned by glyph. The accessible name
                          comes from aria-label. */}
                      <Link
                        aria-label={t("memoryAction")}
                        className="flex h-8 items-center rounded-[8px] border border-line px-3 text-ink"
                        href={
                          "/projects/" +
                          encodeURIComponent(slug) +
                          "/agents/" +
                          encodeURIComponent(row.agent.id) +
                          "?tab=memory"
                        }
                        title={t("memoryAction")}
                      >
                        <DocumentTextIcon aria-hidden className="h-4 w-4" />
                      </Link>
                      <Button
                        disabled={pending !== null}
                        size="sm"
                        type="button"
                        variant="danger-soft"
                        onClick={() => {
                          setDetachError(null);
                          setDetaching(row);
                        }}
                      >
                        {t("detach")}
                      </Button>
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {retryOffer ? (
        <div className="mt-4" data-testid="agent-retry-runner-offer">
          <AgentRetryBatchControl
            key={`${retryOffer.agentId}-${retryOffer.revision}`}
            offerAfterRunnerChange
            agentId={retryOffer.agentId}
            initialRunnerId={retryOffer.runnerId}
            slug={slug}
          />
        </div>
      ) : null}
      {editing ? (
        <AttachEditModal
          availableFlows={availableFlows}
          eventKinds={eventKinds}
          row={editing}
          runners={runners}
          slug={slug}
          onClose={() => setEditing(null)}
          onSaved={saved}
        />
      ) : null}
      {attaching ? (
        <AttachEditModal
          attachAgentId={attaching.id}
          availableFlows={availableFlows}
          eventKinds={eventKinds}
          row={rowFromAvailable(attaching)}
          runners={runners}
          slug={slug}
          onClose={() => setAttaching(null)}
          onSaved={saved}
        />
      ) : null}
      {detaching ? (
        <ConfirmDeleteDialog
          body={
            detaching.taskAssignment && detaching.taskAssignment.activeAssignedTaskCount > 0
              ? t("detachBlockedActive", {
                  name: detaching.agent.name,
                  count: detaching.taskAssignment.activeAssignedTaskCount,
                })
              : detaching.taskAssignment && detaching.taskAssignment.assignedTaskCount > 0
              ? t("detachBodyAssigned", {
                  name: detaching.agent.name,
                  count: detaching.taskAssignment.assignedTaskCount,
                })
              : t("detachBody", { name: detaching.agent.name })
          }
          busy={pending !== null}
          cancelLabel={t("cancel")}
          confirmDisabled={Boolean(detaching.taskAssignment?.activeAssignedTaskCount)}
          confirmLabel={t("detach")}
          error={detachError}
          testId="agent-detach-confirm"
          title={t("detachTitle")}
          onClose={() => {
            setDetachError(null);
            setDetaching(null);
          }}
          onConfirm={() => void confirmDetach()}
        />
      ) : null}
    </section>
  );
}

// RD5: an attach starts from the package-recommended bindings — runner
// override + one cron row + one event row pre-fill the modal; the user's
// Save applies them (POST attach, then the bindings PATCH).
function rowFromAvailable(agent: AvailableAgentRow): AttachedAgentRow {
  const rec = agent.recommended;

  return {
    linkId: "",
    review: agent.review,
    enabled: true,
    maxConcurrentRuns: null,
    availableSkills: agent.availableSkills,
    optionalMcpRefs: agent.optionalMcpRefs,
    projectDelivery: agent.projectDelivery,
    runnerOverrideId: rec?.runner ?? null,
    branchBase: rec?.branchBase ?? null,
    executionPolicyOverride: rec?.executionPolicy ?? null,
    config: null,
    canReadBrain: false,
    canWriteBrain: false,
    // (ADR-152) NOT prefilled from the definition: the `agents` catalog row
    // carries no `memory` column, so the client cannot see the recommendation
    // without lying about it. `attachAgent` applies the effective definition's
    // value server-side (D21'), and the row then renders the real one — which
    // is why the Memory toggle is edit-only.
    memoryEnabled: false,
    // (ADR-156) Deny-by-default on attach: reach is never prefilled from a
    // definition — the admin's explicit grant in the modal is the consent event.
    crossProjectReach: false,
    schedulesRevision: 1,
    schedules: [
      ...(rec?.cron
        ? [
            {
              triggerType: "cron" as const,
              cronExpr: rec.cron.expr,
              timezone: rec.cron.timezone,
              enabled: true,
            },
          ]
        : []),
      ...(rec?.events && rec.events.length > 0
        ? [
            {
              triggerType: "event" as const,
              eventKinds: rec.events,
              ...(rec.eventFilters ? { eventFilters: rec.eventFilters } : {}),
              enabled: true,
            },
          ]
        : []),
      ...(rec?.mention
        ? [{ triggerType: "mention" as const, enabled: true }]
        : []),
    ],
    agent: {
      id: agent.id,
      name: agent.name,
      packageName: agent.packageName,
      kind: agent.kind,
      workspace: agent.workspace ?? "",
      workspaceRef: agent.workspaceRef,
      mode: "",
      triggers: [],
      riskTier: "",
      enabled: true,
      quarantinedAt: null,
      flowRef: agent.flowRef ?? null,
      recommended: rec,
      configSchema: agent.configSchema,
      effectiveMcps: [],
    },
  };
}
