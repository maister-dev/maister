// @vitest-environment jsdom

import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  AttentionReviewProvider,
  useAttentionReviewWatch,
} from "@/components/attention/attention-review-watch";
import { ProposalReviews } from "@/components/inbox/proposal-reviews";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
const translate = (key: string, values?: { count?: number }): string =>
  key === "reviewCount" ? `${key}:${values?.count}` : key;
// next-intl and Next return stable objects across renders; fresh ones every
// call would re-fire effects that depend on them.
const formatter = { dateTime: (date: Date) => date.toISOString() };
const router = { refresh, replace: vi.fn() };

vi.mock("next-intl", () => ({
  useTranslations: () => translate,
  useFormatter: () => formatter,
}));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const first = {
  kind: "vault",
  id: "proposal-1",
  version: "1",
  title: "First proposal",
  allowed: ["accept"],
  createdAt: "2026-11-20T09:00:00Z",
  owner: { kind: "project", id: "fixture", label: "Fixture" },
  agentId: null,
  author: null,
  domainState: "pending",
  outcomeAvailable: false,
} satisfies ComponentProps<typeof ProposalReviews>["page"]["items"][number];
const second = { ...first, id: "proposal-2", title: "Second proposal" };

let container: HTMLDivElement;
let root: Root;

function render(
  items: ComponentProps<typeof ProposalReviews>["page"]["items"],
  initial?: ComponentProps<typeof ProposalReviews>["initial"],
  workspace?: boolean,
) {
  act(() => {
    root.render(
      createElement(ProposalReviews, {
        page: { items, nextCursor: null, total: items.length },
        filters: {},
        initial,
        workspace,
      }),
    );
  });
}

async function click(
  label: string,
  scope: ParentNode = container,
): Promise<void> {
  const button = [...scope.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );

  if (!button) throw new Error(`Missing button ${label}`);
  await act(async () => button.click());
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  refresh.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

it("K03 settles a deep-linked proposal outside the current page without selecting a batch row", async () => {
  const decision = {
    kind: "vault",
    id: second.id,
    reviewedVersion: second.version,
    domainState: "accepted",
    outcome: {
      type: "applied_vault_operation",
      operationId: "operation-2",
      href: null,
    },
    receiptId: "receipt-2",
    replayed: false,
  };
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({
        ...second,
        summary: "Exact off-page diff",
        detail: {
          operationId: "proposal-operation",
          changeCount: 1,
          vaultHref: null,
        },
        decision: { by: null, at: null, reason: null, reviewedVersion: null },
        nextCursor: null,
        outcome: null,
      }),
    )
    .mockResolvedValueOnce(Response.json(decision));
  let resolveDetail: (response: Response) => void = () => {};
  const readSettled = new Promise<Response>((resolve) => {
    resolveDetail = resolve;
  });

  fetcher.mockImplementationOnce(() => readSettled);
  vi.stubGlobal("fetch", fetcher);
  await act(async () => render([first], { kind: second.kind, id: second.id }));
  const accept = [
    ...document.querySelectorAll<HTMLButtonElement>("button"),
  ].find((button) => button.textContent === "acceptReviewed");

  expect(accept?.disabled).toBe(false);
  await act(async () => accept?.click());
  expect(document.body.textContent).not.toContain(
    "outcomeLabel.applied_vault_operation",
  );
  await act(async () =>
    resolveDetail(
      Response.json({
        ...second,
        summary: "Exact off-page diff",
        detail: {
          operationId: "proposal-operation",
          changeCount: 1,
          vaultHref: null,
        },
        decision: {
          by: "fixture",
          at: "2026-11-20T09:00:00Z",
          reason: null,
          reviewedVersion: "1",
        },
        allowed: [],
        domainState: "accepted",
        nextCursor: null,
        outcome: decision.outcome,
      }),
    ),
  );
  const [url, options] = fetcher.mock.calls[1]!;

  expect(url).toBe("/api/inbox/reviews/vault/proposal-2/decision");
  expect(JSON.parse(String(options.body))).toEqual({
    expectedVersion: "1",
    decision: "accept",
    requestKey: expect.any(String),
  });
  expect(document.body.textContent).toContain(
    "outcomeLabel.applied_vault_operation",
  );
});

it("K03 preserves the selected review boundary and shows the retained decision after the queue moves", async () => {
  const latest = {
    ...first,
    id: "proposal-4",
    createdAt: "2026-11-20T09:00:03.000000Z",
  };
  const reviewed = {
    ...first,
    id: "proposal-3",
    title: "Reviewed proposal",
    createdAt: "2026-11-20T09:00:02.000000Z",
    author: "note-author",
    domainState: "accepted",
    allowed: [],
    outcomeAvailable: true,
  };
  const reviewTime = "2026-11-20T10:00:00Z";
  const fetcher = vi.fn().mockResolvedValue(
    Response.json({
      ...reviewed,
      summary: "Exact reviewed diff",
      sourceRevisionId: "source-revision",
      detail: {
        operationId: "reviewed-operation",
        changeCount: 1,
        vaultHref: null,
      },
      decision: {
        by: "retained-reviewer",
        at: reviewTime,
        reason: "Checked the note",
        reviewedVersion: "1",
      },
      nextCursor: null,
      outcome: {
        type: "applied_vault_operation",
        operationId: "operation",
        href: null,
      },
    }),
  );

  vi.stubGlobal("fetch", fetcher);
  await act(async () =>
    render([latest, first], { kind: reviewed.kind, id: reviewed.id }, true),
  );

  const next = [...container.querySelectorAll("a")].find(
    (link) => link.textContent === "nextReview",
  );

  expect
    .soft(new URL(next!.href).searchParams.get("proposalId"))
    .toBe(first.id);
  expect.soft(container.textContent).toContain("note-author");
  expect.soft(container.textContent).toContain("source-revision");
  expect.soft(container.textContent).toContain("retained-reviewer");
  expect(container.querySelector("time")?.dateTime).toBe(reviewTime);
});

it("K10 keeps sibling pages and keyboard focus when paging applied revisions", async () => {
  const settled = {
    ...first,
    allowed: [],
    domainState: "accepted",
    summary: "Reviewed diff",
    sourceRevisionId: null,
    detail: {
      operationId: "reviewed-operation",
      changeCount: 21,
      vaultHref: null,
    },
    decision: { by: null, at: null, reason: null, reviewedVersion: "1" },
  };
  const continued = Promise.withResolvers<void>();
  const fetcher = vi.fn<
    (url: string, options: RequestInit) => Promise<Response>
  >(async (url) => {
    const params = new URL(url, "http://localhost").searchParams;
    const outcomeContinued = params.has("outcomeCursor");

    if (outcomeContinued) await continued.promise;

    return Response.json({
      ...settled,
      nextCursor: params.has("cursor") ? null : "preview-next",
      outcome: {
        type: "applied_vault_operation",
        operationId: "applied-operation",
        href: null,
        revisionCount: 21,
        revisions: [
          {
            path: outcomeContinued ? "/memories/last.md" : "/memories/first.md",
            href: null,
            revisionId: outcomeContinued ? "last" : "first",
          },
        ],
        revisionsNextCursor: outcomeContinued ? null : "outcome-next",
      },
    });
  });

  vi.stubGlobal("fetch", fetcher);
  await act(async () => render([], { kind: first.kind, id: first.id }, true));
  await click("previewNext");
  const nextOutcome = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "resultNext",
  );

  expect(nextOutcome).toBeDefined();
  act(() => nextOutcome?.focus());
  expect(document.activeElement).toBe(nextOutcome);
  await click("resultNext");
  const focusedPreview = document.activeElement;

  expect(container.contains(focusedPreview)).toBe(true);
  expect(focusedPreview?.getAttribute("aria-label")).toBe("preview");
  expect(container.textContent).toContain("loading");
  await act(async () => continued.resolve());
  expect(document.activeElement).toBe(focusedPreview);

  expect(fetcher).toHaveBeenLastCalledWith(
    "/api/inbox/reviews/vault/proposal-1?cursor=preview-next&outcomeCursor=outcome-next",
    expect.objectContaining({ cache: "no-store" }),
  );
  expect(container.textContent).toContain("/memories/last.md");
  const previewPager = container.querySelector('[aria-label="previewPages"]')!;

  await click("firstPage", previewPager);
  expect(fetcher).toHaveBeenLastCalledWith(
    "/api/inbox/reviews/vault/proposal-1?outcomeCursor=outcome-next",
    expect.objectContaining({ cache: "no-store" }),
  );
  expect(container.textContent).toContain("/memories/last.md");
  const outcomePager = container.querySelector('[aria-label="resultPages"]')!;

  await click("firstPage", outcomePager);
  expect(fetcher).toHaveBeenLastCalledWith(
    "/api/inbox/reviews/vault/proposal-1",
    expect.objectContaining({ cache: "no-store" }),
  );
  expect(container.textContent).toContain("/memories/first.md");
});

function InvalidateReview() {
  const invalidate = useAttentionReviewWatch()?.invalidate;

  return createElement("button", { onClick: invalidate }, "invalidate");
}

it("keeps the retry control visible when attention reconnects after a transient read failure", async () => {
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));

  vi.stubGlobal("fetch", fetcher);
  await act(async () =>
    root.render(
      createElement(
        AttentionReviewProvider,
        null,
        createElement(ProposalReviews, {
          page: { items: [first], nextCursor: null, total: 1 },
          filters: {},
          initial: { kind: first.kind, id: first.id },
          workspace: true,
        }),
        createElement(InvalidateReview),
      ),
    ),
  );
  await click("invalidate");
  expect(fetcher).toHaveBeenCalledOnce();
  await click("retry");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("unavailable");
});

it("refreshes the scoped History rows and total after selected review withdrawal", async () => {
  const withdrawn = {
    ...first,
    allowed: [],
    domainState: "accepted",
    outcomeAvailable: true,
  };
  const remaining = { ...withdrawn, id: second.id, title: second.title };
  const details = "/api/inbox/reviews/vault/proposal-1";
  const history = new URLSearchParams({
    view: "history",
    kind: "vault",
    projectId: "fixture",
    agentId: "reviewed-agent",
    cursor: "retained-page",
  });
  let closed = false;
  let delayPreviousPage = false;
  let previousPageSignal: AbortSignal | null | undefined;
  let releasePreviousPage: (response: Response) => void = () => {};
  const previousPage = new Promise<Response>((resolve) => {
    releasePreviousPage = resolve;
  });
  const followingPage = new URLSearchParams(history);

  followingPage.set("cursor", "different-page");
  const fetcher = vi.fn<
    (url: string, options: RequestInit) => Promise<Response>
  >(async (url, options) => {
    if (url === details)
      return closed
        ? new Response(null, { status: 404 })
        : Response.json({
            ...withdrawn,
            summary: "Protected prior detail",
            detail: {
              operationId: "reviewed-1",
              changeCount: 1,
              vaultHref: null,
            },
            decision: {
              by: null,
              at: null,
              reason: null,
              reviewedVersion: "1",
            },
            outcome: null,
            nextCursor: null,
          });
    if (url === `/api/inbox/reviews?${followingPage}`)
      return Response.json({ items: [], total: 0, nextCursor: null });
    expect(url).toBe(`/api/inbox/reviews?${history}`);
    if (delayPreviousPage) {
      previousPageSignal = options.signal;

      return previousPage;
    }

    return Response.json({
      items: [remaining],
      total: 6,
      nextCursor: "next-authorized-page",
    });
  });

  const renderHistory = (cursor: string) =>
    root.render(
      createElement(
        AttentionReviewProvider,
        null,
        createElement(ProposalReviews, {
          page: { items: [withdrawn], nextCursor: "stale-next-page", total: 7 },
          filters: {
            view: "history",
            kind: "vault",
            projectId: "fixture",
            agentId: "reviewed-agent",
            cursor,
          },
          initial: { kind: withdrawn.kind, id: withdrawn.id },
          workspace: true,
        }),
        createElement(InvalidateReview),
      ),
    );

  vi.stubGlobal("fetch", fetcher);
  await act(async () => renderHistory("retained-page"));
  expect(container.querySelector("li")?.textContent).toContain(withdrawn.title);
  expect(container.textContent).toContain("reviewCount:7");

  closed = true;
  await click("invalidate");

  expect(container.textContent).toContain("unavailable");
  expect(container.textContent).not.toContain("Protected prior detail");
  expect(container.textContent).not.toContain(withdrawn.title);
  expect(container.querySelector("li")?.textContent).toContain(remaining.title);
  expect(container.textContent).toContain("reviewCount:6");
  expect(
    container.querySelector('a[href*="next-authorized-page"]'),
  ).not.toBeNull();
  expect(refresh).not.toHaveBeenCalled();

  delayPreviousPage = true;
  await click("invalidate");
  await act(async () => renderHistory("different-page"));
  await act(async () =>
    releasePreviousPage(
      Response.json({ items: [remaining], total: 6, nextCursor: null }),
    ),
  );
  expect(previousPageSignal?.aborted).toBe(true);
  expect(container.textContent).not.toContain(remaining.title);
  expect(container.textContent).toContain("reviewCount:0");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("UT-UIB-08 provides the shared batch checkbox and uses the reason field inside a focus-restoring dialog", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        ...first,
        summary: "Proposed changes",
        detail: { operationId: "operation-1", changeCount: 1, vaultHref: null },
        decision: { by: null, at: null, reason: null, reviewedVersion: null },
        nextCursor: null,
        outcome: null,
      }),
    ),
  );
  render([first]);
  const checkbox = container.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  )!;
  const preview = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "preview",
  )!;

  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  expect(container.textContent).toContain("selected");
  await act(async () => {
    preview.focus();
    preview.click();
  });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const reason = dialog.querySelector<HTMLInputElement>("input")!;
  const heading = document.getElementById(
    dialog.getAttribute("aria-labelledby") ?? "",
  );

  expect(heading?.textContent).toBe(first.title);
  expect(checkbox.closest('[data-slot="checkbox"]')).not.toBeNull();
  act(() => reason.focus());
  expect(dialog.contains(document.activeElement)).toBe(true);
  await act(async () =>
    reason.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(preview);
  expect(checkbox.checked).toBe(true);
});

it("replays the same batch after partial settlement removes a selected row and the response is lost", async () => {
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockRejectedValueOnce(new TypeError("Response lost"))
    .mockResolvedValueOnce(
      Response.json({
        results: [
          { status: "applied", replayed: true, receiptId: "receipt-1" },
          { status: "applied", replayed: false, receiptId: "receipt-2" },
        ],
      }),
    );

  vi.stubGlobal("fetch", fetcher);
  render([first, second]);
  await act(async () => {
    for (const box of container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    ))
      box.click();
  });
  await click("accept");
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "refused",
  );
  const sent = fetcher.mock.calls[0]!;

  expect(JSON.parse(String(sent[1].body))).toEqual({
    items: [
      {
        kind: first.kind,
        id: first.id,
        expectedVersion: first.version,
        decision: "accept",
        requestKey: expect.any(String),
      },
      {
        kind: second.kind,
        id: second.id,
        expectedVersion: second.version,
        decision: "accept",
        requestKey: expect.any(String),
      },
    ],
  });

  render([second]);
  expect(
    container.querySelector<HTMLInputElement>('input[type="checkbox"]')
      ?.disabled,
  ).toBe(true);
  await click("retry");

  expect(fetcher.mock.calls).toEqual([sent, sent]);
  expect(container.querySelector('[aria-label="results"]')?.textContent).toBe(
    "First proposal · outcome.appliedSecond proposal · outcome.applied",
  );
  expect(refresh).toHaveBeenCalledOnce();
});

it("UIA-11 highlights active view/kind segments, shows Clear for kind-only filter (C5), and omits stray '?'", () => {
  const renderWith = (
    filters: ComponentProps<typeof ProposalReviews>["filters"],
    workspace: boolean,
  ) =>
    act(() => {
      root.render(
        createElement(ProposalReviews, {
          page: { items: [first], nextCursor: null, total: 1 },
          filters,
          workspace,
        }),
      );
    });
  const active = () =>
    [
      ...container.querySelectorAll<HTMLAnchorElement>(
        'a[aria-current="page"]',
      ),
    ].map((link) => [link.textContent, link.getAttribute("href")]);
  const clearLink = () =>
    [...container.querySelectorAll<HTMLAnchorElement>("a")].find(
      (a) => a.textContent === "clear",
    );

  // Unfiltered: no Clear affordance, and the "all" link carries no bare "?".
  renderWith({}, false);
  expect(active()).toEqual([
    ["pending", "/inbox?view=pending#knowledge-memory"],
    ["all", "/inbox#knowledge-memory"],
  ]);
  expect(clearLink()).toBeUndefined();

  // Kind-only filter (C5) is still a filter.
  renderWith({ kind: "knowledge" }, false);
  expect(active()).toEqual([
    ["pending", "/inbox?kind=knowledge&view=pending#knowledge-memory"],
    ["kind.knowledge", "/inbox?kind=knowledge#knowledge-memory"],
  ]);
  expect(clearLink()?.getAttribute("href")).toBe("/inbox#knowledge-memory");

  renderWith({ kind: "knowledge" }, true);
  expect(clearLink()?.getAttribute("href")).toBe(
    "/knowledge/reviews#knowledge-memory",
  );
});

it("C5 keeps First and Next on an empty continuable queue", () => {
  act(() => {
    root.render(
      createElement(ProposalReviews, {
        page: { items: [], nextCursor: "following", total: 21 },
        filters: { kind: "vault", companyId: "company", cursor: "current" },
      }),
    );
  });
  const links = [...container.querySelectorAll("a")];

  expect(
    links
      .find((link) => link.textContent === "firstPage")
      ?.getAttribute("href"),
  ).toBe("/inbox?companyId=company&kind=vault#knowledge-memory");
  expect(
    links.find((link) => link.textContent === "next")?.getAttribute("href"),
  ).toBe(
    "/inbox?companyId=company&kind=vault&cursor=following#knowledge-memory",
  );
});

it("UIA-11 History view keeps its scope in the kind links and highlights History", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [], total: 0, nextCursor: null })),
  );
  await act(async () => {
    root.render(
      createElement(ProposalReviews, {
        page: { items: [], nextCursor: null, total: 0 },
        filters: { view: "history" },
        workspace: false,
      }),
    );
  });

  expect(
    [
      ...container.querySelectorAll<HTMLAnchorElement>(
        'a[aria-current="page"]',
      ),
    ].map((link) => [link.textContent, link.getAttribute("href")]),
  ).toEqual([
    ["history", "/inbox?view=history#knowledge-memory"],
    ["all", "/inbox?view=history#knowledge-memory"],
  ]);
});
