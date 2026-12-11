// @vitest-environment jsdom

import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  InjectedMemoryDisclosure,
  type InjectedMemoryBlockView,
} from "@/components/brain/injected-memory-disclosure";

const mockPush = vi.fn();
const mockRefresh = vi.fn();
const mockFeedbackSuccess = vi.fn();
const mockFeedbackError = vi.fn();

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({
    success: mockFeedbackSuccess,
    error: mockFeedbackError,
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json(
    {
      snapshotId: "snap-1",
      itemKey: "project:owned:rec-1",
      action: "dismiss",
    },
    { status: 200 },
  ),
);

beforeEach(() => {
  mockPush.mockClear();
  mockRefresh.mockClear();
  mockFeedbackSuccess.mockClear();
  mockFeedbackError.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sampleBlock: InjectedMemoryBlockView = {
  snapshotId: "snap-1",
  surface: "librarian",
  nodeAttemptId: null,
  retrievalMode: "hybrid",
  totalFacts: 4,
  renderedChars: 820,
  scopeCounts: {
    personal: 1,
    project: 1,
    company: 1,
    vault: 1,
  },
  items: [
    {
      itemKey: "personal:pm-1",
      scope: "personal",
      masked: false,
      title: "Personal preference",
      excerpt: "Always summarize diffs concisely.",
      statusBadge: "note",
      sourceHref: null,
      recordId: "pm-1",
      recordRevision: 1,
      canMarkStale: false,
      canEdit: false,
      canForget: true,
      canDismiss: true,
    },
    {
      itemKey: "project:owned:rec-1",
      scope: "project",
      masked: false,
      title: "PgBouncer limit",
      excerpt: "Keep pool size under 40 connections.",
      statusBadge: "verified",
      sourceHref: "/knowledge/rec-1",
      recordId: "rec-1",
      recordRevision: 2,
      canMarkStale: true,
      canEdit: true,
      canForget: false,
      canDismiss: true,
    },
    {
      itemKey: "company:owned:rec-secret",
      scope: "company",
      masked: true,
      maskReason: "company_access_revoked",
      canMarkStale: false,
      canEdit: false,
      canForget: false,
      canDismiss: false,
    },
    {
      itemKey: "vault:v1:n1",
      scope: "vault",
      masked: false,
      title: "/memories/rules.md",
      excerpt: "Do not skip migrations.",
      statusBadge: "note",
      sourceHref: "/knowledge/memory?locationId=project%3Al1",
      recordId: "n1",
      recordRevision: null,
      canMarkStale: false,
      canEdit: false,
      canForget: false,
      canDismiss: false,
    },
  ],
};

it("exposes a descriptive toggle and supports Enter and Space", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(InjectedMemoryDisclosure, { block: sampleBlock }),
      ),
    );

    const toggle = host.querySelector<HTMLButtonElement>(
      "button[aria-expanded]",
    );

    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(toggle!.textContent).toContain('disclosure.headerLabel:{"count":4}');
    expect(toggle!.getAttribute("aria-label")).toBeNull();
    expect(toggle!.textContent).toContain("disclosure.modeHybrid");
    expect(toggle!.textContent).toContain("disclosure.scope.personal");
    expect(toggle!.textContent).toContain("disclosure.scope.project");
    expect(toggle!.textContent).toContain("disclosure.scope.company");
    expect(toggle!.textContent).toContain("disclosure.scope.vault");

    await act(async () => {
      toggle!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("PgBouncer limit");

    await act(async () => {
      toggle!.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true }),
      );
    });
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("PgBouncer limit");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("renders masked items with zero leaked details and triggers permission-gated Mark stale, Edit, Forget, and Dismiss callbacks", async () => {
  const onMarkStale = vi.fn();
  const onEdit = vi.fn();
  const onForget = vi.fn();
  const onDismiss = vi.fn();

  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(InjectedMemoryDisclosure, {
          block: sampleBlock,
          defaultExpanded: true,
          onMarkStale,
          onEdit,
          onForget,
          onDismiss,
        }),
      ),
    );

    const maskedRow = host.querySelector<HTMLElement>('[data-masked="true"]');

    expect(maskedRow).not.toBeNull();
    expect(maskedRow!.textContent).toContain("disclosure.maskedTitle");
    expect(maskedRow!.textContent).toContain(
      "disclosure.maskReason.company_access_revoked",
    );
    expect(maskedRow!.querySelectorAll("button, a")).toHaveLength(0);

    const projectRow = host.querySelector<HTMLElement>(
      '[data-item-key="project:owned:rec-1"]',
    )!;

    expect(
      projectRow.querySelector('a[href="/knowledge/rec-1"]'),
    ).not.toBeNull();
    expect(projectRow.textContent).toContain("disclosure.badge.verified");

    const markStaleBtn = projectRow.querySelector<HTMLButtonElement>(
      '[data-action="mark-stale"]',
    )!;
    const editBtn = projectRow.querySelector<HTMLButtonElement>(
      '[data-action="edit"]',
    )!;
    const dismissBtn = projectRow.querySelector<HTMLButtonElement>(
      '[data-action="dismiss"]',
    )!;

    expect(projectRow.querySelector('[data-action="forget"]')).toBeNull();

    await act(async () => markStaleBtn.click());
    expect(onMarkStale).toHaveBeenCalledWith(
      expect.objectContaining({ itemKey: "project:owned:rec-1" }),
    );

    await act(async () => editBtn.click());
    expect(onEdit).toHaveBeenCalledWith(
      expect.objectContaining({ itemKey: "project:owned:rec-1" }),
    );

    await act(async () => dismissBtn.click());
    expect(onDismiss).toHaveBeenCalledWith(
      expect.objectContaining({ itemKey: "project:owned:rec-1" }),
      "snap-1",
    );

    const personalRow = host.querySelector<HTMLElement>(
      '[data-item-key="personal:pm-1"]',
    )!;
    const forgetBtn = personalRow.querySelector<HTMLButtonElement>(
      '[data-action="forget"]',
    )!;

    expect(personalRow.querySelector('[data-action="mark-stale"]')).toBeNull();
    expect(personalRow.querySelector('[data-action="edit"]')).toBeNull();
    expect(forgetBtn.className).toContain("bg-danger-soft");
    expect(forgetBtn.className).toContain("text-danger");

    const personalActions = [
      ...personalRow.querySelectorAll<HTMLButtonElement>("[data-action]"),
    ].map((btn) => btn.getAttribute("data-action"));

    expect(personalActions).toEqual(["dismiss", "forget"]);

    await act(async () => forgetBtn.click());
    expect(onForget).not.toHaveBeenCalled();
    const forgetDialog = () =>
      document.querySelector<HTMLElement>(
        '[data-testid="memory-disclosure-confirm-forget"]',
      )!;

    await act(async () =>
      forgetDialog()
        .querySelector<HTMLButtonElement>('[data-action="cancel"]')!
        .click(),
    );
    expect(forgetDialog()).toBeNull();
    expect(onForget).not.toHaveBeenCalled();
    const scopeSummary = host.querySelector(
      "button[aria-expanded]",
    )!.textContent;

    await act(async () => forgetBtn.click());
    await act(async () =>
      forgetDialog()
        .querySelector<HTMLButtonElement>('[data-action="confirm"]')!
        .click(),
    );
    expect(onForget).toHaveBeenCalledWith(
      expect.objectContaining({ itemKey: "personal:pm-1" }),
    );
    expect(host.querySelector("button[aria-expanded]")!.textContent).toBe(
      scopeSummary,
    );
    const forgottenRow = [
      ...host.querySelectorAll('[data-masked="true"]'),
    ].find((row) =>
      row.textContent?.includes(
        "disclosure.maskReason.personal_memory_forgotten",
      ),
    );

    expect(forgottenRow).toBeDefined();
    expect(forgottenRow!.outerHTML).not.toMatch(
      /pm-1|Personal preference|Always summarize/,
    );
    expect(forgottenRow!.querySelector("button, a")).toBeNull();

    // Vault item has all curation flags false
    const vaultRow = host.querySelector<HTMLElement>(
      '[data-item-key="vault:v1:n1"]',
    )!;

    expect(vaultRow.querySelectorAll("button")).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("marks a revision stale in both open views and dismisses it only from the affected snapshot", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(
          Fragment,
          null,
          ...[
            sampleBlock,
            sampleBlock,
            { ...sampleBlock, snapshotId: "snap-2" },
          ].map((block, index) =>
            createElement(InjectedMemoryDisclosure, {
              key: index,
              block,
              defaultExpanded: true,
            }),
          ),
        ),
      ),
    );

    const projectRow = host.querySelector<HTMLElement>(
      '[data-item-key="project:owned:rec-1"]',
    )!;
    const dismissBtn = projectRow.querySelector<HTMLButtonElement>(
      '[data-action="dismiss"]',
    )!;

    await act(async () =>
      projectRow
        .querySelector<HTMLButtonElement>('[data-action="mark-stale"]')!
        .click(),
    );
    expect(host.textContent?.match(/disclosure\.badge\.stale/g)).toHaveLength(
      3,
    );
    expect(mockRefresh).not.toHaveBeenCalled();
    await act(async () => dismissBtn.click());

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/brain/snapshots/snap-1/feedback",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          itemKey: "project:owned:rec-1",
          action: "dismiss",
        }),
      }),
    );
    expect(mockFeedbackSuccess).toHaveBeenCalled();
    expect(
      host.querySelectorAll('[data-item-key="project:owned:rec-1"]'),
    ).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
