// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BrainStatusStrip } from "@/components/brain/brain-status-strip";

const mockRefresh = vi.fn();
const mockFeedbackSuccess = vi.fn();
const mockFeedbackError = vi.fn();

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: mockRefresh }),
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
  Response.json({ jobIds: ["job-1"] }, { status: 202 }),
);

beforeEach(() => {
  mockRefresh.mockClear();
  mockFeedbackSuccess.mockClear();
  mockFeedbackError.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("displays Hybrid Vector + FTS status, record/chunk counts, and last indexed time without settings CTA", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(BrainStatusStrip, {
          status: {
            retrievalMode: "hybrid",
            indexedCount: 12,
            chunkCount: 45,
            lastIndexedAt: "2026-12-01T10:00:00.000Z",
            embeddingModel: "text-embedding-3-small",
            embeddingDimensions: 1536,
          },
          settingsHref: "/settings",
        }),
      ),
    );

    expect(host.textContent).toContain("statusStrip.modeHybrid");
    expect(host.textContent).toContain(
      'statusStrip.indexedRecords:{"count":12}',
    );
    expect(host.textContent).toContain(
      'statusStrip.indexedChunks:{"count":45}',
    );
    expect(host.querySelector("time")).not.toBeNull();
    expect(host.querySelector('a[href="/settings"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("displays Lexical-only mode with settings link and triggers Reindex now with router.refresh and feedback", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(BrainStatusStrip, {
          status: {
            retrievalMode: "lexical-only",
            indexedCount: 3,
            chunkCount: 8,
            lastIndexedAt: null,
            embeddingModel: null,
            embeddingDimensions: null,
          },
          projectSlug: "alpha-proj",
          settingsHref: "/settings/embeddings",
        }),
      ),
    );

    expect(host.textContent).toContain("statusStrip.modeLexical");
    expect(host.textContent).toContain("statusStrip.neverIndexed");
    expect(host.querySelector('a[href="/settings/embeddings"]')).not.toBeNull();

    const reindexBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="brain-status-reindex"]',
    )!;

    await act(async () => reindexBtn.click());

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/alpha-proj/brain/sources/reindex",
      expect.objectContaining({ method: "POST" }),
    );
    expect(mockRefresh).toHaveBeenCalledOnce();
    expect(mockFeedbackSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ message: "statusStrip.reindexStarted" }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ jobIds: [] }, { status: 202 }),
    );
    mockFeedbackSuccess.mockClear();
    await act(async () => reindexBtn.click());
    expect(mockFeedbackSuccess).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "statusStrip.noEnabledSources",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("branches reindex failures strictly on MaisterError.code", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { code: "UNAUTHORIZED", message: "raw hidden" },
      { status: 403 },
    ),
  );

  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(BrainStatusStrip, {
          status: {
            retrievalMode: "lexical-only",
            indexedCount: 0,
            lastIndexedAt: null,
          },
          projectSlug: "alpha-proj",
        }),
      ),
    );

    const reindexBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="brain-status-reindex"]',
    )!;

    await act(async () => reindexBtn.click());

    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockFeedbackError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "statusStrip.errorAccess" }),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "statusStrip.errorAccess",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
