"use client";

import type { SelectOption } from "@/components/ui/select-field";
import type {
  decideProposalReview,
  getProposalReviewDetail,
} from "@/lib/queries/inbox-review-actions";
import type {
  listProposalReviews,
  ReviewFilter,
  ReviewSelector,
} from "@/lib/queries/knowledge-memory-reviews";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";

import {
  useAttentionReviewWatch,
  useWatchedReview,
} from "@/components/attention/attention-review-watch";
import { FilterBar } from "@/components/filters/filter-bar";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { SelectField } from "@/components/ui/select-field";
import { ClearFiltersButton } from "@/components/filters/clear-filters-button";
import { ProposalReviewDetails } from "@/components/inbox/proposal-review-details";
import { Tabs } from "@/components/navigation/tabs";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { buttonRecipe } from "@/components/ui/primitives";
import { TextField } from "@/components/ui/text-field";

type Page = Awaited<ReturnType<typeof listProposalReviews>>;
type VisibleFilters = Omit<ReviewFilter, "limit">;
type ReviewItem = Page["items"][number];
type ReviewDetail = Awaited<ReturnType<typeof getProposalReviewDetail>>;
type ReviewReceipt = Awaited<ReturnType<typeof decideProposalReview>>;
type ReviewPosition = Pick<ReviewItem, "kind" | "id" | "createdAt">;
type ReviewNavigation = { href: string; label: "nextReview" | "next" };
type ReviewPageRequest = {
  invalidation: number;
  cursors: readonly string[];
  outcomeCursors: readonly string[];
};
type DetailFailure = "unavailable" | "retryable";
type HistoryRead = { kind: "ready"; page: Page } | { kind: DetailFailure };
type Outcome = "applied" | "rejected" | "conflict" | "unavailable" | "refused";
type ReviewSubmission = Readonly<{
  body: string;
  titles: readonly string[];
}>;
const kinds = ["vault", "brain", "knowledge"] as const;
const emptyPage: Page = { items: [], nextCursor: null, total: 0 };

function historyReadPath(filters: VisibleFilters): string | null {
  if (filters.view !== "history") return null;
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) query.set(key, value);
  }

  return `/api/inbox/reviews?${query}`;
}

function useRefreshedHistory(renderedPage: Page, filters: VisibleFilters) {
  const path = historyReadPath(filters);
  const invalidation = useAttentionReviewWatch()?.invalidation ?? 0;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{
    path: string;
    renderedPage: Page;
    read: HistoryRead;
  } | null>(null);

  useEffect(() => {
    if (!path || invalidation === 0) return;
    const controller = new AbortController();
    const store = (read: HistoryRead) => {
      if (!controller.signal.aborted) setResult({ path, renderedPage, read });
    };

    void fetch(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.ok) {
          store({ kind: "ready", page: (await response.json()) as Page });
        } else {
          store({
            kind:
              response.status === 401 || response.status === 403
                ? "unavailable"
                : "retryable",
          });
        }
      })
      .catch(() => store({ kind: "retryable" }));

    return () => controller.abort();
  }, [invalidation, path, renderedPage, retry]);

  const read =
    result?.path === path && result.renderedPage === renderedPage
      ? result.read
      : null;

  return {
    page: read ? (read.kind === "ready" ? read.page : emptyPage) : renderedPage,
    problem: read?.kind === "ready" ? null : (read?.kind ?? null),
    retry: () => setRetry((previous) => previous + 1),
  };
}

function followsReview(row: ReviewPosition, selected: ReviewPosition): boolean {
  if (row.createdAt !== selected.createdAt)
    return row.createdAt < selected.createdAt;
  if (row.kind !== selected.kind) return row.kind < selected.kind;

  return row.id < selected.id;
}

function rowKey(row: ReviewItem) {
  return JSON.stringify([row.kind, row.id, row.version]);
}

function ReviewPreview({
  source,
  close,
  inline = false,
  next,
}: {
  source: ReviewSelector;
  close: () => void;
  inline?: boolean;
  next: (review: ReviewPosition) => ReviewNavigation | null;
}) {
  const t = useTranslations("inbox.reviews");
  const common = useTranslations("common");
  const router = useRouter();
  const invalidation = useWatchedReview(source);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [refreshingQueue, refreshQueue] = useTransition();
  const [command, setCommand] = useState<string | null>(null);
  const [showRevisions, setShowRevisions] = useState(false);
  const [failure, setFailure] = useState<
    "conflict" | "unavailable" | "retryable" | null
  >(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pageContent = useRef<HTMLDivElement>(null);
  const firstPage = useMemo<ReviewPageRequest>(
    () => ({
      invalidation,
      cursors: [],
      outcomeCursors: [],
    }),
    [invalidation],
  );
  const [pageRequest, setRequest] = useState(firstPage);
  const [result, setResult] = useState<{
    request: ReviewPageRequest;
    navigation: ReviewPageRequest;
    preview: ReviewDetail | DetailFailure;
  } | null>(null);
  const retryPending =
    result?.navigation === pageRequest && result.preview === "retryable";
  const request = retryPending
    ? result.request
    : pageRequest.invalidation === invalidation
      ? pageRequest
      : firstPage;
  const preview = result?.request === request ? result.preview : null;
  const cursor = request.cursors.at(-1);
  const outcomeCursor = request.outcomeCursors.at(-1);
  const detail = typeof preview === "object" ? preview : null;
  const nextCursor = detail?.nextCursor;
  const { kind, id } = source;
  const path = `/api/inbox/reviews/${kind}/${encodeURIComponent(id)}`;

  useEffect(() => {
    if (inline) heading.current?.focus();
  }, [id, inline, kind]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      ...(cursor ? { cursor } : {}),
      ...(outcomeCursor ? { outcomeCursor } : {}),
    });
    const query = params.size ? `?${params}` : "";

    void fetch(`${path}${query}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) =>
        response.ok
          ? ((await response.json()) as ReviewDetail)
          : response.status === 409 || response.status >= 500
            ? ("retryable" as const)
            : ("unavailable" as const),
      )
      .then((data) => {
        if (!controller.signal.aborted)
          setResult({ request, navigation: pageRequest, preview: data });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setResult({ request, navigation: pageRequest, preview: "retryable" });
      });

    return () => controller.abort();
  }, [cursor, outcomeCursor, pageRequest, path, request]);

  function reload() {
    setFailure(null);
    setCommand(null);
    setRequest({ ...firstPage });
  }

  function navigatePage(nextPage: ReviewPageRequest): void {
    // A boundary can remove the activated button on either pager.
    pageContent.current?.focus({ preventScroll: true });
    setRequest(nextPage);
  }

  async function send(body: string) {
    if (submitting) return;
    setSubmitting(true);
    setCommand(body);
    setFailure(null);

    try {
      const response = await fetch(`${path}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

      if (!response.ok) {
        const problem =
          response.status === 409
            ? "conflict"
            : response.status >= 500
              ? "retryable"
              : "unavailable";

        setFailure(problem);
        if (problem !== "retryable") setCommand(null);

        return;
      }

      const receipt = (await response.json()) as ReviewReceipt;

      setReceiptId(receipt.receiptId);
      setCommand(null);
      setReason("");
      setRequest({ ...firstPage });
      refreshQueue(() => router.refresh());
    } catch {
      setFailure("retryable");
    } finally {
      setSubmitting(false);
    }
  }

  function decide(decision: "accept" | "reject") {
    if (!detail?.allowed.includes(decision)) return;
    const trimmed = reason.trim();

    if ((kind === "knowledge" || decision === "reject") && !trimmed) return;
    void send(
      JSON.stringify({
        expectedVersion: detail.version,
        decision,
        requestKey: crypto.randomUUID(),
        ...(trimmed && { reason: trimmed }),
      }),
    );
  }

  const title = detail?.title ?? t("preview");
  const outcome = refreshingQueue ? null : detail?.outcome;
  const nextOutcomeCursor =
    outcome?.type === "applied_vault_operation"
      ? outcome.revisionsNextCursor
      : null;
  const nextReview = detail && outcome ? next(detail) : null;
  const pending = detail?.domainState === "pending" && receiptId === null;
  const actionsDisabled = submitting || command !== null || failure !== null;
  const body = (
    <div
      ref={pageContent}
      aria-label={t("preview")}
      className="space-y-3"
      role="group"
      tabIndex={-1}
    >
      {preview === null ? (
        <p role="status">{t("loading")}</p>
      ) : preview === "unavailable" ? (
        <p role="alert">{t("unavailable")}</p>
      ) : preview === "retryable" ? (
        <div role="alert">
          {t("readFailed")}{" "}
          <Button size="sm" variant="secondary" onPress={reload}>
            {common("retry")}
          </Button>
        </div>
      ) : detail ? (
        <ProposalReviewDetails key={cursor} proposal={detail} />
      ) : null}
      {nextCursor || cursor ? (
        <div className="flex flex-wrap items-center gap-2">
          <span aria-live="polite" className="text-sm text-mute">
            {t(detail && !nextCursor ? "previewLastPage" : "previewPage", {
              page: request.cursors.length + 1,
            })}
          </span>
          <CursorPager
            disabled={preview === null}
            labels={{
              ariaLabel: t("previewPages"),
              first: common("firstPage"),
              previous: t("previewPrevious"),
              next: t("previewNext"),
            }}
            onFirst={
              cursor
                ? () => navigatePage({ ...request, cursors: [] })
                : undefined
            }
            onNext={
              nextCursor
                ? () =>
                    navigatePage({
                      ...request,
                      cursors: [...request.cursors, nextCursor],
                    })
                : undefined
            }
            onPrev={
              cursor
                ? () =>
                    navigatePage({
                      ...request,
                      cursors: request.cursors.slice(0, -1),
                    })
                : undefined
            }
          />
        </div>
      ) : null}
      {pending && detail && detail.allowed.length ? (
        <div className="space-y-2">
          <TextField
            disabled={submitting || command !== null}
            label={t(
              kind === "knowledge" ? "requiredReason" : "decisionReason",
            )}
            maxLength={2000}
            value={reason}
            onChange={setReason}
          />
          <div className="flex flex-wrap gap-2">
            {detail.allowed.includes("accept") ? (
              <Button
                isDisabled={
                  actionsDisabled || (kind === "knowledge" && !reason.trim())
                }
                size="sm"
                onPress={() => decide("accept")}
              >
                {t("acceptReviewed")}
              </Button>
            ) : null}
            {detail.allowed.includes("reject") ? (
              <Button
                isDisabled={actionsDisabled || !reason.trim()}
                size="sm"
                variant="danger"
                onPress={() => decide("reject")}
              >
                {t("rejectReviewed")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {failure ? (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          {t(
            failure === "conflict"
              ? "outcome.conflict"
              : failure === "unavailable"
                ? "unavailable"
                : "refused",
          )}
          {failure === "retryable" && command ? (
            <Button
              isDisabled={submitting}
              size="sm"
              onPress={() => void send(command)}
            >
              {common("retry")}
            </Button>
          ) : failure === "conflict" ? (
            <Button size="sm" onPress={reload}>
              {t("reloadVersion")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {outcome ? (
        <div className="space-y-1" role="status">
          <p>
            {outcome.href ? (
              <Link className="underline" href={outcome.href}>
                {t(`outcomeLabel.${outcome.type}`)}
              </Link>
            ) : (
              t(`outcomeLabel.${outcome.type}`)
            )}
          </p>
          {outcome.type === "applied_vault_operation" &&
          (outcome.revisions?.length ||
            outcomeCursor ||
            outcome.revisionsNextCursor) ? (
            <details
              open={showRevisions}
              onToggle={(event) => setShowRevisions(event.currentTarget.open)}
            >
              <summary>
                {t("appliedRevisions", { count: outcome.revisionCount })}
              </summary>
              <ul className="list-inside list-disc break-all text-sm">
                {(outcome.revisions ?? []).map((revision) => (
                  <li key={revision.revisionId}>
                    {revision.href ? (
                      <Link className="underline" href={revision.href}>
                        {revision.path}
                      </Link>
                    ) : (
                      revision.path
                    )}
                  </li>
                ))}
              </ul>
              <CursorPager
                className="mt-2"
                labels={{
                  ariaLabel: t("resultPages"),
                  first: common("firstPage"),
                  previous: t("resultPrevious"),
                  next: t("resultNext"),
                }}
                onFirst={
                  outcomeCursor
                    ? () => navigatePage({ ...request, outcomeCursors: [] })
                    : undefined
                }
                onNext={
                  nextOutcomeCursor
                    ? () =>
                        navigatePage({
                          ...request,
                          outcomeCursors: [
                            ...request.outcomeCursors,
                            nextOutcomeCursor,
                          ],
                        })
                    : undefined
                }
                onPrev={
                  outcomeCursor
                    ? () =>
                        navigatePage({
                          ...request,
                          outcomeCursors: request.outcomeCursors.slice(0, -1),
                        })
                    : undefined
                }
              />
            </details>
          ) : null}
          {receiptId ? (
            <p className="break-all text-xs text-mute">
              {t("receipt", { id: receiptId })}
            </p>
          ) : null}
          {nextReview ? (
            <Link
              className={buttonRecipe({ variant: "secondary", size: "sm" })}
              href={nextReview.href}
            >
              {t(nextReview.label)}
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (inline)
    return (
      <section
        aria-label={title}
        className="min-w-0 space-y-3 rounded-xl border border-line bg-paper p-4"
      >
        <div className="flex items-start justify-between gap-3">
          <h3
            ref={heading}
            className="break-words text-lg font-semibold"
            tabIndex={-1}
          >
            {title}
          </h3>
          <Button size="sm" variant="secondary" onPress={close}>
            {t("close")}
          </Button>
        </div>
        {body}
      </section>
    );

  return (
    <ModalSurface
      isOpen
      busy={submitting}
      closeLabel={t("close")}
      size="md"
      title={title}
      onClose={close}
    >
      {body}
    </ModalSurface>
  );
}

export function ProposalReviews({
  page: renderedPage,
  filters,
  initial,
  ownerFilter,
  pageExpired = false,
  workspace = false,
}: {
  page: Page;
  filters: VisibleFilters;
  initial?: ReviewSelector;
  ownerFilter?: {
    label: string;
    options: readonly SelectOption[];
    value: string;
  };
  pageExpired?: boolean;
  workspace?: boolean;
}) {
  const t = useTranslations("inbox.reviews");
  const common = useTranslations("common");
  const router = useRouter();
  const [ownerPending, startOwnerChange] = useTransition();
  const knowledge = useTranslations("knowledge");
  const {
    page,
    problem: historyProblem,
    retry: retryHistory,
  } = useRefreshedHistory(renderedPage, pageExpired ? {} : filters);
  const [selected, setSelected] = useState<string[]>([]);
  const [modalSelection, setModalSelection] = useState<ReviewSelector | null>(
    initial ?? null,
  );
  const preview = workspace ? (initial ?? null) : modalSelection;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [submitted, setSubmitted] = useState<ReviewSubmission | null>(null);
  const [reason, setReason] = useState("");
  const [outcomes, setOutcomes] = useState<
    { title: string; status: Outcome }[]
  >([]);
  const lastReviewed = useRef<ReviewSelector | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!workspace) return;
    if (preview === null && lastReviewed.current !== null) {
      const opener = document.getElementById(
        reviewLinkId(lastReviewed.current),
      );

      (opener ?? listHeading.current)?.focus({ preventScroll: true });
    }
    lastReviewed.current = preview;
  }, [preview, workspace]);
  const chosen = useMemo(
    () => page.items.filter((row) => selected.includes(rowKey(row))),
    [page.items, selected],
  );
  const scoped = {
    ...(filters.agentId && { agentId: filters.agentId }),
    ...(ownerFilter?.value
      ? { owner: ownerFilter.value }
      : {
          ...(filters.projectId && { projectId: filters.projectId }),
          ...(filters.companyId && { companyId: filters.companyId }),
        }),
    ...(filters.view === "history" && { view: "history" }),
  };
  const href = (params: Record<string, string>) => {
    const base = workspace ? "/knowledge/reviews" : "/inbox";
    const qs = new URLSearchParams(params).toString();

    return qs ? `${base}?${qs}#knowledge-memory` : `${base}#knowledge-memory`;
  };
  const hasActiveFilters =
    Object.keys(scoped).length > 0 || Boolean(filters.kind);
  const listFilters = {
    ...scoped,
    ...(filters.kind && { kind: filters.kind }),
  };
  const selection = {
    ...listFilters,
    ...(filters.cursor && { cursor: filters.cursor }),
  };
  const itemLink = (row: ReviewSelector) =>
    href({ ...selection, proposalKind: row.kind, proposalId: row.id });

  function nextReview(review: ReviewPosition): ReviewNavigation | null {
    if (!workspace) return null;
    const next = page.items.find((row) => followsReview(row, review));

    if (next) return { href: itemLink(next), label: "nextReview" };
    const last = page.items.at(-1);

    return page.nextCursor &&
      last?.kind === review.kind &&
      last.id === review.id
      ? { href: href({ ...selection, cursor: page.nextCursor }), label: "next" }
      : null;
  }

  const needsReason = chosen.some(({ kind }) => kind === "knowledge");

  function enabled(action: "accept" | "reject") {
    return (
      !busy &&
      submitted === null &&
      (!(needsReason || action === "reject") || reason.trim().length > 0) &&
      chosen.length > 0 &&
      chosen.length <= 50 &&
      chosen.every((row) => row.allowed.includes(action))
    );
  }

  async function submit(batch: ReviewSubmission) {
    if (busy) return;
    setBusy(true);
    setFailure(false);
    setOutcomes([]);
    try {
      const response = await fetch("/api/inbox/reviews/decisions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: batch.body,
      });

      if (!response.ok) {
        setFailure(true);

        return;
      }
      const body = (await response.json()) as {
        results: { status: Outcome }[];
      };

      if (body.results.length !== batch.titles.length) {
        setFailure(true);

        return;
      }
      setOutcomes(
        body.results.map((result, index) => ({
          title: batch.titles[index]!,
          status: result.status,
        })),
      );
      setSubmitted(null);
      setSelected([]);
      setReason("");
      router.refresh();
    } catch {
      setFailure(true);
    } finally {
      setBusy(false);
    }
  }

  function decide(decision: "accept" | "reject") {
    if (!enabled(decision)) return;
    const trimmedReason = reason.trim();
    const items = chosen.map(({ kind, id, version }) => ({
      kind,
      id,
      expectedVersion: version,
      decision,
      requestKey: crypto.randomUUID(),
      ...(trimmedReason && { reason: trimmedReason }),
    }));
    const batch = {
      body: JSON.stringify({ items }),
      titles: chosen.map(({ title }) => title),
    };

    // A refresh can remove committed items before their response arrives.
    setSubmitted(batch);
    void submit(batch);
  }

  return (
    <section
      aria-label={t("title")}
      className="min-w-0 space-y-3"
      id="knowledge-memory"
    >
      <h2
        ref={listHeading}
        className="m-0 text-sm font-bold text-ink"
        tabIndex={-1}
      >
        {t("title")}
      </h2>
      {ownerFilter ? (
        <FilterBar
          ariaLabel={t("filter")}
          clearHref={href({})}
          clearLabel={t("clear")}
          hasActiveFilters={hasActiveFilters}
          isPending={ownerPending}
        >
          <SelectField
            label={ownerFilter.label}
            name="owner"
            options={ownerFilter.options}
            size="sm"
            value={ownerFilter.value}
            onChange={(owner) => {
              if (owner === ownerFilter.value) return;
              startOwnerChange(() =>
                router.replace(
                  href({
                    ...(owner && { owner }),
                    ...(filters.kind && { kind: filters.kind }),
                    ...(filters.view && { view: filters.view }),
                  }),
                  { scroll: false },
                ),
              );
            }}
          />
        </FilterBar>
      ) : null}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Tabs
          activeKey={filters.view === "history" ? "history" : "pending"}
          ariaLabel={t("reviewState")}
          items={[
            {
              href: href({ ...listFilters, view: "pending" }),
              key: "pending",
              label: t("pending"),
            },
            {
              href: href({ ...listFilters, view: "history" }),
              key: "history",
              label: t("history"),
            },
          ]}
          mode="nav"
          size="sm"
        />
        {historyProblem || pageExpired ? null : (
          <span aria-live="polite" className="text-mute">
            {t("reviewCount", { count: page.total })}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Tabs
          activeKey={filters.kind ?? "all"}
          ariaLabel={t("filter")}
          items={[
            {
              href: href(scoped),
              key: "all",
              label: t("all"),
            },
            ...kinds.map((kind) => ({
              href: href({ ...scoped, kind }),
              key: kind,
              label: t(`kind.${kind}`),
            })),
          ]}
          mode="nav"
          size="sm"
        />
        {!ownerFilter ? (
          <ClearFiltersButton
            active={hasActiveFilters}
            href={href({})}
            label={t("clear")}
            size="sm"
          />
        ) : null}
      </div>
      {historyProblem ? (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          {t(
            historyProblem === "retryable"
              ? "historyReadFailed"
              : "historyUnavailable",
          )}
          {historyProblem === "retryable" ? (
            <Button size="sm" variant="secondary" onPress={retryHistory}>
              {common("retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div
        className={
          workspace && preview
            ? "grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)]"
            : ""
        }
      >
        <div
          className={
            workspace && preview ? "hidden space-y-3 lg:block" : "space-y-3"
          }
        >
          {page.items.length ? (
            <>
              {filters.view !== "history" ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    isDisabled={!enabled("accept")}
                    size="sm"
                    variant="secondary"
                    onPress={() => decide("accept")}
                  >
                    {t("accept")}
                  </Button>
                  <Button
                    isDisabled={!enabled("reject")}
                    size="sm"
                    variant="secondary"
                    onPress={() => decide("reject")}
                  >
                    {t("reject")}
                  </Button>
                  <span className="text-sm text-mute">
                    {t("selected", { count: chosen.length })}
                  </span>
                </div>
              ) : null}
              {chosen.length ? (
                <TextField
                  disabled={busy || submitted !== null}
                  label={t(needsReason ? "requiredReason" : "decisionReason")}
                  maxLength={2000}
                  value={reason}
                  onChange={setReason}
                />
              ) : null}
              <ul className="m-0 list-none divide-y divide-line rounded-xl border border-line bg-paper p-0">
                {page.items.map((row) => {
                  const key = rowKey(row);

                  return (
                    <li
                      key={key}
                      className="flex flex-wrap items-center gap-3 p-3"
                    >
                      {row.allowed.length ? (
                        <CheckboxField
                          className="min-w-0"
                          disabled={busy || submitted !== null}
                          isSelected={selected.includes(key)}
                          labelClassName="min-w-0 break-all text-ink-2"
                          onChange={(checked) =>
                            setSelected((current) =>
                              checked
                                ? [...current, key]
                                : current.filter((value) => value !== key),
                            )
                          }
                        >
                          {row.title}
                        </CheckboxField>
                      ) : (
                        <span className="min-w-0 break-all">{row.title}</span>
                      )}
                      <span className="ml-auto text-xs text-mute">
                        {row.owner.kind === "company"
                          ? knowledge("company")
                          : row.owner.label}{" "}
                        · {t(`kind.${row.kind}`)}
                      </span>
                      {workspace ? (
                        <Link
                          aria-current={
                            preview?.kind === row.kind && preview.id === row.id
                              ? "page"
                              : undefined
                          }
                          className="underline"
                          href={itemLink(row)}
                          id={reviewLinkId(row)}
                          scroll={false}
                        >
                          {t("preview")}
                        </Link>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onPress={() =>
                            setModalSelection({ kind: row.kind, id: row.id })
                          }
                        >
                          {t("preview")}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : !historyProblem && !pageExpired ? (
            <p className="text-sm text-mute" role="status">
              {t(filters.view === "history" ? "emptyHistory" : "empty")}
            </p>
          ) : null}
          <CursorPager
            firstHref={
              filters.cursor || pageExpired ? href(listFilters) : undefined
            }
            labels={{
              ariaLabel: t("title"),
              first: common("firstPage"),
              next: t("next"),
              pageExpired: common("pageExpired"),
            }}
            nextHref={
              page.nextCursor
                ? href({ ...listFilters, cursor: page.nextCursor })
                : undefined
            }
            pageExpired={pageExpired}
          />
          {failure ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert">{t("refused")}</p>
              {submitted ? (
                <Button
                  isDisabled={busy}
                  size="sm"
                  variant="secondary"
                  onPress={() => void submit(submitted)}
                >
                  {common("retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {outcomes.length ? (
            <ul
              aria-label={t("results")}
              aria-live="polite"
              className="m-0 space-y-1 text-sm"
            >
              {outcomes.map((item, index) => (
                <li key={index}>
                  {item.title} · {t(`outcome.${item.status}`)}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        {preview ? (
          <ReviewPreview
            key={`${preview.kind}:${preview.id}`}
            close={() => {
              if (!workspace) setModalSelection(null);
              if (initial) router.replace(href(selection), { scroll: false });
            }}
            inline={workspace}
            next={nextReview}
            source={preview}
          />
        ) : null}
      </div>
    </section>
  );
}

function reviewLinkId({ id, kind }: ReviewSelector) {
  return `review-link-${kind}-${encodeURIComponent(id)}`;
}
