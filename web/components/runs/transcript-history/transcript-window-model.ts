import type { TranscriptPage } from "@/lib/runs/transcript-page";

export class TranscriptReadFailure extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}

export type Direction = "earlier" | "later";
export type ContiguousEarlier = { boundaryId: string; page: TranscriptPage };
export type History = {
  pages: TranscriptPage[];
  newerAvailable: boolean;
  liveUpdate?: boolean;
};
export type ReadError = {
  failure: TranscriptReadFailure;
  direction: Direction | "refresh" | "latest";
};
export type ScrollAnchor = {
  id: string;
  top: number;
  scroller: HTMLElement;
  scrollTop?: number;
};
export type ReadingPosition = Pick<ScrollAnchor, "id" | "top">;
export type HistoryNotice =
  "attemptChanged" | "historyBound" | "messageUnavailable";

export const MAX_PAGES = 5;
export const MAX_RETAINED_RECORDS = MAX_PAGES * 100;
export const MAX_PORTION_BYTES = 380 * 1024;
export const MAX_RETAINED_BYTES = MAX_PAGES * MAX_PORTION_BYTES + 1024;
export const NEAR_EDGE_PX = 240;
export const BOTTOM_PX = 64;

const productReadingPositions = new Map<string, ReadingPosition>();

export function getProductReadingPosition(
  key: string,
): ReadingPosition | undefined {
  return productReadingPositions.get(key);
}

export function clearProductReadingPositions(): void {
  productReadingPositions.clear();
}

export function rememberProductReadingPosition(
  key: string,
  position: ReadingPosition | null,
): void {
  productReadingPositions.delete(key);
  if (!position) return;
  productReadingPositions.set(key, position);
  if (productReadingPositions.size > 20) {
    const oldest = productReadingPositions.keys().next().value;

    if (oldest !== undefined) productReadingPositions.delete(oldest);
  }
}

export async function fetchTranscriptPage(
  runId: string,
  nodeId: string | null,
  query: URLSearchParams,
  signal: AbortSignal,
  scope?: "run",
): Promise<TranscriptPage> {
  const params = new URLSearchParams(query);

  if (nodeId) params.set("node", nodeId);
  params.set("limit", "100");
  if (scope) params.set("scope", scope);
  const response = await fetch(
    `/api/runs/${encodeURIComponent(runId)}/transcript?${params}`,
    { signal },
  );

  if (!response.ok) {
    const body: { reason?: string } = await response.json();

    throw new TranscriptReadFailure(
      response.status,
      body.reason ?? "read_failed",
    );
  }

  return response.json() as Promise<TranscriptPage>;
}

export function retainedQuery(page: TranscriptPage): URLSearchParams | null {
  return page.window.before && page.window.after
    ? new URLSearchParams({
        windowBefore: page.window.before,
        windowAfter: page.window.after,
      })
    : null;
}

/** Refresh a contiguous observed range while retaining its unreturned prefix and suffix. */
export function mergeRefresh(
  page: TranscriptPage,
  refreshed: TranscriptPage,
): TranscriptPage {
  const updates = new Map(
    refreshed.messages.map((message) => [message.id, message]),
  );
  const indexes = new Map(
    page.messages.map((message, index) => [message.id, index]),
  );
  const matches = refreshed.messages.flatMap((message, freshIndex) => {
    const cachedIndex = indexes.get(message.id);

    return cachedIndex === undefined ? [] : [{ freshIndex, cachedIndex }];
  });
  const cachedIndexes = matches.map(({ cachedIndex }) => cachedIndex);
  const first = matches[0];
  const last = matches.at(-1);
  const messages =
    first && last
      ? [
          ...page.messages.slice(0, Math.min(...cachedIndexes)),
          ...refreshed.messages,
          ...page.messages.slice(Math.max(...cachedIndexes) + 1),
        ].map((message) => updates.get(message.id) ?? message)
      : page.messages;
  const sameFirst = messages[0]?.id === refreshed.messages[0]?.id;
  const sameLast = messages.at(-1)?.id === refreshed.messages.at(-1)?.id;

  return {
    ...page,
    usage: refreshed.usage,
    context: refreshed.context,
    projection: refreshed.projection,
    messages,
    beforeCursor: sameFirst ? refreshed.beforeCursor : page.beforeCursor,
    hasEarlier: sameFirst ? refreshed.hasEarlier : page.hasEarlier,
    afterCursor: sameLast ? refreshed.afterCursor : page.afterCursor,
    hasLater: sameLast ? refreshed.hasLater : page.hasLater,
    window: {
      before: sameFirst ? refreshed.window.before : page.window.before,
      after: sameLast ? refreshed.window.after : page.window.after,
    },
  };
}

/** Consolidate overlapping windows so late records between wire portions stay visible. */
export function mergeRefreshedWindows(
  pages: TranscriptPage[],
  refreshed: TranscriptPage,
): TranscriptPage[] {
  const refreshedIds = new Set(refreshed.messages.map((message) => message.id));
  const overlapping = pages.flatMap((page, index) =>
    page.messages.some((message) => refreshedIds.has(message.id))
      ? [index]
      : [],
  );

  if (!overlapping.length) return pages;
  const start = Math.min(...overlapping);
  const finish = Math.max(...overlapping);
  const first = pages[start];
  const last = pages[finish];

  if (!first || !last) return pages;
  const messages = new Map(
    pages
      .slice(start, finish + 1)
      .flatMap((page) =>
        page.messages.map((message) => [message.id, message] as const),
      ),
  );
  const combined: TranscriptPage = {
    ...last,
    messages: [...messages.values()],
    beforeCursor: first.beforeCursor,
    hasEarlier: first.hasEarlier,
    window: { before: first.window.before, after: last.window.after },
  };

  return [
    ...pages.slice(0, start),
    mergeRefresh(combined, refreshed),
    ...pages.slice(finish + 1),
  ];
}

export function retainedRecordCount(pages: TranscriptPage[]): number {
  return new Set(
    pages.flatMap((page) => page.messages.map((message) => message.id)),
  ).size;
}

/** Extend the existing tail before allocating another retained portion. */
export function appendPortion(
  pages: TranscriptPage[],
  appended: TranscriptPage,
): TranscriptPage[] {
  const last = pages.at(-1);

  if (!appended.messages.length) return pages;
  if (!last) return [appended];
  const byId = new Map(
    [...last.messages, ...appended.messages].map((message) => [
      message.id,
      message,
    ]),
  );
  const merged: TranscriptPage = {
    ...appended,
    messages: [...byId.values()],
    beforeCursor: last.beforeCursor,
    hasEarlier: last.hasEarlier,
    window: { before: last.window.before, after: appended.window.after },
  };

  return merged.messages.length <= 100 &&
    new TextEncoder().encode(JSON.stringify(merged)).byteLength <=
      MAX_PORTION_BYTES
    ? [...pages.slice(0, -1), merged]
    : [...pages, appended];
}

export function updateLastPage(
  pages: TranscriptPage[],
  updater: (last: TranscriptPage) => TranscriptPage,
): TranscriptPage[] {
  const last = pages.at(-1);

  if (!last) return pages;

  return [...pages.slice(0, -1), updater(last)];
}

export function dedupeTranscriptMessages(
  pages: TranscriptPage[],
): TranscriptPage["messages"] {
  const byId = new Map(
    pages.flatMap((page) =>
      page.messages.map((message) => [message.id, message] as const),
    ),
  );
  const seen = new Set<string>();
  const ordered: TranscriptPage["messages"] = [];

  for (const page of pages) {
    for (const message of page.messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      const latest = byId.get(message.id);

      if (latest) ordered.push(latest);
    }
  }

  return ordered;
}

export function findVisibleTranscriptMessageIds(
  host: HTMLElement | null,
  bounds: { top: number; bottom: number },
  inclusive = false,
): Set<string> {
  const visible = new Set<string>();

  for (const item of host?.querySelectorAll<HTMLElement>(
    "[data-transcript-message-id]",
  ) ?? []) {
    const rect = item.getBoundingClientRect();
    const inView = inclusive
      ? rect.bottom >= bounds.top && rect.top <= bounds.bottom
      : rect.bottom > bounds.top && rect.top < bounds.bottom;
    const id = item.dataset.transcriptMessageId;

    if (inView && id) visible.add(id);
  }

  return visible;
}

export function findFirstVisibleTranscriptMessageId(
  host: HTMLElement | null,
  bounds: { top: number; bottom: number },
): string | undefined {
  for (const item of host?.querySelectorAll<HTMLElement>(
    "[data-transcript-message-id]",
  ) ?? []) {
    const rect = item.getBoundingClientRect();

    if (rect.bottom > bounds.top && rect.top < bounds.bottom) {
      return item.dataset.transcriptMessageId;
    }
  }

  return undefined;
}
