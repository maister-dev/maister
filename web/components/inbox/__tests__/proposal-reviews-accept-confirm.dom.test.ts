// @vitest-environment jsdom

import type { ComponentProps } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { refresh, feedbackSuccess, feedbackError } = vi.hoisted(() => ({
  refresh: vi.fn(),
  feedbackSuccess: vi.fn(),
  feedbackError: vi.fn(),
}));

const translate = (key: string, values?: { count?: number }): string =>
  values?.count !== undefined ? `${key}:${values.count}` : key;
const formatter = { dateTime: (date: Date) => date.toISOString() };
const router = { refresh, replace: vi.fn() };

vi.mock("next-intl", () => ({
  useTranslations: () => translate,
  useFormatter: () => formatter,
}));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: feedbackSuccess, error: feedbackError }),
}));

import { KnowledgeProposalDecisionBar } from "@/components/brain/knowledge-proposal-decision-bar";
import { ProposalReviews } from "@/components/inbox/proposal-reviews";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function change(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;

  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const knowledgeItem = {
  kind: "knowledge",
  id: "kp-1",
  version: "1",
  title: "Use PgBouncer pooling",
  allowed: ["accept", "reject"],
  createdAt: "2026-12-01T10:00:00Z",
  owner: { kind: "project", id: "proj-1", label: "Alpha" },
  agentId: null,
  author: "agent-1",
  domainState: "pending",
  outcomeAvailable: false,
} satisfies ComponentProps<typeof ProposalReviews>["page"]["items"][number];

let container: HTMLDivElement;

beforeEach(() => {
  refresh.mockClear();
  feedbackSuccess.mockClear();
  feedbackError.mockClear();
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
});

it("renders primary Accept & Confirm and secondary Accept without confirming in ProposalReviews when canAcceptAndConfirm is true", async () => {
  const fetcher = vi
    .fn<(url: string, options?: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({
        ...knowledgeItem,
        summary: "Set max pool connections to 40.",
        sourceRevisionId: null,
        nextCursor: null,
        canAcceptAndConfirm: true,
        detail: {
          proposalRevision: 1,
          baseRevision: null,
          proposalHref: "/knowledge/proposals/kp-1",
          sourceHref: null,
        },
        decision: { by: null, at: null, reason: null, reviewedVersion: null },
        outcome: null,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        kind: "knowledge",
        id: "kp-1",
        reviewedVersion: "1",
        domainState: "accepted",
        outcome: {
          type: "published_revision",
          recordId: "rec-1",
          revision: 1,
          href: "/knowledge/rec-1",
        },
        confirmationId: "conf-1",
        confirmationStatus: "confirmed",
        receiptId: "receipt-1",
        replayed: false,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...knowledgeItem,
        domainState: "accepted",
        allowed: [],
        summary: "Set max pool connections to 40.",
        sourceRevisionId: null,
        nextCursor: null,
        canAcceptAndConfirm: false,
        detail: {
          proposalRevision: 2,
          baseRevision: null,
          proposalHref: "/knowledge/proposals/kp-1",
          sourceHref: null,
        },
        decision: {
          by: "user-1",
          at: "2026-12-01T10:05:00Z",
          reason: "Verified against docs",
          reviewedVersion: "1",
        },
        outcome: {
          type: "published_revision",
          recordId: "rec-1",
          revision: 1,
          href: "/knowledge/rec-1",
        },
      }),
    );

  vi.stubGlobal("fetch", fetcher);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        createElement(ProposalReviews, {
          page: { items: [knowledgeItem], nextCursor: null, total: 1 },
          filters: { kind: "knowledge" },
          initial: { kind: "knowledge", id: "kp-1" },
          workspace: true,
        }),
      );
    });

    const acceptConfirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="accept-and-confirm-btn"]',
    )!;
    const acceptOnlyBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="accept-without-confirming-btn"]',
    )!;
    const rejectBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="reject-btn"]',
    )!;

    expect(acceptConfirmBtn).not.toBeNull();
    expect(acceptOnlyBtn).not.toBeNull();
    expect(rejectBtn).not.toBeNull();
    expect(rejectBtn.className).toContain("bg-danger-soft");

    const reasonInput = container.querySelector<HTMLInputElement>(
      'input[name="decisionReason"]',
    )!;

    change(reasonInput, "Verified against docs");

    await act(async () => acceptConfirmBtn.click());
    const decisionCall = fetcher.mock.calls.find(([url]) =>
      url.endsWith("/decision"),
    );

    expect(decisionCall).toBeDefined();
    expect(JSON.parse(String(decisionCall![1]?.body))).toMatchObject({
      expectedVersion: "1",
      decision: "accept",
      acceptAndConfirm: true,
      reason: "Verified against docs",
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("omits Accept & Confirm when canAcceptAndConfirm is false and submits standalone /api/knowledge/proposals/[id]/decision", async () => {
  const fetcher = vi.fn(async () =>
    Response.json({
      id: "kp-2",
      revision: 2,
      status: "accepted",
      duplicate: false,
    }),
  );

  vi.stubGlobal("fetch", fetcher);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        createElement(KnowledgeProposalDecisionBar, {
          canAccept: true,
          canReject: true,
          canAcceptAndConfirm: false,
          requireReasonForAccept: true,
          standalone: {
            proposalId: "kp-2",
            expectedRevision: 1,
          },
        }),
      );
    });

    expect(
      container.querySelector('[data-testid="accept-and-confirm-btn"]'),
    ).toBeNull();
    const acceptBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="accept-btn"]',
    )!;
    const rejectBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="reject-btn"]',
    )!;

    expect(acceptBtn).not.toBeNull();
    expect(rejectBtn).not.toBeNull();

    const reasonInput = container.querySelector<HTMLInputElement>(
      'input[name="decisionReason"]',
    )!;

    change(reasonInput, "Looks accurate");
    await act(async () => acceptBtn.click());

    expect(fetcher).toHaveBeenCalledWith(
      "/api/knowledge/proposals/kp-2/decision",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"expectedRevision":1'),
      }),
    );
    expect(refresh).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
