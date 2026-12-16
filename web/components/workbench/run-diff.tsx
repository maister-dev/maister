"use client";

import type { ReactElement } from "react";

import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import {
  ChangedFilesList,
  DiffView,
  type DiffViewReview,
  type PreparedFile,
  type ReviewCommentAnchor,
  type ReviewCommentsLabels,
  type ReviewCommentStatus,
  type ReviewThread,
  type RunDiffFile,
} from "@/components/workbench/diff-view";
import { buildRunHref } from "@/lib/runs/run-query-state";

export { ChangedFilesList };
export type { RunDiffFile };

export interface RunDiffLabels {
  title: string;
  empty: string;
  error: string;
  changedFiles: string;
  bodyUnavailable: string;
  added: string;
  removed: string;
  displayMode: string;
  rich: string;
  raw: string;
  filterFiles: string;
  filterFilesPlaceholder: string;
  filterNoMatches: string;
  showFiles: string;
  hideFiles: string;
  refresh: string;
  viewMode: string;
  split: string;
  unified: string;
  truncated: string;
}

export interface RunDiffReviewLabels extends ReviewCommentsLabels {
  // Generic failure prefix for the role="alert" surface; the server's
  // MaisterError message is appended (it never contains comment body content).
  error: string;
}

// Server context for review mode (ADR-071): the layout resolves identity,
// permission, and translated labels; this component owns threads + mutations.
export interface RunDiffReviewContext {
  currentUserId: string | null;
  canComment: boolean;
  labels: RunDiffReviewLabels;
}

// ADR-138: the diff scope switcher. Optional — surfaces that
// pass labels get the toggle; everything else keeps the default `run` scope
// and an unchanged request shape.
export const DIFF_SCOPES = [
  "run",
  "review",
  "since-last-review",
  "last-node",
  "uncommitted",
] as const;

export type DiffScope = (typeof DIFF_SCOPES)[number];

export type DiffScopeAvailability = Partial<
  Record<DiffScope, { available: boolean; reason?: string }>
>;

export type ReviewCommentScope = Extract<DiffScope, "review">;

export interface RunDiffScopeLabels {
  label: string;
  run: string;
  review: string;
  sinceLastReview: string;
  lastNode: string;
  uncommitted: string;
}

export interface RunDiffProps {
  runId: string;
  labels: RunDiffLabels;
  // Absent → no review mode, no thread fetching — behavior identical to the
  // pre-review component.
  review?: RunDiffReviewContext;
  // Absent → no scope toggle (default `run` scope only).
  scopeSwitcher?: RunDiffScopeLabels;
  // A Review Workspace owns an immutable current-review source. It never
  // silently falls back to the normal committed-run diff when a copied URL
  // lacks `scope=review`.
  forcedScope?: DiffScope;
  // Keep the full-run view bound to the exact snapshot used by Promote.
  runSnapshot?: {
    files: RunDiffFile[];
    perFile: PreparedFile[];
    truncated: boolean;
  };
}

type DiffState =
  | { kind: "loading" }
  | { kind: "error" }
  | {
      kind: "ready";
      files: RunDiffFile[];
      perFile: PreparedFile[];
      truncated: boolean;
      renderUnavailable: boolean;
      workspaceMedia: boolean;
    };

export type ReviewMutation =
  | { kind: "createRoot"; anchor: ReviewCommentAnchor; body: string }
  | { kind: "reply"; parentId: string; body: string }
  | { kind: "edit"; commentId: string; body: string }
  | { kind: "setStatus"; commentId: string; status: ReviewCommentStatus }
  | { kind: "delete"; commentId: string };

const JSON_HEADERS = { "content-type": "application/json" } as const;

export function diffScopeOrDefault(raw: string | null): DiffScope {
  return DIFF_SCOPES.includes(raw as DiffScope) ? (raw as DiffScope) : "run";
}

export function reviewEnabledForScope(
  review: RunDiffReviewContext | undefined,
  scope: DiffScope,
): review is RunDiffReviewContext {
  return review !== undefined && reviewCommentScopeForDiffScope(scope) !== null;
}

export function reviewCommentScopeForDiffScope(
  scope: DiffScope,
): ReviewCommentScope | null {
  return scope === "review" ? scope : null;
}

function reviewCommentsCollectionUrl(
  runId: string,
  scope: ReviewCommentScope,
): string {
  return `/api/runs/${runId}/review-comments?scope=${scope}`;
}

// Maps a mutation onto the ADR-071 route family: POST collection for
// root/reply, PATCH item for edit/status, DELETE item. Anchor fields are
// spelled out — the server schemas are strict and refuse excess keys.
export function reviewMutationRequest(
  runId: string,
  mutation: ReviewMutation,
  scope: ReviewCommentScope = "review",
): { url: string; init: RequestInit } {
  const collection = reviewCommentsCollectionUrl(runId, scope);
  const itemCollection = `/api/runs/${runId}/review-comments`;

  switch (mutation.kind) {
    case "createRoot":
      return {
        url: collection,
        init: {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            filePath: mutation.anchor.filePath,
            side: mutation.anchor.side,
            line: mutation.anchor.line,
            body: mutation.body,
          }),
        },
      };
    case "reply":
      return {
        url: collection,
        init: {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            parentId: mutation.parentId,
            body: mutation.body,
          }),
        },
      };
    case "edit":
      return {
        url: `${itemCollection}/${mutation.commentId}`,
        init: {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ body: mutation.body }),
        },
      };
    case "setStatus":
      return {
        url: `${itemCollection}/${mutation.commentId}`,
        init: {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ status: mutation.status }),
        },
      };
    case "delete":
      return {
        url: `${itemCollection}/${mutation.commentId}`,
        init: { method: "DELETE" },
      };
  }
}

// The route error shape is {code, message} (mapped MaisterError); the message
// never contains comment body content, so it is safe to surface verbatim.
async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown };

    if (typeof body.message === "string" && body.message.length > 0) {
      return body.message;
    }
  } catch {
    // non-JSON error body — fall through to the status fallback
  }

  return `HTTP ${res.status}`;
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error && err.message.length > 0
    ? err.message
    : String(err);
}

export async function fetchReviewThreads(
  runId: string,
  scope: ReviewCommentScope = "review",
): Promise<ReviewThread[]> {
  const res = await fetch(reviewCommentsCollectionUrl(runId, scope));

  if (!res.ok) throw new Error(await readErrorMessage(res));

  const body = (await res.json()) as { threads?: ReviewThread[] };

  return body.threads ?? [];
}

export type ReviewThreadsResult =
  { threads: ReviewThread[] } | { error: string };

// The threads-effect body (exported for unit tests — effects do not run under
// renderToStaticMarkup): review mode off → no request at all.
export async function loadReviewThreads(
  runId: string,
  enabled: boolean,
  apply: (result: ReviewThreadsResult) => void,
  scope: ReviewCommentScope = "review",
): Promise<void> {
  if (!enabled) return;

  try {
    apply({ threads: await fetchReviewThreads(runId, scope) });
  } catch (err) {
    apply({ error: errorMessageOf(err) });
  }
}

export interface ReviewMutationEffects {
  setBusy: (busy: boolean) => void;
  setThreads: (threads: ReviewThread[]) => void;
  setError: (message: string | null) => void;
  refresh: () => void;
}

// One mutation lifecycle (ADR-071 D8): perform the write, then refetch the
// threads + refresh the router so gate-panel counts update. A failed WRITE
// rejects so composers keep their drafts; a failed REFETCH resolves (the
// write landed — rejecting would re-arm the composer and invite a duplicate
// submit) and only surfaces the alert.
export async function executeReviewMutation(
  runId: string,
  mutation: ReviewMutation,
  effects: ReviewMutationEffects,
  scope: ReviewCommentScope = "review",
): Promise<void> {
  effects.setBusy(true);

  try {
    const { url, init } = reviewMutationRequest(runId, mutation, scope);
    const res = await fetch(url, init);

    if (!res.ok) throw new Error(await readErrorMessage(res));

    try {
      effects.setThreads(await fetchReviewThreads(runId, scope));
      effects.setError(null);
    } catch (refetchErr) {
      effects.setError(errorMessageOf(refetchErr));
    }
    effects.refresh();
  } catch (err) {
    effects.setError(errorMessageOf(err));
    throw err;
  } finally {
    effects.setBusy(false);
  }
}

// Review mode reaches DiffView as soon as the server context says the user may
// review. Existing threads are best-effort; root commenting must not disappear
// while that GET is still pending or degraded.
export function buildDiffViewReview(args: {
  context: RunDiffReviewContext | undefined;
  threads: ReviewThread[] | null;
  busy: boolean;
  mutate: (mutation: ReviewMutation) => Promise<void>;
}): DiffViewReview | undefined {
  const { context, threads, busy, mutate } = args;

  if (!context) return undefined;

  return {
    threads: threads ?? [],
    currentUserId: context.currentUserId,
    canComment: context.canComment,
    busy,
    labels: context.labels,
    onCreateRoot: (anchor, body) =>
      mutate({ kind: "createRoot", anchor, body }),
    onReply: (parentId, body) => mutate({ kind: "reply", parentId, body }),
    onEdit: (commentId, body) => mutate({ kind: "edit", commentId, body }),
    onSetStatus: (commentId, status) =>
      mutate({ kind: "setStatus", commentId, status }),
    onDelete: (commentId) => mutate({ kind: "delete", commentId }),
  };
}

export interface ReviewActionAlertProps {
  label: string;
  message: string | null;
}

export function ReviewActionAlert({
  label,
  message,
}: ReviewActionAlertProps): ReactElement | null {
  if (message === null) return null;

  return (
    <p
      className="mb-2 rounded-[10px] border border-line bg-paper px-3 py-2 font-mono text-[11px] leading-[1.5] text-rust"
      data-testid="run-diff-review-error"
      role="alert"
    >
      {message.length > 0 ? `${label}: ${message}` : label}
    </p>
  );
}

export default function RunDiff({
  runId,
  labels,
  review,
  scopeSwitcher,
  forcedScope,
  runSnapshot,
}: RunDiffProps): ReactElement {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requestedScope =
    forcedScope ?? diffScopeOrDefault(searchParams.get("scope"));
  const [fetched, setState] = useState<DiffState>({ kind: "loading" });
  const [scope, setScope] = useState<DiffScope>(requestedScope);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [scopes, setScopes] = useState<DiffScopeAvailability | null>(null);
  const [threads, setThreads] = useState<ReviewThread[] | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const reviewScope = reviewCommentScopeForDiffScope(scope);
  const activeReview = reviewEnabledForScope(review, scope)
    ? review
    : undefined;
  const hasReview = activeReview !== undefined;

  const [followedScope, setFollowedScope] = useState(requestedScope);

  if (followedScope !== requestedScope) {
    setFollowedScope(requestedScope);
    setScope(requestedScope);
  }

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      setState({ kind: "loading" });
      try {
        const res = await fetch(`/api/runs/${runId}/diff?scope=${scope}`);

        if (!res.ok) {
          if (!cancelled) setState({ kind: "error" });

          return;
        }
        const body = (await res.json()) as {
          files?: RunDiffFile[];
          perFile?: PreparedFile[];
          truncated?: boolean;
          renderUnavailableReason?: string | null;
          scopes?: DiffScopeAvailability;
          workspaceMedia?: boolean;
        };

        if (!cancelled) {
          setScopes(body.scopes ?? null);
          setState({
            kind: "ready",
            files: body.files ?? [],
            perFile: body.perFile ?? [],
            truncated: body.truncated ?? false,
            renderUnavailable: typeof body.renderUnavailableReason === "string",
            workspaceMedia: body.workspaceMedia === true,
          });
        }
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    }

    void load();

    return () => {
      cancelled = true;
    };
  }, [runId, scope, refreshNonce]);

  // Sibling effect → the threads GET runs in parallel with the diff GET and
  // never blocks the diff render; review mode appears when threads land.
  // Threads are unknown until they load for the current run, scope and refresh.
  const threadsKey = `${runId}|${hasReview}|${reviewScope}|${refreshNonce}`;
  const [threadsFor, setThreadsFor] = useState(threadsKey);

  if (threadsFor !== threadsKey) {
    setThreadsFor(threadsKey);
    setThreads(null);
    if (!hasReview || reviewScope === null) setReviewError(null);
  }

  useEffect(() => {
    if (!hasReview || reviewScope === null) return;

    let cancelled = false;

    void loadReviewThreads(
      runId,
      true,
      (result) => {
        if (cancelled) return;
        if ("threads" in result) {
          setThreads(result.threads);
          setReviewError(null);
        } else {
          setReviewError(result.error);
        }
      },
      reviewScope,
    );

    return () => {
      cancelled = true;
    };
  }, [runId, hasReview, reviewScope, refreshNonce]);

  const mutate = useCallback(
    (mutation: ReviewMutation): Promise<void> =>
      executeReviewMutation(
        runId,
        mutation,
        {
          setBusy: setReviewBusy,
          setThreads,
          setError: setReviewError,
          refresh: () => router.refresh(),
        },
        reviewScope ?? "review",
      ),
    [runId, router, reviewScope],
  );

  // Memoized so the DiffViewReview object (and its onReply / onEdit /
  // onSetStatus / onDelete / onCreateRoot closures) keeps a stable identity
  // across renders that don't change the threads, busy flag, or mutate handle.
  const diffReview = useMemo(
    () =>
      buildDiffViewReview({
        context: activeReview,
        threads,
        busy: reviewBusy,
        mutate,
      }),
    [activeReview, threads, reviewBusy, mutate],
  );

  const setScopeAndUrl = (nextScope: DiffScope): void => {
    setScope(nextScope);
    router.push(
      buildRunHref(pathname, searchParams.toString(), {
        wb: "diff",
        scope: nextScope,
      }),
      { scroll: false },
    );
  };

  const refreshDiff = (): void => {
    setRefreshNonce((value) => value + 1);
    router.refresh();
  };

  const state: DiffState =
    scope === "run" && runSnapshot
      ? {
          ...runSnapshot,
          kind: "ready",
          renderUnavailable: false,
          workspaceMedia: fetched.kind === "ready" && fetched.workspaceMedia,
        }
      : fetched;

  if (state.kind === "loading") {
    return (
      <p
        className="p-4 text-center font-mono text-[11px] text-mute"
        data-testid="run-diff-loading"
      >
        {labels.title}
      </p>
    );
  }

  if (state.kind === "error") {
    return (
      <p
        className="p-4 text-center font-mono text-[11px] text-rust"
        data-testid="run-diff-error"
        role="alert"
      >
        {labels.error}
      </p>
    );
  }

  const scopeLabel = (s: DiffScope): string =>
    s === "run"
      ? (scopeSwitcher?.run ?? s)
      : s === "review"
        ? (scopeSwitcher?.review ?? s)
        : s === "since-last-review"
          ? (scopeSwitcher?.sinceLastReview ?? s)
          : s === "last-node"
            ? (scopeSwitcher?.lastNode ?? s)
            : (scopeSwitcher?.uncommitted ?? s);

  return (
    <div data-testid="run-diff">
      {hasReview ? (
        <ReviewActionAlert
          label={activeReview.labels.error}
          message={reviewError}
        />
      ) : null}
      {scopeSwitcher ? (
        <div
          aria-label={scopeSwitcher.label}
          className="mb-2 flex flex-wrap gap-1 px-2 pt-1"
          data-testid="diff-scope-switcher"
          role="group"
        >
          {DIFF_SCOPES.map((s) => {
            const availability = scopes?.[s];
            const disabled =
              availability !== undefined && availability.available === false;

            return (
              <button
                key={s}
                aria-pressed={scope === s}
                className={`rounded-md border px-2 py-1 font-mono text-[10px] font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${
                  scope === s
                    ? "border-ink bg-ink text-paper"
                    : "border-line bg-ivory text-ink-2"
                }`}
                data-testid={`diff-scope-${s}`}
                disabled={disabled}
                title={disabled ? availability?.reason : undefined}
                type="button"
                onClick={() => setScopeAndUrl(s)}
              >
                {scopeLabel(s)}
              </button>
            );
          })}
        </div>
      ) : null}
      <p className="mb-2 px-2 py-1 font-mono text-[9.5px] font-bold uppercase tracking-[0.06em] text-mute">
        {labels.changedFiles}
      </p>
      <DiffView
        files={state.files}
        labels={{
          empty: labels.empty,
          bodyUnavailable: labels.bodyUnavailable,
          added: labels.added,
          removed: labels.removed,
          displayMode: labels.displayMode,
          rich: labels.rich,
          raw: labels.raw,
          filterFiles: labels.filterFiles,
          filterFilesPlaceholder: labels.filterFilesPlaceholder,
          filterNoMatches: labels.filterNoMatches,
          showFiles: labels.showFiles,
          hideFiles: labels.hideFiles,
          refresh: labels.refresh,
          viewMode: labels.viewMode,
          split: labels.split,
          unified: labels.unified,
          truncated: labels.truncated,
        }}
        mediaRunId={state.workspaceMedia ? runId : undefined}
        perFile={state.perFile}
        renderUnavailable={state.renderUnavailable}
        review={hasReview ? diffReview : undefined}
        truncated={state.truncated}
        onRefresh={refreshDiff}
      />
    </div>
  );
}
