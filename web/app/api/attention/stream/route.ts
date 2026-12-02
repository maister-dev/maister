import "server-only";

import type { ReviewSelector } from "@/lib/queries/knowledge-memory-reviews";

/**
 * `GET /api/attention/stream` — the user-scoped attention stream (ADR-171,
 * `ATN-11`, `EDGE-ATN-04`).
 *
 * ONE connection per reader, addressed by the session user rather than by a run
 * or a project, because a reader of `/work` or `/activity` watches n runs across
 * m projects and that set changes while they watch (D1).
 *
 * Committed changes wake an authorized read of the durable state. Database
 * time boundaries also wake the reader when a wait becomes overdue or a
 * first-visit activity leaves its 24-hour window.
 *
 * Frames are TICKS, not a log (D3): "these projects moved, and here are the two
 * counters as of now". The client refetches; it never accumulates frames.
 */

import { type NextRequest } from "next/server";
import { sql } from "drizzle-orm";
import pino from "pino";

import { ATTENTION_PLANE_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { ACTIVE_RUN_STATUSES } from "@/lib/queries/portfolio";
import { computeDecisionsQueue } from "@/lib/queries/decisions";
import { getDb } from "@/lib/db/client";
import { getUpdatesCountWithExpiry } from "@/lib/queries/updates";
import { getNextWaitDecisionDeadline } from "@/lib/waits/attention";
import {
  subscribeAttentionWake,
  type AttentionWake,
} from "@/lib/attention/stream-wake";
import {
  parseReviewSelector,
  readProposalReviewCounter,
  readProposalReviewMetadata,
} from "@/lib/queries/knowledge-memory-reviews";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { isMaisterError } from "@/lib/errors";
import { requireActiveSession, requireActiveUserById } from "@/lib/authz";
import { isSseCursor, SSE_STREAM_HEADERS, sseFrame } from "@/lib/sse/frame";

const log = pino({
  name: "api-attention-stream",
  level: process.env.LOG_LEVEL ?? "info",
});

// Coalesce sustained writes to the same reader into at most one pass per interval.
const MIN_REFRESH_INTERVAL_MS = 150;
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_PENDING_PROJECTS = 512;
/** A genuinely quiet stream is closed rather than held open forever. */
const MAX_QUIET_MS = 5 * 60 * 1000;

/**
 * The wire shape is fixed by `docs/api/async/attention-stream.asyncapi.yaml`
 * (`additionalProperties: false`), so this interface is the contract, not a
 * convenience. `changed` names the regions the client should refetch; the
 * connect-time snapshot carries an EMPTY `changed` because nothing moved — it
 * describes the state the page was already rendered from.
 */
const ATTENTION_REGIONS = ["decisions", "work", "activity", "reviews"] as const;

export type AttentionRegion = (typeof ATTENTION_REGIONS)[number];

export interface AttentionTickEvent {
  type: "attention.tick";
  /** The exclusive replay cursor, as a canonical decimal string. */
  id: string;
  occurredAt: string;
  decisions: number;
  updates: number;
  reviews: number;
  reviewVersion: string;
  changed: AttentionRegion[];
  projectIds: string[];
}

interface ChangedProject {
  projectId: string;
  /** The exact Postgres timestamp, as text — see `scanChangedProjects`. */
  at: string;
  atMs: number;
}

/**
 * `EDGE-ATN-04`. A valid id resumes the tail strictly after it, so nothing
 * already delivered repeats. A negative, non-numeric, zero or overlong id is NOT
 * an error: for a tick stream the "full replay" is the current state, which the
 * caller sends as one snapshot frame.
 *
 * The spelling comes from `lib/sse/frame.ts` — the client and the AsyncAPI
 * `pattern` read the same one.
 */
function parseLastEventId(req: NextRequest): number | null {
  const raw =
    req.headers.get("last-event-id") ??
    new URL(req.url).searchParams.get("lastEventId");

  if (!raw || !isSseCursor(raw)) return null;
  const parsed = Number.parseInt(raw, 10);

  return parsed > 0 && Number.isFinite(new Date(parsed).getTime())
    ? parsed
    : null;
}

/**
 * ADR-171 D7: the counters the reader's page shows — the render's on the
 * first connect, the last tick's on a reconnect. With a cursor they seed the
 * values this stream counts as already sent, so a reader who is current gets
 * no tick instead of one that refreshes an unchanged page. A count that does
 * not parse is no baseline at all: the stream never trusts half of one.
 */
const COUNTER_PATTERN = /^(?:0|[1-9][0-9]{0,8})$/;
const REVIEW_VERSION_PATTERN = /^[0-9a-f]{64}$/;

function reviewBaseline(req: NextRequest) {
  const params = new URL(req.url).searchParams;
  const reviews = params.get("reviews");
  const reviewVersion = params.get("reviewVersion");

  if (
    reviews !== null &&
    reviewVersion !== null &&
    COUNTER_PATTERN.test(reviews) &&
    REVIEW_VERSION_PATTERN.test(reviewVersion)
  )
    return { reviews: Number(reviews), reviewVersion };

  return null;
}

function parseBaseline(
  req: NextRequest,
): { decisions: number; updates: number } | null {
  const params = new URL(req.url).searchParams;
  const decisions = params.get("decisions");
  const updates = params.get("updates");

  if (
    decisions === null ||
    updates === null ||
    !COUNTER_PATTERN.test(decisions) ||
    !COUNTER_PATTERN.test(updates)
  ) {
    return null;
  }

  return { decisions: Number(decisions), updates: Number(updates) };
}

function parseReviewWatch(params: URLSearchParams): ReviewSelector | null {
  const kinds = params.getAll("reviewKind");
  const ids = params.getAll("reviewId");

  if (kinds.length === 0 && ids.length === 0) return null;

  return parseReviewSelector({
    kind: kinds.length === 1 ? kinds[0] : undefined,
    id: ids.length === 1 ? ids[0] : undefined,
  });
}

async function selectedReviewVersion(
  userId: string,
  selection: ReviewSelector,
): Promise<string | null> {
  try {
    const item = await getDb().transaction((tx) =>
      readProposalReviewMetadata(tx, userId, selection),
    );

    return JSON.stringify([
      item.version,
      item.domainState,
      item.allowed,
      item.outcomeAvailable,
    ]);
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.code === "PRECONDITION" &&
      error.details?.reason === "agent_memory_unavailable"
    )
      return null;
    throw error;
  }
}

/**
 * The durable sources a cross-project surface renders from, scanned in ONE
 * statement. Array interpolations render as a parenthesised parameter list, so
 * they are spelled `in ${...}` — `= any(${...}::text[])` would try to cast a
 * record to an array and fail at runtime, inside the loop, as a logged warning.
 *
 * `domain_events` is restricted to `ATTENTION_PLANE_EVENT_KINDS` — the UNION,
 * not the feed's `ATTENTION_EVENT_KINDS`. This is an INVALIDATION scan, and the
 * question it asks ("did anything this reader renders move?") is not the
 * question the `updates` counter asks ("what happened that I have not seen?").
 * Borrowing the counter's list dropped both decision-opening kinds, so a
 * top-level run entering Review or NeedsInput moved nothing visible here; the
 * three `task_activity`-twinned kinds it adds back are covered by the first
 * branch anyway, and a doubled INVALIDATION is one wasted refetch rather than a
 * doubled badge.
 *
 * The `run.needs_input` webhook outbox row commits with the run's parked
 * status. Form/human HITL creation can emit its domain event earlier, while
 * the run is still Running and its decision is not yet visible in the Inbox.
 * Scanning the later outbox row closes that gap without waiting for the slower
 * reconnect or for an external webhook subscription/delivery.
 *
 * `node_attempts` is scanned because `/work` renders per-run node
 * progress (`progressOfSpine`), and a node ending or the next one starting
 * writes no activity row, no event and no promotion — so an Executing run's
 * progress bar sat frozen while the connection said Live. It is joined through
 * `runs` (the table carries no `project_id`) and bounded to IN-FLIGHT runs,
 * whose number is capped by `MAISTER_MAX_CONCURRENT_RUNS`.
 *
 * The watermark travels as TEXT, not as a JS `Date`. A `timestamptz` carries
 * microseconds; round-tripping it through `Date` floors to milliseconds, and a
 * floored watermark is still strictly LESS than the row it came from — so
 * `ts > watermark` re-reports that row on every subsequent scan. The millisecond
 * form is derived alongside it purely as the SSE id, where a coarse resume can
 * only cost one duplicate tick.
 */
async function scanChangedProjects(
  projectIds: string[],
  since: string,
): Promise<ChangedProject[]> {
  const client = getDb();
  const kinds = [...ATTENTION_PLANE_EVENT_KINDS];
  const inFlight = [...ACTIVE_RUN_STATUSES];
  const result = await client.execute(sql`
    select
      project_id,
      max(ts)::text as ts_text,
      (floor(extract(epoch from max(ts)) * 1000))::bigint as ts_ms
    from (
      select project_id, created_at as ts
        from task_activity
       where project_id in ${projectIds} and created_at > ${since}::timestamptz
      union all
      select project_id, occurred_at
        from domain_events
       where project_id in ${projectIds} and occurred_at > ${since}::timestamptz
         and kind in ${kinds}
      union all
      select project_id, occurred_at
        from webhook_events
       where project_id in ${projectIds} and occurred_at > ${since}::timestamptz
         and type = 'run.needs_input'
      union all
      select project_id, promoted_at
        from workspaces
       where project_id in ${projectIds} and promoted_at > ${since}::timestamptz
      union all
      select e.project_id, d.updated_at
        from webhook_deliveries d
        join webhook_events e on e.id = d.event_id
       where e.project_id in ${projectIds} and d.updated_at > ${since}::timestamptz
         and d.status in ('delivered', 'dead')
      union all
      select r.project_id, greatest(na.started_at, coalesce(na.ended_at, na.started_at))
        from node_attempts na
        join runs r on r.id = na.run_id
       where r.project_id in ${projectIds} and r.status in ${inFlight}
         and (na.started_at > ${since}::timestamptz or na.ended_at > ${since}::timestamptz)
    ) moved
    group by project_id
    order by max(ts) desc
  `);
  const rows = (
    result as unknown as {
      rows: Array<{ project_id: string; ts_text: string; ts_ms: string }>;
    }
  ).rows;

  return rows.map((row) => ({
    projectId: row.project_id,
    at: row.ts_text,
    atMs: Number(row.ts_ms),
  }));
}

type StreamAuthority = {
  id: string;
  role: Parameters<typeof getUpdatesCountWithExpiry>[1];
};

type AttentionCounters = {
  decisions: number;
  updates: number;
  reviews: number;
  reviewVersion: string;
  decisionSignature: string;
  selectedReviewVersion: string | null;
};

/** An audience change closes the stream; infrastructure errors take the reconnect path. */
function sessionUnavailable(error: unknown): null {
  if (
    isMaisterError(error) &&
    (error.code === "UNAUTHENTICATED" ||
      error.code === "ACCOUNT_INACTIVE" ||
      error.code === "PASSWORD_CHANGE_REQUIRED")
  )
    return null;

  throw error;
}

export async function GET(req: NextRequest): Promise<Response> {
  let user: StreamAuthority;

  try {
    const session = await requireActiveSession();

    user = { id: session.id, role: session.role };
  } catch (err) {
    const status =
      isMaisterError(err) && err.code === "UNAUTHENTICATED" ? 401 : 403;

    return new Response(
      JSON.stringify({
        code: isMaisterError(err) ? err.code : "CRASH",
        message: isMaisterError(err) ? err.message : "internal error",
      }),
      { status, headers: { "Content-Type": "application/json" } },
    );
  }

  const resumeFrom = parseLastEventId(req);
  const baseline = resumeFrom === null ? null : parseBaseline(req);
  const reviewSince = resumeFrom === null ? null : reviewBaseline(req);
  const params = new URL(req.url).searchParams;
  const reviewCompatible = params.get("reviewProtocol") === "1";
  let selectedReview: ReviewSelector | null;

  try {
    selectedReview = parseReviewWatch(params);
  } catch (error) {
    if (!isMaisterError(error) || error.code !== "CONFIG") throw error;

    return Response.json(
      { code: error.code, message: error.message },
      { status: 422, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const encoder = new TextEncoder();
  const startedAt = Date.now();
  const cancelController = new AbortController();
  const signal = AbortSignal.any([req.signal, cancelController.signal]);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let watermarkMs = resumeFrom ?? Date.now();
      let watermark = new Date(watermarkMs).toISOString();
      // Sentinel rather than `null`: a count is never negative, so "-1" reads
      // as "not sent yet" without a nullable that has to be re-narrowed on
      // every comparison. A reader's baseline counts as sent (D7).
      let sentDecisions = baseline?.decisions ?? -1;
      let sentUpdates = baseline?.updates ?? -1;
      let sentReview = reviewSince;
      let sentSelectedReview: string | null | undefined;
      let sentDecisionSignature: string | null = null;
      let nextDeadline = Infinity;
      let refreshAfter = 0;
      let heartbeatAt = Date.now() + HEARTBEAT_INTERVAL_MS;
      let initial = true;
      let dirty = true;
      let authorityChanged = false;
      let previousRole: StreamAuthority["role"] | undefined;
      let knownProjects: Set<string> | null = null;
      let activity = new Set<string>();
      let wakeWaiter: (() => void) | undefined;
      let subscription:
        Awaited<ReturnType<typeof subscribeAttentionWake>> | undefined;
      let lastChangeAt = Date.now();
      let closed = false;

      const close = (): void => {
        if (closed) return;
        closed = true;
        wakeWaiter?.();
        try {
          controller.close();
        } catch {
          /* a stream aborted mid-enqueue is already closed */
        }
      };

      signal.addEventListener("abort", close, { once: true });

      const timeout = (reason: "quiet_cap" | "access_revoked"): void => {
        if (closed || signal.aborted) return;
        controller.enqueue(
          encoder.encode(
            sseFrame({
              event: "attention.stream_timeout",
              data: { type: "attention.stream_timeout", reason },
            }),
          ),
        );
        close();
      };

      const onWake = (hint: AttentionWake): void => {
        if (closed || signal.aborted) return;
        if (hint.kind === "reauth") {
          close();

          return;
        }
        if (hint.kind === "activity") {
          activity.add(hint.projectId);
          if (activity.size > MAX_PENDING_PROJECTS) {
            // A fresh subscription repairs a gap without retaining an unbounded backlog.
            close();

            return;
          }
        }
        if (hint.kind === "authority") authorityChanged = true;
        if (!dirty) {
          dirty = true;
          wakeWaiter?.();
        }
      };

      const readCounters = async (
        projectIds: string[],
      ): Promise<AttentionCounters> => {
        const observedAt = new Date();
        // Discover future waits before reading the queue. If one expires between
        // these queries, the queue sees it or the scheduled deadline runs again.
        const nextWait = await getNextWaitDecisionDeadline(
          getDb(),
          projectIds,
          observedAt,
        );
        const [queue, updates, reviews, selectedVersion] = await Promise.all([
          computeDecisionsQueue(user.id, user.role),
          getUpdatesCountWithExpiry(user.id, user.role, observedAt),
          readProposalReviewCounter(getDb(), user.id),
          selectedReview
            ? selectedReviewVersion(user.id, selectedReview)
            : null,
        ]);

        nextDeadline = Math.min(
          nextWait?.getTime() ?? Infinity,
          updates.nextExpiry?.getTime() ?? Infinity,
        );

        return {
          decisions: queue.count,
          updates: updates.count,
          ...reviews,
          selectedReviewVersion: selectedVersion,
          decisionSignature: queue.items
            .map((item) =>
              item.kind === "operational" && "aggregation" in item.operational
                ? `${item.id}:${item.operational.contentRevision}`
                : item.id,
            )
            .sort()
            .join("|"),
        };
      };

      const emitTick = (
        changed: AttentionRegion[],
        projectIds: string[],
        current: AttentionCounters,
      ): void => {
        if (closed || signal.aborted) return;
        const frame: AttentionTickEvent = {
          type: "attention.tick",
          id: String(watermarkMs),
          occurredAt: new Date().toISOString(),
          decisions: current.decisions,
          updates: current.updates,
          reviews: current.reviews,
          reviewVersion: current.reviewVersion,
          // Fixed region order keeps the array deterministic and unique.
          changed: ATTENTION_REGIONS.filter((region) =>
            changed.includes(region),
          ),
          projectIds,
        };

        controller.enqueue(
          encoder.encode(
            sseFrame({
              id: watermarkMs,
              event: "attention.tick",
              data: frame,
            }),
          ),
        );
        sentDecisionSignature = current.decisionSignature;
        sentDecisions = current.decisions;
        sentUpdates = current.updates;
        sentSelectedReview = current.selectedReviewVersion;
        sentReview = {
          reviews: current.reviews,
          reviewVersion: current.reviewVersion,
        };
      };

      const reviewChanged = (current: AttentionCounters): boolean => {
        const selectedChanged =
          sentSelectedReview !== undefined &&
          sentSelectedReview !== current.selectedReviewVersion;

        sentSelectedReview = current.selectedReviewVersion;
        if (selectedChanged)
          log.debug(
            {
              kind: selectedReview?.kind,
              visible: sentSelectedReview !== null,
            },
            "selected review requires revalidation",
          );

        if (sentReview === null && !reviewCompatible) {
          sentReview = {
            reviews: current.reviews,
            reviewVersion: current.reviewVersion,
          };

          return selectedChanged;
        }

        return (
          selectedChanged ||
          sentReview === null ||
          sentReview.reviews !== current.reviews ||
          sentReview.reviewVersion !== current.reviewVersion
        );
      };

      try {
        if (closed || signal.aborted) return;
        subscription = await subscribeAttentionWake(
          user.id,
          onWake,
          close,
          signal,
        );
        // LISTEN is now effective. Recheck the original session to cover logout
        // committed between the HTTP authorization and LISTEN acknowledgement.
        if (closed || signal.aborted) return;
        const session = await requireActiveSession().catch(sessionUnavailable);

        if (session?.id !== user.id) {
          timeout("access_revoked");

          return;
        }

        while (!closed && !signal.aborted) {
          const now = Date.now();

          if (now >= lastChangeAt + MAX_QUIET_MS) {
            timeout("quiet_cap");
            break;
          }
          if (now >= refreshAfter && (dirty || now >= nextDeadline)) {
            const version = subscription.scopeVersion();
            const hintedProjects = activity;
            const ownerAuthority: boolean = authorityChanged;

            activity = new Set();
            authorityChanged = false;
            dirty = false;

            const live = await requireActiveUserById(user.id).catch(
              sessionUnavailable,
            );

            if (closed || signal.aborted) break;
            if (live === null) {
              timeout("access_revoked");
              break;
            }
            const roleChanged =
              previousRole !== undefined && live.role !== previousRole;

            user = { id: live.id, role: live.role };
            const projectIds = await getVisibleProjectIds(
              user.id,
              user.role,
              getDb(),
            );

            if (closed || signal.aborted) break;
            const visible = new Set(projectIds);

            subscription.setProjects(visible, version);
            const scopedActivity = [...hintedProjects].filter((id) =>
              visible.has(id),
            );
            const scanIds = initial ? projectIds : scopedActivity;
            const [rows, current] = await Promise.all([
              scanIds.length ? scanChangedProjects(scanIds, watermark) : [],
              readCounters(projectIds),
            ]);

            if (closed || signal.aborted) break;
            if (subscription.scopeVersion() !== version) {
              // A grant or policy changed during projection. Re-read before emitting
              // counts or identities, preserving any still-authorized activity.
              for (const id of hintedProjects) activity.add(id);
              if (activity.size > MAX_PENDING_PROJECTS) {
                close();
                break;
              }
              authorityChanged ||= ownerAuthority;
              dirty = true;
              continue;
            }

            const previous = knownProjects;
            const scopeChanged =
              previous !== null &&
              (roleChanged ||
                previous.size !== visible.size ||
                projectIds.some((id) => !previous.has(id)));

            knownProjects = visible;
            previousRole = user.role;
            if (initial && resumeFrom === null) emitTick([], [], current);
            const moved = new Set<AttentionRegion>();
            const projects = new Set([
              ...rows.map((row) => row.projectId),
              ...scopedActivity,
            ]);

            if (rows.length) {
              // Rows are sorted by full PG precision. A late commit may reuse the
              // current cursor while its authorized project still needs a refetch.
              watermark = rows[0].at;
              watermarkMs = rows[0].atMs;
            }
            if (projects.size || scopeChanged) {
              moved.add("work");
              moved.add("activity");
            }
            if (
              sentDecisions !== current.decisions ||
              (sentDecisionSignature !== null &&
                sentDecisionSignature !== current.decisionSignature)
            )
              moved.add("decisions");
            if (sentUpdates !== current.updates) moved.add("activity");
            if (reviewChanged(current)) moved.add("reviews");
            if (
              ownerAuthority ||
              (initial && resumeFrom !== null && params.get("resync") === "1")
            )
              for (const region of ATTENTION_REGIONS) moved.add(region);

            if (moved.size) {
              emitTick([...moved], [...projects], current);
              lastChangeAt = Date.now();
              heartbeatAt = lastChangeAt + HEARTBEAT_INTERVAL_MS;
            } else if (initial && resumeFrom !== null) {
              // Flush headers for a current render immediately so EventSource
              // reports Live without waiting 15 seconds for the next heartbeat.
              heartbeatAt = 0;
            }
            sentDecisionSignature = current.decisionSignature;
            refreshAfter = initial ? 0 : Date.now() + MIN_REFRESH_INTERVAL_MS;
            initial = false;
            continue;
          }

          if (now >= heartbeatAt) {
            controller.enqueue(
              encoder.encode(
                sseFrame({
                  event: "attention.heartbeat",
                  data: { type: "attention.heartbeat" },
                }),
              ),
            );
            heartbeatAt = now + HEARTBEAT_INTERVAL_MS;
          }
          const wakeAt = Math.min(
            heartbeatAt,
            lastChangeAt + MAX_QUIET_MS,
            Math.max(nextDeadline, refreshAfter),
            dirty ? refreshAfter : Infinity,
          );

          await new Promise<void>((resolve) => {
            const finish = (): void => {
              clearTimeout(timer);
              wakeWaiter = undefined;
              resolve();
            };
            const timer = setTimeout(finish, Math.max(0, wakeAt - Date.now()));

            wakeWaiter = finish;
          });
        }
      } catch (err) {
        if (!closed && !signal.aborted) {
          log.warn(
            {
              userId: user.id,
              err: err instanceof Error ? err.message : String(err),
            },
            "attention stream loop error",
          );
        }
      } finally {
        signal.removeEventListener("abort", close);
        close();
        await subscription?.release();
        const durationMs = Date.now() - startedAt;

        if (signal.aborted) {
          log.debug(
            {
              userId: user.id,
              aborted: true,
              durationMs,
            },
            "attention stream aborted",
          );
        }
        log.info(
          {
            userId: user.id,
            durationMs,
            watermarkMs,
          },
          "attention stream disconnect",
        );
      }
    },
    cancel(reason: unknown) {
      cancelController.abort(reason);
    },
  });

  return new Response(stream, { headers: SSE_STREAM_HEADERS });
}
