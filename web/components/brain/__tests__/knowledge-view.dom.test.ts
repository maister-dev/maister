// @vitest-environment jsdom

import type { KnowledgeRecordDto } from "@/lib/brain/knowledge-read-types";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockRefresh,
  mockPush,
  mockFeedbackSuccess,
  mockFeedbackError,
  mockResolveOwnerName,
} = vi.hoisted(() => ({
  mockRefresh: vi.fn(),
  mockPush: vi.fn(),
  mockFeedbackSuccess: vi.fn(),
  mockFeedbackError: vi.fn(),
  mockResolveOwnerName: vi.fn(async () => "Alpha Platform"),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
  getFormatter: async () => ({ dateTime: (d: Date) => d.toISOString() }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/knowledge",
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({
    success: mockFeedbackSuccess,
    error: mockFeedbackError,
  }),
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => ({}),
}));
vi.mock("@/lib/brain/knowledge-ui", () => ({
  resolveKnowledgeOwnerName: mockResolveOwnerName,
}));

import {
  HighlightedSnippet,
  KnowledgeHeader,
  KnowledgeOwner,
  KnowledgeStatusBadge,
} from "@/components/brain/knowledge-view";
import {
  KnowledgeRecordActions,
  PersonalMemoryTrigger,
} from "@/components/brain/knowledge-decision-controls";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const fetchMock = vi.fn(async () => Response.json({}, { status: 200 }));

beforeEach(() => {
  mockRefresh.mockClear();
  mockPush.mockClear();
  mockFeedbackSuccess.mockClear();
  mockFeedbackError.mockClear();
  mockResolveOwnerName.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("KnowledgeHeader, KnowledgeOwner, HighlightedSnippet & KnowledgeStatusBadge", () => {
  it("renders KnowledgeHeader with active aria-current='page' HeroUI tabs for Browse & Search, Reviews, and Agent Memory", async () => {
    const element = await KnowledgeHeader({ activeTab: "browse" });
    const html = renderToStaticMarkup(element);

    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/knowledge"');
    expect(html).toContain('href="/knowledge/reviews"');
    expect(html).toContain('href="/knowledge/memory"');
    expect(html).toContain("browseSearch");
    expect(html).toContain("reviewWorkspace");
    expect(html).toContain("agentMemory");
  });

  it("renders KnowledgeOwner with human-readable project/company name and never raw UUIDs", async () => {
    const projectHtml = renderToStaticMarkup(
      await KnowledgeOwner({
        owner: {
          kind: "project",
          projectId: "11111111-2222-3333-4444-555555555555",
        },
      }),
    );

    expect(projectHtml).toContain("Alpha Platform");
    expect(projectHtml).not.toContain("11111111-2222-3333-4444-555555555555");

    const companyHtml = renderToStaticMarkup(
      await KnowledgeOwner({
        owner: {
          kind: "company",
          companyId: "99999999-8888-7777-6666-555555555555",
        },
      }),
    );

    expect(companyHtml).toContain("company");
    expect(companyHtml).not.toContain("99999999-8888-7777-6666-555555555555");
  });

  it("renders HighlightedSnippet using safe <mark> tags without injecting raw HTML", () => {
    const html = renderToStaticMarkup(
      createElement(HighlightedSnippet, {
        tokens: [
          { text: "Safe <script>alert(1)</script> ", match: false },
          { text: "PgBouncer", match: true },
          { text: " settings", match: false },
        ],
      }),
    );

    expect(html).toContain("<mark");
    expect(html).toContain(">PgBouncer</mark>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders plain-language KnowledgeStatusBadge variants", () => {
    for (const status of ["note", "active", "verified", "stale"] as const) {
      const html = renderToStaticMarkup(
        createElement(KnowledgeStatusBadge, {
          status,
          label: `badge.${status}`,
        }),
      );

      expect(html).toContain(`badge.${status}`);
    }
  });
});

describe("KnowledgeRecordActions & PersonalMemoryTrigger", () => {
  const sampleRecord: KnowledgeRecordDto = {
    id: "rec-42",
    owner: { kind: "project", projectId: "proj-1" },
    revision: 2,
    title: "PgBouncer pooling",
    assertion: "Keep pool size bounded.",
    assertionTruncated: false,
    kind: "lesson",
    basis: "observed",
    lifecycle: "active",
    visibility: "owner_grants",
    evidence: [],
    missingEvidence: [],
    confirmation: {
      state: "confirmed",
      decisionId: "dec-1",
      policyVersion: 1,
      confirmer: null,
      witnessIds: [],
    },
    attribution: {
      kind: "user",
      id: "u-1",
      runId: null,
      attemptId: null,
    },
    freshness: {
      state: "current",
      applicability: "known",
      observedAt: "2026-12-01T00:00:00.000Z",
      sourceAt: null,
      capturedAt: "2026-12-01T00:00:00.000Z",
    },
    limitations: [],
    diagnostics: [],
    conflict: {
      state: "none_known",
      accessibleRecordIds: [],
      incomplete: false,
    },
    updatedAt: "2026-12-01T00:00:00.000Z",
  };

  it("opens DirectKnowledgeEditor on Edit and posts POST /api/knowledge/[recordId]/freshness on Mark stale", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          ...sampleRecord,
          freshness: { ...sampleRecord.freshness, state: "stale" },
        },
        { status: 200 },
      ),
    );

    const host = document.createElement("div");
    const root = createRoot(host);

    document.body.append(host);
    try {
      await act(async () =>
        root.render(
          createElement(KnowledgeRecordActions, {
            record: sampleRecord,
            canEdit: true,
            canToggleFreshness: true,
          }),
        ),
      );

      const editBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="record-edit-btn"]',
      )!;

      expect(editBtn).not.toBeNull();
      await act(async () => editBtn.click());
      expect(
        document.querySelector('[data-testid="direct-knowledge-editor"]'),
      ).not.toBeNull();

      const markStaleBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="record-mark-stale-btn"]',
      )!;

      expect(markStaleBtn).not.toBeNull();
      await act(async () => markStaleBtn.click());

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/knowledge/rec-42/freshness",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"state":"stale"'),
        }),
      );
      expect(mockRefresh).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders Open Personal Memory button opening LibrarianMemoryDialog", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ items: [], memoryEnabledNextSegment: true }),
    );
    const host = document.createElement("div");
    const root = createRoot(host);

    document.body.append(host);
    try {
      await act(async () => root.render(createElement(PersonalMemoryTrigger)));

      const openBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="open-personal-memory"]',
      )!;

      expect(openBtn).not.toBeNull();
      await act(async () => openBtn.click());
      expect(
        document.querySelector('[data-testid="librarian-memory-dialog"]'),
      ).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
