import type {
  AttachScheduleView,
  AutoApplyMode,
  ExecutionPolicyOverrideView,
  OnBudgetBreachMode,
} from "@/components/board/panels/agents-attach-panel";
import type { BindingReview } from "@/lib/agents/binding-review";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { AgentConfigParam } from "@/lib/agents/definition";
import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";

import { normalizeAgentEventFilters } from "@/lib/agents/event-match";
import {
  normalizeScheduledRequest,
  SCHEDULED_REQUEST_MAX_CODE_POINTS,
} from "@/lib/agents/scheduled-request";
import { readApiError } from "@/lib/api-error";
import { MaisterError } from "@/lib/errors-core";
import { previewCronSchedule } from "@/lib/run-schedules/cron-builder";

export type EditableSchedule = {
  uid: string;
  id?: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr: string;
  timezone: string;
  eventKinds: string[];
  eventFilters?: AgentEventMatchFilters;
  requestAtLaunch: string;
  reviewForAssignments: boolean;
  shareEventContext: boolean;
  enabled: boolean;
};

export type ScheduleRequestError = "length" | "invalid" | null;

// (ADR-111) Seed each control from the effective value: the instance config
// value when the operator set one, else the declared default. A param with
// neither is left blank (string/number) or false (boolean).
export function seedConfigValues(
  schema: AgentConfigParam[] | null,
  instance: Record<string, unknown> | null,
): Record<string, unknown> {
  const seeded: Record<string, unknown> = {};

  for (const param of schema ?? []) {
    if (instance && Object.prototype.hasOwnProperty.call(instance, param.key)) {
      seeded[param.key] = instance[param.key];
    } else if (param.default !== undefined) {
      seeded[param.key] = param.default;
    } else {
      seeded[param.key] = param.type === "boolean" ? false : "";
    }
  }

  return seeded;
}

export async function sendJson(
  url: string,
  method: string,
  body?: unknown,
  onCreated?: (review: BindingReview) => void,
  tApiErrors?: Parameters<typeof readApiError>[1],
): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (!res.ok) {
    if (tApiErrors) {
      throw new Error(await readApiError(res, tApiErrors));
    }

    const payload = (await res.json().catch(() => null)) as {
      message?: string;
    } | null;

    throw new Error(payload?.message ?? `HTTP ${res.status}`);
  }
  if (onCreated) onCreated((await res.json()).review);
}

let nextScheduleDraftUid = 0;

export function allocateScheduleDraftUid(): string {
  nextScheduleDraftUid += 1;

  return `sched-draft-${nextScheduleDraftUid}`;
}

export function toEditable(s: AttachScheduleView): EditableSchedule {
  return {
    uid: s.id ?? allocateScheduleDraftUid(),
    id: s.id,
    triggerType: s.triggerType,
    cronExpr: s.cronExpr ?? "",
    timezone: s.timezone ?? "UTC",
    eventKinds: s.eventKinds ?? [],
    ...(s.eventFilters ? { eventFilters: s.eventFilters } : {}),
    requestAtLaunch: s.requestAtLaunch ?? "",
    reviewForAssignments: s.assignmentReview != null,
    shareEventContext:
      s.assignmentReview?.schemaVersion === 2 &&
      s.assignmentReview.sourceSharing === "producing_run",
    enabled: s.enabled,
  };
}

export function parseMaxConcurrentRuns(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();

  if (trimmed === "") return null;

  return /^[1-9][0-9]*$/.test(trimmed) && Number(trimmed) <= 2_147_483_647
    ? Number(trimmed)
    : "invalid";
}

// (ADR-151) A mention row is a bare grant — it has nothing to fill in, so it
// is always valid; only cron and event rows carry required input.
export function evaluateScheduleRequests(
  schedules: readonly EditableSchedule[],
): { lengths: number[]; errors: ScheduleRequestError[] } {
  const lengths = schedules.map(
    (schedule) =>
      [...schedule.requestAtLaunch.replace(/\r\n?/g, "\n").trim()].length,
  );
  const errors = schedules.map((schedule, index): ScheduleRequestError => {
    if (schedule.triggerType !== "cron") return null;
    if (lengths[index] > SCHEDULED_REQUEST_MAX_CODE_POINTS) return "length";
    try {
      normalizeScheduledRequest(schedule.requestAtLaunch);

      return null;
    } catch (error) {
      if (error instanceof MaisterError) return "invalid";
      throw error;
    }
  });

  return { lengths, errors };
}

export function areSchedulesValid(
  schedules: readonly EditableSchedule[],
  invalidCronUids: Readonly<Record<string, boolean>>,
  requestErrors: readonly ScheduleRequestError[],
): boolean {
  return (
    requestErrors.every((error) => error === null) &&
    schedules.every((s) => {
      if (s.triggerType === "mention") return true;

      if (s.triggerType === "cron") {
        if (invalidCronUids[s.uid]) return false;
        if (s.cronExpr.trim() === "" || s.timezone.trim() === "") return false;

        return previewCronSchedule(s.cronExpr, s.timezone, { count: 1 }).ok;
      }

      return s.eventKinds.length > 0;
    })
  );
}

export function buildAttachEditPatchPayload(args: {
  review: BindingReview | undefined;
  enabled: boolean;
  attachAgentId?: string;
  taskParticipation: AgentTaskParticipation;
  linkRevision?: number;
  flowBacked: boolean;
  parsedMaxConcurrentRuns: number | null;
  routeWhenTouched: boolean;
  routeWhenOverrideInput: string;
  selectedSkillPinsTouched: boolean;
  selectedSkillPins: AgentSelectedSkillPin[] | null;
  toolAuthorityTouched: boolean;
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  nativeSubagentTouched: boolean;
  nativeSubagentPolicy: NativeSubagentPolicy;
  deliveryPolicyTouched: boolean;
  deliveryPolicyOverride: DeliveryPolicyOverride | null;
  runnerOverrideId: string;
  branchBase: string;
  autoApply: "" | AutoApplyMode;
  onBudgetBreach: "" | OnBudgetBreachMode;
  canReadBrain: boolean;
  canWriteBrain: boolean;
  sharesSession: boolean;
  memoryEnabled: boolean;
  memoryWritePolicy: "auto" | "review";
  crossProjectReach: boolean;
  hasConfigSchema: boolean;
  configValues: Record<string, unknown>;
  schedulesRevision: number;
  schedules: readonly EditableSchedule[];
}): Record<string, unknown> {
  const policyOverride: ExecutionPolicyOverrideView | null =
    args.autoApply === "" && args.onBudgetBreach === ""
      ? null
      : {
          ...(args.autoApply !== "" ? { autoApply: args.autoApply } : {}),
          ...(args.onBudgetBreach !== ""
            ? { onBudgetBreach: args.onBudgetBreach }
            : {}),
        };

  return {
    review: args.review,
    enabled: args.enabled,
    ...(args.attachAgentId
      ? {}
      : {
          taskParticipation: args.taskParticipation,
          ...(args.linkRevision !== undefined
            ? { expectedLinkRevision: args.linkRevision }
            : {}),
        }),
    ...(!args.flowBacked
      ? { maxConcurrentRuns: args.parsedMaxConcurrentRuns }
      : {}),
    ...(args.routeWhenTouched
      ? {
          routeWhenOverride:
            args.routeWhenOverrideInput.length === 0
              ? null
              : args.routeWhenOverrideInput,
        }
      : {}),
    ...(args.selectedSkillPinsTouched
      ? { selectedSkillPins: args.selectedSkillPins }
      : {}),
    ...(args.toolAuthorityTouched
      ? { toolAuthorityOverride: args.toolAuthorityOverride }
      : {}),
    ...(args.nativeSubagentTouched
      ? { nativeSubagentPolicy: args.nativeSubagentPolicy }
      : {}),
    ...(args.deliveryPolicyTouched
      ? { deliveryPolicyOverride: args.deliveryPolicyOverride }
      : {}),
    runnerOverrideId:
      args.runnerOverrideId === "" ? null : args.runnerOverrideId,
    branchBase: args.branchBase.trim() === "" ? null : args.branchBase.trim(),
    executionPolicyOverride: policyOverride,
    // (ADR-122) Fold the Brain grants into the SAME aggregating PATCH.
    canReadBrain: args.canReadBrain,
    canWriteBrain: args.canWriteBrain,
    // (ADR-152) Memory is edit-only: omit on initial attach so the
    // server-side `attachAgent` package `memory: true` default survives
    // and subagent mode is respected.
    ...(args.attachAgentId || args.sharesSession
      ? {}
      : {
          memoryEnabled: args.memoryEnabled,
          memoryWritePolicy: args.memoryWritePolicy,
        }),
    // (ADR-156) Always sent, never conditionally omitted: an explicit value
    // both grants and revokes, so the saved state is exactly what the
    // operator sees. While the attachment is disabled the control is inert,
    // so this re-sends the stored value — it neither re-grants nor silently
    // revokes a grant the operator never touched.
    crossProjectReach: args.crossProjectReach,
    // (ADR-111) Fold the per-instance config into the SAME aggregating
    // PATCH; omit the field entirely when nothing is declared.
    ...(args.hasConfigSchema ? { configValues: args.configValues } : {}),
    schedulesRevision: args.schedulesRevision,
    schedules: args.schedules.map((s) => {
      if (s.triggerType === "mention") {
        return {
          ...(s.id ? { id: s.id } : {}),
          triggerType: "mention",
          requestAtLaunch: null,
          enabled: s.enabled,
        };
      }

      const normalizedFilters =
        s.triggerType === "event"
          ? normalizeAgentEventFilters(s.eventFilters)
          : undefined;

      return s.triggerType === "cron"
        ? {
            ...(s.id ? { id: s.id } : {}),
            triggerType: "cron",
            cronExpr: s.cronExpr.trim(),
            timezone: s.timezone.trim(),
            requestAtLaunch: normalizeScheduledRequest(s.requestAtLaunch),
            ...(s.reviewForAssignments ? { reviewForAssignments: true } : {}),
            enabled: s.enabled,
          }
        : {
            ...(s.id ? { id: s.id } : {}),
            triggerType: "event",
            eventKinds: s.eventKinds,
            ...(normalizedFilters ? { eventFilters: normalizedFilters } : {}),
            requestAtLaunch: null,
            ...(s.reviewForAssignments
              ? {
                  reviewForAssignments: true,
                  ...(s.shareEventContext ? { shareEventContext: true } : {}),
                }
              : {}),
            enabled: s.enabled,
          };
    }),
  };
}
