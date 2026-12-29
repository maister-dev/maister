import "server-only";

import type { ReviewSelector } from "@/lib/queries/knowledge-memory-reviews";
import type { RunActivityHint } from "@/lib/notifications/attention-publication";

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
import pino from "pino";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { computeDecisionsQueue } from "@/lib/queries/decisions";
import { getDb } from "@/lib/db/client";
import {
  readVisibleRunActivity,
  scanChangedProjects,
} from "@/lib/notifications/attention-publication";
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
import { visibleRelationProjects } from "@/lib/attention/visible-relation-projects";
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
const ATTENTION_REGIONS = [
  "decisions",
  "work",
  "activity",
  "reviews",
  "conversations",
] as const;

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
  scope?: "projects";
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
  const scopeCompatible = params.get("scopeProtocol") === "1";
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
  const signal = streamAbortSignal(req, cancelController.signal);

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
      let unscopedWake = false;
      let previousRole: StreamAuthority["role"] | undefined;
      let knownProjects: Set<string> | null = null;

      type ProjectWake = Extract<AttentionWake, { projectId: string }>;
      let pending = new Map<string, ProjectWake>();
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
        if ("projectId" in hint && hint.kind !== "project") {
          // Preserve both ends of a relationship and simultaneous local/unknown
          // writes to the same project through coalescing and authority retries.
          pending.set(JSON.stringify(hint), hint);
          if (pending.size > MAX_PENDING_PROJECTS) {
            close();

            return;
          }
        } else unscopedWake = true;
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
        scope?: AttentionTickEvent["scope"],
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
          ...(scope ? { scope } : {}),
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
            const hints = pending;
            const ownerAuthority: boolean = authorityChanged;
            const previousDeadline = nextDeadline;
            const hasUnscopedWake: boolean = unscopedWake;

            pending = new Map();
            authorityChanged = false;
            unscopedWake = false;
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
            const scopedHints = [...hints.values()].filter(
              (hint) =>
                visible.has(hint.projectId) &&
                (!("relatedProjectId" in hint) ||
                  visible.has(hint.relatedProjectId)),
            );
            const blockedHintCount = hints.size - scopedHints.length;

            if (blockedHintCount > 0) {
              log.warn(
                {
                  userId: user.id,
                  blockedHintCount,
                },
                "attention stream withheld unauthorized project wake",
              );
            }
            const scopedActivity = scopedHints.filter(
              (hint) =>
                hint.kind === "project_activity" ||
                hint.kind === "conversation" ||
                (hint.kind === "activity" && !("runId" in hint)),
            );
            const scopedRuns: RunActivityHint[] = scopedHints.flatMap((hint) =>
              hint.kind === "activity" && "runId" in hint && hint.runId
                ? [{ runId: hint.runId, projectId: hint.projectId }]
                : [],
            );
            const scopedRelations = scopedHints.filter(
              (hint) => "relatedProjectId" in hint,
            );
            const scanIds = initial
              ? projectIds
              : [
                  ...new Set([
                    ...scopedActivity.map((hint) => hint.projectId),
                    ...scopedRuns.map((hint) => hint.projectId),
                  ]),
                ];
            const [rows, current, visibleRuns, relationProjects] =
              await Promise.all([
                scanIds.length
                  ? scanChangedProjects(scanIds, watermark, user.id)
                  : [],
                readCounters(projectIds),
                readVisibleRunActivity(scopedRuns, user.id),
                visibleRelationProjects(scopedRelations, user.id),
              ]);

            if (closed || signal.aborted) break;
            if (subscription.scopeVersion() !== version) {
              // A grant or policy changed during projection. Re-read before emitting
              // counts or identities, preserving any still-authorized activity.
              for (const [key, hint] of hints) pending.set(key, hint);
              if (pending.size > MAX_PENDING_PROJECTS) {
                close();
                break;
              }
              authorityChanged ||= ownerAuthority;
              unscopedWake ||= hasUnscopedWake;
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
            const activityProjects = new Set([
              ...scopedActivity.map((hint) => hint.projectId),
              ...visibleRuns.map((run) => run.projectId),
            ]);
            const projects = new Set([
              ...rows.map((row) => row.projectId),
              ...activityProjects,
              ...relationProjects,
            ]);

            if (rows.length) {
              // Rows are sorted by full PG precision. Authorized live hints also
              // cover late commits that reuse the current cursor.
              watermark = rows[0].at;
              watermarkMs = rows[0].atMs;
            }
            if (projects.size || scopeChanged) {
              moved.add("work");
              moved.add("activity");
            }
            if (
              scopeChanged ||
              scopedActivity.some((hint) => hint.kind === "conversation")
            )
              moved.add("conversations");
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
              // Only positively identified project-local writes can certify a
              // batch. A global counter or a deadline can move in the same read.
              const projectScoped =
                scopeCompatible &&
                !initial &&
                !scopeChanged &&
                !hasUnscopedWake &&
                !unscopedWake &&
                [...pending.values()].every(
                  (hint) =>
                    hint.kind === "project_activity" &&
                    activityProjects.has(hint.projectId),
                ) &&
                Date.now() < previousDeadline &&
                activityProjects.size > 0 &&
                scopedActivity.every(
                  (hint) => hint.kind === "project_activity",
                ) &&
                visibleRuns.every((run) => run.projectScoped) &&
                relationProjects.size === 0 &&
                rows.every((row) => activityProjects.has(row.projectId)) &&
                !moved.has("decisions") &&
                !moved.has("reviews") &&
                !moved.has("conversations");

              emitTick(
                [...moved],
                [...projects],
                current,
                projectScoped ? "projects" : undefined,
              );
              if (!initial) {
                log.info(
                  {
                    userId: user.id,
                    changedCount: moved.size,
                    projectCount: projects.size,
                    projectScoped,
                  },
                  "attention stream live tick emitted",
                );
              }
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
