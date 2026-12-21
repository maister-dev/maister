import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";
import type { AgentScheduleInput } from "./project-links";
import type { BindingTarget, BindingReview } from "./binding-review";

import { and, eq, sql, inArray, isNull, ne } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { activityPageBounds, utcTimestamp } from "./activity-queries";
import { encodeAgentActivityCursor } from "./activity-cursor";
import {
  bindingChanged,
  lockBindingImpact,
  readBindingImpact,
} from "./binding-review";
import { resolveEffectiveAgentDefinition } from "./effective";
import { updateAgentLink, normalizeSchedule } from "./project-links";
import { agentEventMatchFiltersSchema } from "./event-match";
import { claimManualCronAttempt } from "./trigger-attempts";
import { dispatchManualCronClaim } from "./triggers";

import { requireProjectActionForUser } from "@/lib/authz";
import { filterDisclosableRunIds } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import {
  agents,
  agentSchedules,
  agentProjectLinks,
  agentTriggerAttempts,
} from "@/lib/db/schema";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import {
  readScheduleBody,
  scheduleError,
  schedulePage,
  unavailable,
  writeSchedule,
} from "@/lib/scheduled-launches/external-http";
import { handleExt } from "@/lib/tokens/ext-handler";
import { calendarPreview } from "@/lib/run-schedules/cron";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";

const log = pino({
  name: "agent-schedules",
  level: process.env.LOG_LEVEL ?? "info",
});
const id = z.string().min(1).max(256);
const base = { ruleId: id.optional(), enabled: z.boolean() };
const rule = z.discriminatedUnion("kind", [
  z.strictObject({
    ...base,
    kind: z.literal("cron"),
    cron: z.string().min(1).max(512),
    timezone: z.string().min(1).max(512),
    requestAtLaunch: z.string().nullable().optional(),
    reviewForAssignments: z.boolean().optional(),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("event"),
    reviewForAssignments: z.boolean().optional(),
    event: id,
    filters: z
      .array(
        z.strictObject({
          field: id,
          operator: z.literal("in"),
          values: z.array(id).min(1).max(32),
        }),
      )
      .max(5),
    context: z.array(z.literal("producing_run")).max(1),
  }),
  z.strictObject({ ...base, kind: z.literal("mention") }),
]);
const pins = z.strictObject({
  linkId: id,
  linkRevision: z.number().int().positive(),
  expectedSchedulesRevision: z.number().int().nonnegative(),
  installRevision: id,
});
const guard = pins.extend({ impactDigest: z.string().regex(/^[0-9a-f]{64}$/) });

export const agentRuleDraft = pins.extend({
  agentId: id,
  scheduleId: id.optional(),
  rules: z.array(rule).max(1),
});
const preview = agentRuleDraft;
const change = z.strictObject({ guard, rules: z.array(rule).length(1) });
const update = z.strictObject({
  expectedRevision: z.number().int().positive(),
  schedule: change,
});

type Row = typeof agentSchedules.$inferSelect;
type Rule = z.infer<typeof rule>;
type Pins = z.infer<typeof pins>;
type Address = { slug: string; agentId: string; scheduleId?: string };
const kinds = {
  create: "externalAgentScheduleCreate",
  update: "externalAgentScheduleUpdate",
  delete: "externalAgentScheduleDelete",
  "run-now": "externalAgentScheduleRunNow",
} as const;

type Action = keyof typeof kinds | "preview" | "get" | "list" | "attempts";

function invalid(): never {
  throw new MaisterError("CONFIG", "Invalid agent schedule");
}

function toNative(input: Rule): AgentScheduleInput {
  const details = { id: input.ruleId, enabled: input.enabled };

  if (input.kind === "mention") return { ...details, triggerType: "mention" };
  if (input.kind === "cron")
    return {
      ...details,
      triggerType: "cron",
      cronExpr: input.cron,
      timezone: input.timezone,
      requestAtLaunch: input.requestAtLaunch,
      reviewForAssignments: input.reviewForAssignments,
    };
  if (new Set(input.filters.map((f) => f.field)).size !== input.filters.length)
    invalid();
  const filters = agentEventMatchFiltersSchema.safeParse(
    Object.fromEntries(input.filters.map((f) => [f.field, f.values])),
  );

  if (!filters.success) invalid();

  return {
    ...details,
    triggerType: "event",
    eventKinds: [input.event],
    eventFilters: input.filters.length ? filters.data : null,
    reviewForAssignments: input.reviewForAssignments,
    shareEventContext: input.context.length > 0,
  };
}
function retained(row: Row): AgentScheduleInput {
  const fields = {
    id: row.id,
    enabled: row.enabled,
    triggerType: row.triggerType,
  };

  if (row.triggerType === "event")
    return {
      ...fields,
      eventKinds: row.eventMatch?.kinds,
      eventFilters: row.eventMatch?.filters,
    };
  if (row.triggerType === "cron")
    return {
      ...fields,
      cronExpr: row.cronExpr ?? undefined,
      timezone: row.timezone ?? undefined,
    };

  return fields;
}

function visibleRule(row: Row, reader: boolean) {
  const common = {
    ruleId: row.id,
    enabled: row.enabled,
    ...(row.projectSourceReview && reader && { reviewForAssignments: true }),
  };

  if (row.triggerType === "mention") return { ...common, kind: "mention" };
  if (row.triggerType === "cron")
    return {
      ...common,
      kind: "cron",
      cron: row.cronExpr,
      timezone: row.timezone,
      ...(reader && { requestAtLaunch: row.requestAtLaunch }),
    };
  const match = row.eventMatch;

  if (!match || match.kinds.length !== 1 || !reader) return undefined;

  return {
    ...common,
    kind: "event",
    event: match.kinds[0],
    context:
      row.projectSourceReview?.schemaVersion === 2 &&
      row.projectSourceReview.sourceSharing === "producing_run"
        ? ["producing_run"]
        : [],
    filters: Object.entries(match.filters ?? {}).map(([field, values]) => ({
      field,
      operator: "in",
      values,
    })),
  };
}

async function bindings(db: Db, target: BindingTarget) {
  return db
    .select()
    .from(agentSchedules)
    .where(
      and(
        eq(agentSchedules.agentId, target.agentId),
        eq(agentSchedules.projectId, target.projectId),
      ),
    )
    .orderBy(agentSchedules.id);
}
function currentPins(input: BindingReview): Pins {
  if (
    !input.installRevision ||
    !input.linkId ||
    !input.expectedRevision ||
    !input.schedulesRevision
  )
    bindingChanged();

  return {
    linkId: input.linkId,
    linkRevision: input.expectedRevision,
    expectedSchedulesRevision: input.schedulesRevision,
    installRevision: input.installRevision,
  };
}
function digest(
  review: BindingReview,
  tokenId: string,
  scheduleId: string | undefined,
  rules: Rule[] | null,
) {
  return contentDigest({ review, tokenId, scheduleId, rules });
}

type Definition = Awaited<
  ReturnType<typeof resolveEffectiveAgentDefinition>
>["parsed"];
function supportsRule(parsed: Definition, kind: Rule["kind"]) {
  return (
    parsed.mode === "session" &&
    parsed.riskTier !== "destructive" &&
    parsed.triggers.includes(kind === "cron" ? "cron" : "domain_event")
  );
}

async function available(db: Db, target: BindingTarget) {
  const [active] = await db
    .select({ id: agents.id })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agents.id, agentProjectLinks.agentId))
    .where(
      and(
        eq(agentProjectLinks.projectId, target.projectId),
        eq(agents.id, target.agentId),
        eq(agentProjectLinks.enabled, true),
        eq(agents.enabled, true),
        isNull(agents.quarantinedAt),
      ),
    );

  return Boolean(active);
}

async function matchingSources(db: Db, target: BindingTarget, input: Rule) {
  const matching =
    input.kind === "cron"
      ? and(
          eq(agentSchedules.cronExpr, input.cron),
          eq(agentSchedules.timezone, input.timezone),
        )
      : input.kind === "event"
        ? sql`${agentSchedules.eventMatch}->'kinds' ? ${input.event}`
        : undefined;
  const [result] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(agentSchedules)
    .where(
      and(
        eq(agentSchedules.projectId, target.projectId),
        ne(agentSchedules.agentId, target.agentId),
        eq(agentSchedules.triggerType, input.kind),
        eq(agentSchedules.enabled, true),
        matching,
      ),
    );

  return result.count;
}

async function assess(
  db: Db,
  target: BindingTarget,
  tokenId: string,
  proposal: z.infer<typeof preview>,
  from = new Date(),
) {
  const { rules, scheduleId, agentId, ...basis } = proposal;
  const { guard: review, impacts } = await lockBindingImpact(db, target);

  if (
    agentId !== target.agentId ||
    contentDigest(basis) !== contentDigest(currentPins(review))
  )
    bindingChanged();
  const rows = await bindings(db, target);
  const prior = rows.find((r) => r.id === scheduleId);

  if (scheduleId && !prior) unavailable();
  const input = rules[0];

  if ((!input && !scheduleId) || (input && input.ruleId !== scheduleId))
    invalid();
  const others = rows.filter((r) => r.id !== scheduleId);
  const native = others.map(retained);
  let calendar: ReturnType<typeof calendarPreview> | undefined;
  let matched = 0;

  if (input) {
    const selected = toNative(input);
    const normalized = normalizeSchedule(selected, from);

    if (prior && prior.triggerType !== selected.triggerType) invalid();
    if (prior?.eventMatch && prior.eventMatch.kinds.length !== 1)
      throw new MaisterError(
        "PRECONDITION",
        "Edit multi-event sources in Web",
        { details: { reason: "open_web" } },
      );
    if (prior?.projectSourceReview && !selected.reviewForAssignments)
      throw new MaisterError("PRECONDITION", "Review this source in Web");
    const { parsed } = await resolveEffectiveAgentDefinition(target, db);

    if (input.enabled) {
      matched = await matchingSources(db, target, input);
      impacts.push("matchingSources=" + matched);
      if (
        !(await available(db, target)) ||
        !supportsRule(parsed, input.kind) ||
        (parsed.specialist &&
          input.kind !== "mention" &&
          !selected.reviewForAssignments)
      )
        invalid();
      if (
        others.some(
          (r) =>
            r.enabled &&
            ((input.kind === "mention" && r.triggerType === "mention") ||
              (input.kind === "event" &&
                r.eventMatch?.kinds.includes(input.event))),
        )
      )
        invalid();
    }
    if (
      (selected.reviewForAssignments && !parsed.specialist) ||
      (selected.shareEventContext && !selected.reviewForAssignments)
    )
      invalid();
    if (normalized.requestAtLaunch && parsed.mode !== "session") invalid();
    if (input.kind === "cron")
      calendar = calendarPreview(input.cron, input.timezone, from);
    native.push(selected);
  }

  log.info(
    {
      linkId: basis.linkId,
      revision: basis.expectedSchedulesRevision,
      trigger: input?.kind ?? prior?.triggerType,
      matched,
      cause: !input ? "delete" : prior ? "update" : "create",
    },
    "agent schedule impact checked",
  );

  return {
    review,
    rows,
    native,
    retainScheduleIds: new Set(others.map((row) => row.id)),
    result: {
      digest: digest(review, tokenId, scheduleId, rules),
      impacts,
      blockers: [],
      ...calendar,
    },
  };
}

export async function previewAgentRule(
  tx: Db,
  context: ExtCtx,
  input: z.infer<typeof preview>,
  from: Date,
) {
  const { actor, projectId, scopeLabel } = context;
  const kind = actor.publicCredential;

  if (!kind || kind === "S" || !actor.ownerUserId) unavailable();
  await lockPublicProjectAuthority(
    tx,
    { kind, tokenId: actor.tokenId, ownerUserId: actor.ownerUserId },
    projectId,
    [scopeLabel],
    ["editSettings", "readRepoFiles", "launchRun"],
  );

  return (
    await assess(
      tx,
      { projectId, agentId: input.agentId },
      actor.tokenId,
      input,
      from,
    )
  ).result;
}

export function agentAttemptOutcome(value: string | null) {
  if (value === "refused") return "refused";
  if (value === "failed") return "launch_failed";
  if (value === "launched") return "completed";
  if (value === "suppressed" || value === "deduplicated") return "skipped";

  return value === "unknown" ? "unknown" : "queued";
}

type Attempt = {
  id: string;
  stamp: string;
  outcome: string | null;
  reason_code: string | null;
  run_id: string | null;
};

async function attemptView(
  db: Db,
  ctx: ExtCtx,
  row: Attempt,
  readable?: ReadonlySet<string>,
) {
  const candidateRunId = tokenHasScope(ctx.actor.scopes, "runs:read")
    ? row.run_id
    : null;
  let runId = candidateRunId;

  if (runId) {
    const allowed =
      readable ??
      (await filterDisclosableRunIds(
        db,
        { kind: "token", tokenId: ctx.actor.tokenId },
        [runId],
      ));

    if (!allowed.has(runId)) runId = null;
  }

  return {
    attemptId: row.id,
    createdAt: row.stamp,
    outcome: agentAttemptOutcome(row.outcome),
    allowedActions: [],
    ...(runId && { runId }),
    ...(row.reason_code &&
      /^[a-zA-Z_0-9]{1,128}$/.test(row.reason_code) && {
        reason: row.reason_code,
      }),
  };
}

async function history(
  db: Db,
  ctx: ExtCtx,
  target: BindingTarget,
  scheduleId: string,
  request: Request,
) {
  const { limit, cursor } = schedulePage(request);
  const {
    rows: [existsRow],
  } = await db.execute<{ found: boolean }>(sql`
    SELECT (
      EXISTS (
        SELECT 1 FROM agent_schedules s
        WHERE s.id = ${scheduleId} AND s.project_id = ${target.projectId} AND s.agent_id = ${target.agentId}
      )
      OR EXISTS (
        SELECT 1 FROM agent_trigger_attempts a
        WHERE a.schedule_id = ${scheduleId} AND a.project_id = ${target.projectId} AND a.source_agent_id = ${target.agentId}
      )
    ) AS found
  `);

  if (!existsRow?.found) unavailable();
  const scope = JSON.stringify([
    "agent-rule",
    ctx.actor.tokenId,
    target,
    scheduleId,
  ]);
  const { upper, at, id } = await activityPageBounds(db, scope, cursor);
  const { rows } = await db.execute<Attempt>(sql`
    SELECT a.id,${utcTimestamp(sql`a.claimed_at`)} AS stamp,a.outcome,a.reason_code,a.run_id
    FROM agent_trigger_attempts a WHERE a.project_id=${target.projectId} AND a.source_agent_id=${target.agentId} AND a.schedule_id=${scheduleId}
    AND a.claimed_at<=${upper}::timestamptz ${at ? sql`AND (a.claimed_at,a.id)<(${at}::timestamptz,${id})` : sql``}
    ORDER BY a.claimed_at DESC,a.id DESC LIMIT ${limit + 1}`);
  const pageRows = rows.slice(0, limit);
  const candidateRunIds = tokenHasScope(ctx.actor.scopes, "runs:read")
    ? pageRows
        .map((row) => row.run_id)
        .filter((value): value is string => Boolean(value))
    : [];
  const readable =
    candidateRunIds.length > 0
      ? await filterDisclosableRunIds(
          db,
          { kind: "token", tokenId: ctx.actor.tokenId },
          candidateRunIds,
        )
      : new Set<string>();
  const items = [];

  for (const row of pageRows)
    items.push(await attemptView(db, ctx, row, readable));
  const last = rows[limit - 1];

  return {
    items,
    ...(rows.length > limit && {
      nextCursor: encodeAgentActivityCursor(scope, {
        upper,
        at: last.stamp,
        id: last.id,
      }),
    }),
  };
}

async function can(ctx: ExtCtx, action: "readRepoFiles" | "editSettings") {
  if (!ctx.actor.ownerUserId) return false;
  try {
    await requireProjectActionForUser(
      ctx.actor.ownerUserId,
      ctx.projectId,
      action,
    );

    return true;
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") return false;
    throw error;
  }
}

export async function readAgentRules(
  db: Db,
  ctx: ExtCtx,
  agentId: string,
  scheduleId: string | undefined,
  page: { limit: number; cursor?: string },
) {
  const target = { agentId, projectId: ctx.projectId };
  const { guard: review } = await readBindingImpact(db, target);

  if (!review.linkId || !review.installRevision) unavailable();
  const basis = currentPins(review);
  const [reader, editor, rows] = await Promise.all([
    can(ctx, "readRepoFiles"),
    can(ctx, "editSettings"),
    bindings(db, target),
  ]);
  const tokenId = ctx.actor.tokenId;
  const selection = contentDigest({ target, basis, tokenId });
  const namespace = "maister.agent-rule";
  const start = page.cursor
    ? z
        .strictObject({ selection: z.literal(selection), id })
        .safeParse(parseCursorPayload(namespace, page.cursor))
    : null;

  if (start && !start.success) invalid();
  const index = start ? rows.findIndex((r) => r.id === start.data.id) + 1 : 0;

  if (start && !index) invalid();
  const selected = scheduleId
    ? rows.filter((row) => row.id === scheduleId)
    : rows.slice(index, index + page.limit);

  if (scheduleId && !selected.length) unavailable();
  const definition =
    editor &&
    reader &&
    ctx.actor.scopes.includes("schedules:trigger") &&
    selected.some((r) => r.triggerType === "cron" && r.enabled) &&
    (await available(db, target))
      ? (await resolveEffectiveAgentDefinition(target, db)).parsed
      : null;
  const a = agentTriggerAttempts;
  const latest = selected.length
    ? await db
        .select({
          scheduleId: a.scheduleId,
          id: a.id,
          stamp: utcTimestamp(sql`${a.claimedAt}`),
          outcome: a.outcome,
          reason_code: a.reasonCode,
          run_id: a.runId,
        })
        .from(a)
        .innerJoin(
          agentSchedules,
          and(
            eq(a.scheduleId, agentSchedules.id),
            eq(a.fence, agentSchedules.lastAttemptFence),
          ),
        )
        .where(
          and(
            eq(a.projectId, target.projectId),
            eq(a.sourceAgentId, target.agentId),
            inArray(
              a.scheduleId,
              selected.map((r) => r.id),
            ),
          ),
        )
    : [];
  const attempts = new Map(latest.map((r) => [r.scheduleId, r]));
  const latestCandidateRunIds = tokenHasScope(ctx.actor.scopes, "runs:read")
    ? latest
        .map((r) => r.run_id)
        .filter((value): value is string => Boolean(value))
    : [];
  const latestReadableRuns =
    latestCandidateRunIds.length > 0
      ? await filterDisclosableRunIds(
          db,
          { kind: "token", tokenId: ctx.actor.tokenId },
          latestCandidateRunIds,
        )
      : new Set<string>();
  const items = await Promise.all(
    selected.map(async (row) => {
      const attempt = attempts.get(row.id);
      const manage =
        editor && reader && ctx.actor.scopes.includes("schedules:manage");
      const fire =
        definition &&
        supportsRule(definition, "cron") &&
        (!definition.specialist || row.projectSourceReview) &&
        row.enabled &&
        row.triggerType === "cron";

      return {
        scheduleId: row.id,
        agentId,
        kind: "agent_" + row.triggerType,
        revision: basis.expectedSchedulesRevision,
        enabled: row.enabled,
        ...(row.timezone && { timezone: row.timezone }),
        ...(row.nextFireAt &&
          row.enabled && { nextFireAt: row.nextFireAt.toISOString() }),
        rule: visibleRule(row, reader),
        binding: basis,
        ...(fire && {
          runNowGuard: {
            ...basis,
            impactDigest: digest(review, tokenId, row.id, null),
          },
        }),
        ...(attempt && {
          lastAttempt: await attemptView(db, ctx, attempt, latestReadableRuns),
        }),
        allowedActions: [
          "read",
          ...(manage
            ? [
                ...(row.eventMatch && row.eventMatch.kinds.length !== 1
                  ? []
                  : ["update"]),
                "delete",
              ]
            : []),
          ...(fire ? ["run-now"] : []),
        ],
      };
    }),
  );

  return {
    items,
    binding: basis,
    ...(!scheduleId &&
      index + page.limit < rows.length && {
        nextCursor: signCursorPayload(namespace, {
          selection,
          id: selected.at(-1)!.id,
        }),
      }),
  };
}

export async function agentScheduleResponse(
  request: Request,
  { slug, agentId, scheduleId }: Address,
  action: Action,
) {
  const db = getDb();
  const read = action === "get" || action === "list" || action === "attempts";
  const scopeLabel = read
    ? "schedules:read"
    : action === "run-now"
      ? "schedules:trigger"
      : "schedules:manage";
  const suffix = ["preview", "delete", "run-now", "attempts"].includes(action)
    ? "/" + action
    : "";
  const path =
    "/api/v1/ext/projects/[slug]/agents/[agentId]/schedules" +
    (scheduleId ? "/[scheduleId]" : "") +
    suffix;
  const endpoint = request.method + " " + path;
  const destination = path
    .replace("[slug]", encodeURIComponent(slug))
    .replace("[agentId]", encodeURIComponent(agentId))
    .replace("[scheduleId]", encodeURIComponent(scheduleId ?? ""));

  return handleExt(
    request,
    {
      db,
      method: request.method,
      slug,
      endpoint,
      scopeLabel,
      publicCredentials: ["P", "U"],
      successAuditInWork: !read && action !== "preview",
    },
    async (context) => {
      try {
        const { actor, projectId } = context;
        const target = { projectId, agentId };

        if (
          action !== "list" &&
          action !== "attempts" &&
          new URL(request.url).search
        )
          invalid();
        if (action === "attempts" && scheduleId)
          return NextResponse.json(
            await history(db, context, target, scheduleId, request),
          );
        if (read) {
          const result = await db.transaction(
            (tx) =>
              readAgentRules(
                tx,
                context,
                agentId,
                scheduleId,
                schedulePage(request),
              ),
            { isolationLevel: "repeatable read" },
          );

          return NextResponse.json(scheduleId ? result.items[0] : result);
        }
        const kind = actor.publicCredential;

        if (!kind || kind === "S" || !actor.ownerUserId) unavailable();
        if (action === "preview") {
          const input = await readScheduleBody(request, preview);

          if (input.agentId !== agentId) bindingChanged();
          const result = await db.transaction((tx) =>
            previewAgentRule(tx, context, input, new Date()),
          );

          return NextResponse.json(result);
        }
        const body =
          action === "create"
            ? await readScheduleBody(request, change)
            : action === "update"
              ? await readScheduleBody(request, update)
              : await readScheduleBody(request, guard);

        return await writeSchedule(
          {
            db,
            context,
            request,
            endpoint,
            destination,
            kind: kinds[action],
            body,
          },
          async (tx, claim) => {
            if (action === "run-now" && scheduleId) {
              const { impactDigest, ...basis } = guard.parse(body);
              const { guard: revision } = await lockBindingImpact(tx, target);

              if (
                contentDigest(currentPins(revision)) !== contentDigest(basis) ||
                impactDigest !==
                  digest(revision, actor.tokenId, scheduleId, null)
              )
                bindingChanged();
              if (!(await available(tx, target))) bindingChanged();
              const { parsed } = await resolveEffectiveAgentDefinition(
                target,
                tx,
              );

              if (!supportsRule(parsed, "cron")) bindingChanged();
              if (
                parsed.specialist &&
                !(await bindings(tx, target)).find((r) => r.id === scheduleId)
                  ?.projectSourceReview
              )
                bindingChanged();
              const fence = await claimManualCronAttempt(
                tx,
                scheduleId,
                projectId,
                agentId,
                claim.operationId,
              );

              return {
                effect: {
                  nativeId: fence.id,
                  nativeKind: "agent_trigger_attempt",
                  status: "queued",
                  httpStatus: 202,
                  revision: basis.expectedSchedulesRevision,
                },
                dispatch: () => dispatchManualCronClaim(db, fence),
              };
            }
            const selected =
              "schedule" in body
                ? body.schedule
                : "guard" in body
                  ? body
                  : { guard: body, rules: [] };
            const { impactDigest, ...basis } = selected.guard;

            if (
              "expectedRevision" in body &&
              body.expectedRevision !== basis.expectedSchedulesRevision
            )
              bindingChanged();
            const checked = await assess(tx, target, actor.tokenId, {
              ...basis,
              agentId,
              scheduleId,
              rules: selected.rules,
            });

            if (impactDigest !== checked.result.digest) bindingChanged();
            await updateAgentLink(
              {
                ...target,
                review: checked.review,
                retainScheduleIds: checked.retainScheduleIds,
                actorUserId: actor.ownerUserId,
                patch: {
                  expectedInstallId: basis.installRevision,
                  schedulesRevision: basis.expectedSchedulesRevision,
                  schedules: checked.native,
                },
              },
              tx,
            );
            const nativeId =
              scheduleId ??
              (await bindings(tx, target)).find(
                (r) => !checked.retainScheduleIds.has(r.id),
              )?.id;

            if (!nativeId) bindingChanged();

            return {
              effect: {
                nativeId,
                nativeKind: "agent_schedule",
                status: "stored",
                httpStatus: action === "create" ? 201 : 200,
                revision: basis.expectedSchedulesRevision + 1,
              },
            };
          },
        );
      } catch (error) {
        return scheduleError(error);
      }
    },
  );
}
