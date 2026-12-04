// @vitest-environment jsdom

import type { ScratchHeaderInfo } from "@/components/scratch/scratch-conversation";

import { createHash, webcrypto } from "node:crypto";

import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ResultPayload } from "../artifact-result-preview";
import { ChangesMediaReview } from "../changes-media-review";
import { ImageFeedbackPanel } from "../image-feedback-panel";
import { RunMediaGallery } from "../run-media-gallery";
import { WebPreviewGallery } from "../web-preview-gallery";

import { ScratchResultWorkspace } from "@/components/product-workspace/scratch-result-workspace";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/product-workspace/share-result", () => ({
  ShareResult: () => null,
}));
vi.mock("@/components/product-workspace/task-handoff", () => ({
  TaskHandoff: () => null,
}));
vi.mock("@/lib/product-workspace/actions", () => ({
  lookupPinnedArtifact: vi.fn(),
}));
vi.mock("@/lib/product-workspace/feedback-actions", () => ({
  submitProductFeedback: vi.fn(),
}));
vi.mock("@/components/scratch/scratch-conversation", () => ({
  ScratchConversation({
    onHeaderInfo,
  }: {
    onHeaderInfo?: (info: ScratchHeaderInfo) => void;
  }) {
    useEffect(
      () =>
        onHeaderInfo?.({
          status: "WaitingForUser",
          statusLabel: "Ready",
          context: null,
        }),
      [onHeaderInfo],
    );

    return null;
  },
}));
vi.mock("@/lib/theme", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const attachmentId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-000000000002";
const runId = "review-run";
const runUrl = `/api/runs/${runId}`;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function toggle(
  details: HTMLDetailsElement,
  open: boolean,
): Promise<void> {
  await act(async () => {
    const changed = new Promise<void>((resolve) =>
      details.addEventListener("toggle", () => resolve(), { once: true }),
    );

    details.open = open;
    await changed;
  });
}

function findButton(label: string): HTMLButtonElement {
  const button = [...host.querySelectorAll("button")].find(
    (item) => item.textContent === label,
  );

  if (!button) throw new Error(`Missing ${label} button`);

  return button;
}

function objectUrls(): void {
  const Url = class extends URL {
    static createObjectURL(): string {
      return "blob:http://localhost/review";
    }
    static revokeObjectURL(): void {}
  };

  vi.stubGlobal("URL", Url);
}

it("retains the loaded Run gallery while a nested media panel is toggled", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === `${runUrl}/attachments`)
        return Response.json({
          items: [{ attachmentId, name: "before.png", mediaType: "image/png" }],
          nextCursor: null,
        });
      if (url === `${runUrl}/web-previews`)
        return Response.json({
          items: [],
          nextCursor: null,
          interactiveAvailable: true,
        });
      throw new Error(`Unexpected request ${url}`);
    }),
  );
  await act(async () => root.render(createElement(RunMediaGallery, { runId })));
  await toggle(host.querySelector("details")!, true);
  expect(findButton("before.png")).toBeTruthy();
  await toggle(host.querySelector("details details")!, true);
  expect(findButton("before.png")).toBeTruthy();
});

it("lets a teammate inspect a shared Scratch image while only its owner can annotate", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url !== `${runUrl}/attachments`)
        throw new Error(`Unexpected request ${url}`);

      return Response.json({
        items: [{ attachmentId, name: "shared.png", mediaType: "image/png" }],
        nextCursor: null,
      });
    }),
  );
  const sharedScratch = {
    runId,
    canAct: true,
    isOwn: false,
    productPresentation: true,
    links: [],
    handoff: { projectSlug: "review", runId, tasks: [], discussion: null },
    children: null,
  };

  await act(async () =>
    root.render(createElement(ScratchResultWorkspace, sharedScratch)),
  );
  await toggle(host.querySelector("details")!, true);
  await act(async () => findButton("shared.png").click());
  expect(host.querySelector('img[alt="shared.png"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="actual"] details')).toBeNull();

  await act(async () =>
    root.render(
      createElement(ScratchResultWorkspace, { ...sharedScratch, isOwn: true }),
    ),
  );
  expect(host.querySelector('[aria-label="actual"] details')).not.toBeNull();
});

it("retains both Changes representations while a JSON tree branch is opened", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (value: string) => {
      const url = new URL(value, window.location.origin);
      const side = url.searchParams.get("side");

      return side
        ? Response.json({ document: { value: side } })
        : Response.json({
            workspaceId: "workspace",
            witness: "revision",
            before: "sample.json",
            after: "sample.json",
          });
    }),
  );
  await act(async () =>
    root.render(
      createElement(ChangesMediaReview, { runId, path: "sample.json" }),
    ),
  );
  await toggle(host.querySelector("details")!, true);
  // A default-open JSON root dispatches its own toggle upon mounting.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const branch = host.querySelector<HTMLDetailsElement>(
    'section[aria-label="beforeMedia"] details details',
  );

  expect(branch).not.toBeNull();
  await toggle(branch!, true);
  expect(branch!.isConnected).toBe(true);
  expect(
    host.querySelector('section[aria-label="afterMedia"] details'),
  ).not.toBeNull();
});

it.each([
  ["text/csv", 200, "table"],
  ["application/pdf", 200, 'img[alt^="Artifact"]'],
  ["application/octet-stream", 415, 'a[href$="/payload"]'],
] as const)(
  "dispatches %s from the Artifacts card to its supported review surface",
  async (mediaType, status, selector) => {
    objectUrls();
    const fetchArtifact = vi.fn(
      async (input: string | URL, init?: RequestInit) => {
        if (init?.method === "HEAD")
          return new Response(null, {
            status,
            headers: { "Content-Type": mediaType },
          });
        const url = new URL(input, window.location.origin);

        if (url.pathname.endsWith("/representation"))
          return mediaType === "application/pdf"
            ? new Response(new Uint8Array([1]), {
                headers: {
                  "Content-Type": "image/png",
                  "X-Maister-Preview-Page-Count": "2",
                },
              })
            : new Response("tier,items\nregular,3", {
                headers: { "Content-Type": mediaType },
              });

        return new Response("original bytes");
      },
    );

    vi.stubGlobal("fetch", fetchArtifact);
    await act(async () =>
      root.render(
        createElement(ResultPayload, {
          runId,
          item: {
            artifactId: attachmentId,
            artifactKind: "generic_file",
            label: "Artifact",
            format: "generic",
          },
        }),
      ),
    );
    expect(host.querySelector(selector)).not.toBeNull();
    expect(
      fetchArtifact.mock.calls.some(([url]) =>
        String(url).includes("/payload?"),
      ),
    ).toBe(false);
  },
);

it("posts the image region shown after selecting a saved annotation", async () => {
  objectUrls();
  vi.stubGlobal("crypto", webcrypto);
  const rendition = new Uint8Array([1, 2, 3]);
  const digest = createHash("sha256").update(rendition).digest();

  vi.spyOn(webcrypto.subtle, "digest").mockResolvedValue(
    Uint8Array.from(digest).buffer,
  );
  const anchor = {
    kind: "image",
    attachmentId,
    generation: 1,
    sha256: "a".repeat(64),
    renditionSha256: digest.toString("hex"),
    region: { kind: "point", x: 0.12, y: 0.34 },
  };
  const fetchFeedback = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ ok: true });
    if (url.endsWith("/feedback"))
      return Response.json({
        items: [{ id: "old", body: "Previous comment", anchor }],
      });
    if (url.endsWith("/preview"))
      return new Response(rendition, {
        headers: { "Content-Type": "image/png" },
      });

    return Response.json({
      generation: 1,
      representations: [{ kind: "original", sha256: anchor.sha256 }],
    });
  });

  vi.stubGlobal("fetch", fetchFeedback);
  await act(async () =>
    root.render(
      createElement(ImageFeedbackPanel, {
        sourceRunId: runId,
        attachmentId,
        name: "Screenshot",
        destination: { kind: "review", writable: true },
      }),
    ),
  );
  await toggle(host.querySelector("details")!, true);
  await act(async () => findButton("Previous comment").click());
  expect(
    host.querySelector<HTMLElement>(
      'button[aria-label="pick"] span[aria-hidden="true"]',
    )?.style.left,
  ).toBe("12%");
  await act(async () => {
    const note = host.querySelector("textarea")!;

    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(note, "New comment");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => findButton("submit").click());
  const sent = fetchFeedback.mock.calls.find(
    ([, init]) => init?.method === "POST",
  );

  expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({
    anchor,
    body: "New comment",
  });
});

it("keeps the same interactive report browsing context when its pane is reopened", async () => {
  const fetchReport = vi.fn(async (_: string, init?: RequestInit) =>
    init?.method === "POST"
      ? Response.json({
          id: sessionId,
          url: "https://reports.example/exchange",
        })
      : Response.json({
          items: [
            {
              id: attachmentId,
              label: "Interactive report",
              profile: "interactive",
            },
          ],
          nextCursor: null,
          interactiveAvailable: true,
        }),
  );

  vi.stubGlobal("fetch", fetchReport);
  await act(async () =>
    root.render(createElement(WebPreviewGallery, { runId })),
  );
  const details = host.querySelector("details")!;

  await toggle(details, true);
  await act(async () => findButton("open").click());
  const frame = host.querySelector('iframe[title="Interactive report"]');

  expect(frame).not.toBeNull();
  await toggle(details, false);
  await toggle(details, true);
  expect(host.querySelector('iframe[title="Interactive report"]')).toBe(frame);
  expect(
    fetchReport.mock.calls.filter(([, init]) => init?.method === "POST"),
  ).toHaveLength(1);
});
