"use client";

import type { ReactElement } from "react";
import type { LibrarianCardView } from "@/lib/librarian/read-models";
import type {
  HistoryCollection,
  HistoryItem,
  ActionHistoryPage,
  WorkAttention,
} from "@/lib/librarian/action-history";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";

type CardActions = {
  busyCardId: string | null;
  onDecide: (card: LibrarianCardView, decision: "accept" | "reject") => void;
};

function changedLines(
  before: string,
  after: string,
): { removed: string[]; added: string[] } {
  const previous = before.split("\n");
  const proposed = after.split("\n");
  const previousSet = new Set(previous);
  const proposedSet = new Set(proposed);

  return {
    removed: previous.filter((line) => !proposedSet.has(line)),
    added: proposed.filter((line) => !previousSet.has(line)),
  };
}

function formatProposedResponse(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => formatProposedResponse(item)).join(", ");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => `${key}: ${formatProposedResponse(entry)}`)
      .join("\n");
  }

  return String(value);
}

function StatementDiff({
  card,
}: {
  card: LibrarianCardView;
}): ReactElement | null {
  const t = useTranslations("librarian");

  if (card.currentPrompt === null || card.proposedPrompt === null) return null;
  const changed = changedLines(card.currentPrompt, card.proposedPrompt);

  return (
    <div
      className="mt-2 rounded-md border border-line bg-canvas p-2 font-mono text-[11px] leading-5"
      data-testid="librarian-statement-diff"
    >
      <p className="m-0 mb-1 text-mute">
        {t("statementDiff", { revision: card.targetRevision ?? "?" })}
      </p>
      {changed.removed.map((line, index) => (
        <p key={`removed-${index}`} className="m-0 break-words text-danger">
          − {line}
        </p>
      ))}
      {changed.added.map((line, index) => (
        <p key={`added-${index}`} className="m-0 break-words text-good">
          + {line}
        </p>
      ))}
      {changed.removed.length === 0 && changed.added.length === 0 ? (
        <p className="m-0 text-mute">{t("statementNoChange")}</p>
      ) : null}
    </div>
  );
}

function Card({
  card,
  busyCardId,
  onDecide,
}: CardActions & {
  card: LibrarianCardView;
}): ReactElement {
  const t = useTranslations("librarian");
  const pending = card.status === "pending";
  const actionLabel = t.has(`cardAction_${card.action}`)
    ? t(`cardAction_${card.action}`)
    : t("cardAction_unavailable");
  const destinationRevision = (
    card.payload.destination as { expectedRevision?: unknown } | undefined
  )?.expectedRevision;

  return (
    <li
      className="rounded-lg border border-line bg-paper p-3"
      data-testid={`librarian-card-${card.status}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <strong className="text-[12.5px]">{actionLabel}</strong>
        <span className="font-mono text-[11px] text-mute">
          {t(`cardStatus_${card.status}`)}
        </span>
      </div>
      {card.available && card.effectLink ? (
        <Link
          className="mt-2 inline-block text-sm underline"
          href={card.effectLink.href}
        >
          {t(
            card.effectLink.kind === "vault"
              ? "openAppliedMemory"
              : "openKnowledgeProposal",
          )}
        </Link>
      ) : null}
      {!card.available ? (
        <p className="m-0 mt-1 text-[11px] text-mute">
          {t("linkedUnavailable")}
        </p>
      ) : card.effectPreview !== undefined ? (
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-canvas p-2 text-xs">
          {card.effectPreview}
        </pre>
      ) : card.action === "task_files" && card.files ? (
        <div className="mt-2 space-y-1 break-words text-xs">
          <p>
            {t("cardFileAudience", {
              project: card.target.slug,
              count: Number(card.target.audience),
            })}
          </p>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap">
            {card.target.key && typeof destinationRevision === "number"
              ? t("cardFileTask", {
                  task: card.target.key,
                  revision: destinationRevision,
                }) + "\n"
              : null}
            {card.proposedPrompt}
          </pre>
          <ol>
            {card.files.map((file, index) => (
              <li key={index}>
                <bdi>{file.name}</bdi> · {file.mediaType} ·{" "}
                {t("cardFileBytes", { size: file.sizeBytes })}
              </li>
            ))}
          </ol>
          <p role="status">{t("cardFilePrivate")}</p>
        </div>
      ) : card.action === "statement_accept" ? (
        <StatementDiff card={card} />
      ) : card.action === "memory_suggest" ? (
        <p className="m-0 mt-2 rounded-md border border-line bg-canvas p-2 text-[12px]">
          {typeof (card.payload.memory as { content?: unknown } | undefined)
            ?.content === "string"
            ? (card.payload.memory as { content: string }).content
            : t("linkedUnavailable")}
        </p>
      ) : (
        <div className="mt-2 space-y-1 text-[12px]">
          {card.target.runId ? (
            <Link className="underline" href={`/runs/${card.target.runId}`}>
              {t("openRun")}
            </Link>
          ) : null}
          {card.hitlPrompt ? (
            <p className="m-0 whitespace-pre-wrap">{card.hitlPrompt}</p>
          ) : null}
          {card.action === "hitl_respond" ? (
            <p className="m-0 whitespace-pre-wrap break-words rounded-md bg-canvas p-2">
              {t("cardProposedResponse", {
                response: formatProposedResponse(card.payload.response),
              })}
            </p>
          ) : null}
          {card.action === "run_promote" ? (
            <p className="m-0 break-words">
              {t("cardPromoteDetails", {
                mode: t.has(`promotionMode_${String(card.payload.mode)}`)
                  ? t(`promotionMode_${String(card.payload.mode)}`)
                  : t("linkedUnavailable"),
                branch: card.runBranch ?? t("linkedUnavailable"),
                commit: String(card.payload.reviewedTargetCommit ?? ""),
              })}
            </p>
          ) : null}
          {card.action === "run_discard" ? (
            <p className="m-0 text-danger">{t("cardDiscardWarning")}</p>
          ) : null}
        </div>
      )}
      {pending ? (
        <p className="m-0 mt-2 text-[11px] text-mute">
          {t("cardExpiresAt", { date: "" }).trim()}{" "}
          <LocalTime iso={card.expiresAt} />
        </p>
      ) : null}
      {pending && card.available ? (
        <div className="mt-2 flex gap-2">
          <Button
            disabled={busyCardId !== null}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onDecide(card, "accept")}
          >
            {t(
              card.action === "run_discard"
                ? "cardConfirmDiscard"
                : "cardAccept",
            )}
          </Button>
          <Button
            disabled={busyCardId !== null}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onDecide(card, "reject")}
          >
            {t("cardReject")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export function LibrarianReceipt({
  item,
}: {
  item: HistoryItem;
}): ReactElement {
  const t = useTranslations("librarian");
  const operationKey = `operationKind_${item.kind}`;
  const cardKey = `cardAction_${item.kind}`;
  const relationKey = `history.kind.${item.kind}`;
  const statusKey = `operationStatus_${item.outcome}`;
  const cardStatusKey = `cardStatus_${item.outcome}`;
  const timestamp = item.settledAt ?? item.createdAt;

  return (
    <li
      className="min-w-0 rounded-md border border-line px-2 py-1.5 text-xs"
      data-testid="librarian-operation-receipt"
    >
      <div className="flex flex-wrap justify-between gap-x-2">
        <span className="font-semibold">
          {t.has(operationKey)
            ? t(operationKey)
            : t.has(cardKey)
              ? t(cardKey)
              : t.has(relationKey)
                ? t(relationKey)
                : t("history.unsupported")}
        </span>
        <span className="text-mute">
          {t.has(statusKey)
            ? t(statusKey)
            : t.has(cardStatusKey)
              ? t(cardStatusKey)
              : t("history.linked")}
        </span>
      </div>
      <LocalTime className="text-mute" iso={timestamp} />
      <ul className="flex flex-wrap gap-x-2 text-mute">
        {item.targets.map((target, index) => (
          <li key={index} className="min-w-0 break-words">
            {target.state === "visible" ? (
              <Link className="underline" href={target.href}>
                {target.label}
                {target.title ? ` · ${target.title}` : ""}
              </Link>
            ) : (
              t("linkedUnavailable")
            )}
          </li>
        ))}
      </ul>
    </li>
  );
}

export function LibrarianWork({
  currentWork,
  attention,
  generation,
  changeTick,
  busyCardId,
  onDecide,
}: CardActions & {
  currentWork: HistoryItem[];
  attention: WorkAttention;
  generation: number;
  changeTick: number;
}): ReactElement {
  const t = useTranslations("librarian.history");
  const [collection, setCollection] = useState<HistoryCollection | null>(null);
  const [page, setPage] = useState<ActionHistoryPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const container = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLElement>(null);
  const activeRead = useRef<AbortController | null>(null);
  const continuationRead = useRef<AbortController | null>(null);

  const close = useCallback((): void => {
    activeRead.current?.abort();
    setCollection(null);
    setPage(null);
    opener.current?.focus();
  }, []);

  useEffect(() => {
    if (!collection) return;
    const request = new AbortController();

    activeRead.current = request;
    void fetch(`/api/librarian/history/actions?collection=${collection}`, {
      signal: request.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Action history read failed");
        const result = (await response.json()) as ActionHistoryPage;

        if (request.signal.aborted) return;
        if (result.historyGeneration === generation) {
          setPage(result);
          setFailed(false);
        } else setFailed(true);
        setLoadingMore(false);
      })
      .catch(() => {
        if (!request.signal.aborted) {
          setFailed(true);
          setLoadingMore(false);
        }
      });

    return () => {
      request.abort();
      activeRead.current?.abort();
    };
  }, [collection, generation, changeTick]);

  useEffect(() => {
    if (collection) panel.current?.focus();
  }, [collection]);

  useEffect(() => {
    if (!collection) return;

    function onPointerDown(event: PointerEvent): void {
      if (
        event.target instanceof Node &&
        container.current &&
        !container.current.contains(event.target)
      ) {
        close();
      }
    }

    document.addEventListener("pointerdown", onPointerDown, true);

    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [collection, close]);

  function select(next: HistoryCollection): void {
    activeRead.current?.abort();
    setPage(null);
    setFailed(false);
    setLoadingMore(false);
    setCollection(next);
  }

  async function more(): Promise<void> {
    if (
      !collection ||
      !page?.nextCursor ||
      (continuationRead.current && !continuationRead.current.signal.aborted)
    )
      return;
    const request = new AbortController();
    const previous = page;
    const cursor = page.nextCursor;

    activeRead.current?.abort();
    activeRead.current = request;
    continuationRead.current = request;
    setLoadingMore(true);
    try {
      const response = await fetch(
        `/api/librarian/history/actions?collection=${collection}&cursor=${encodeURIComponent(cursor)}`,
        { signal: request.signal, cache: "no-store" },
      );

      if (!response.ok) throw new Error("Action history page read failed");
      const next = (await response.json()) as ActionHistoryPage;

      if (request.signal.aborted) return;
      if (next.historyGeneration !== generation) {
        setPage(null);
        setFailed(true);

        return;
      }
      setPage({ ...next, items: [...previous.items, ...next.items] });
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (continuationRead.current === request) continuationRead.current = null;
      if (!request.signal.aborted) setLoadingMore(false);
    }
  }

  const rows =
    page?.historyGeneration === generation
      ? page.items
      : collection === "attention"
        ? attention.items
        : [];

  return (
    <div
      ref={container}
      className="relative shrink-0 border-t border-line px-4 py-1.5"
      data-testid="librarian-linked-work"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <Button
          aria-expanded={collection === "actions" || collection === "tasks"}
          size="sm"
          type="button"
          variant="secondary"
          onClick={(event) => {
            if (event.currentTarget instanceof HTMLButtonElement)
              opener.current = event.currentTarget;
            if (collection === "actions" || collection === "tasks") {
              close();
            } else {
              select("actions");
            }
          }}
        >
          {t("title")}
        </Button>
        {attention.count > 0 ? (
          <Button
            aria-expanded={collection === "attention"}
            size="sm"
            type="button"
            variant="secondary"
            onClick={(event) => {
              if (event.currentTarget instanceof HTMLButtonElement)
                opener.current = event.currentTarget;
              if (collection === "attention") {
                close();
              } else {
                select("attention");
              }
            }}
          >
            {t("attention", { count: attention.count })}
          </Button>
        ) : null}
        {currentWork.length > 0 ? (
          <CurrentWorkMenu
            currentWork={currentWork}
            label={t("currentTasks", { count: currentWork.length })}
          />
        ) : null}
      </div>
      {collection ? (
        // Escape dismisses this dialog before the surrounding Librarian panel.
        // eslint-disable-next-line jsx-a11y-x/no-noninteractive-element-interactions
        <section
          ref={panel}
          aria-label={t(
            collection === "attention" ? "attentionTab" : collection,
          )}
          className="absolute inset-x-2 bottom-full z-20 flex max-h-[min(55dvh,440px)] min-w-0 flex-col rounded-lg border border-line bg-paper shadow-xl"
          data-testid="librarian-action-history"
          role="dialog"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-line p-2">
            <nav aria-label={t("title")} className="flex gap-2 text-xs">
              {(["actions", "tasks", "attention"] as const).map((option) => (
                <Button
                  key={option}
                  aria-pressed={collection === option}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => option !== collection && select(option)}
                >
                  {option === "attention" ? t("attentionTab") : t(option)}
                </Button>
              ))}
            </nav>
            <Button size="sm" type="button" variant="secondary" onClick={close}>
              {t("close")}
            </Button>
          </div>
          <div
            className="min-h-0 overflow-y-auto overscroll-contain p-2"
            // Keep an independent keyboard scroll target for receipts without links.
            // eslint-disable-next-line jsx-a11y-x/no-noninteractive-tabindex
            tabIndex={0}
          >
            {failed ? (
              <p className="text-xs text-danger" role="alert">
                {t("unavailable")}
              </p>
            ) : null}
            {rows.length > 0 ? (
              <ul className="grid gap-1">
                {rows.map((item) =>
                  item.confirmation ? (
                    <Card
                      key={`${item.sourceKind}:${item.id}`}
                      busyCardId={busyCardId}
                      card={item.confirmation}
                      onDecide={onDecide}
                    />
                  ) : (
                    <LibrarianReceipt
                      key={`${item.sourceKind}:${item.id}`}
                      item={item}
                    />
                  ),
                )}
              </ul>
            ) : (
              <p className="text-xs text-mute">
                {page ? t("empty") : failed ? null : t("loading")}
              </p>
            )}
            {page?.nextCursor ? (
              <Button
                className="mt-2"
                isPending={loadingMore}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void more()}
              >
                {t("more")}
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function CurrentWorkMenu({
  currentWork,
  label,
}: {
  currentWork: readonly HistoryItem[];
  label: string;
}): ReactElement {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape" && detailsRef.current?.open) {
        event.preventDefault();
        event.stopPropagation();
        detailsRef.current.open = false;
      }
    }

    function onPointerDown(event: PointerEvent): void {
      if (
        detailsRef.current?.open &&
        event.target instanceof Node &&
        !detailsRef.current.contains(event.target)
      ) {
        detailsRef.current.open = false;
      }
    }

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);

    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  return (
    <details ref={detailsRef} className="min-w-0">
      <summary className="cursor-pointer">{label}</summary>
      <ul className="absolute inset-x-3 bottom-full z-10 max-h-[30dvh] space-y-1 overflow-auto rounded border border-line bg-paper p-2 shadow-lg">
        {currentWork.map((item) => (
          <LibrarianReceipt key={item.id} item={item} />
        ))}
      </ul>
    </details>
  );
}
