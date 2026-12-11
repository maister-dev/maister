// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ScratchLessonReview } from "@/components/librarian/scratch-lesson-review";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("loads only the selected immutable revision and submits the base shown in the diff", async () => {
  const retained = Promise.withResolvers<Response>();
  const request = vi
    .fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockReturnValueOnce(retained.promise)
    .mockResolvedValueOnce(Response.json({ status: "accepted" }));
  const host = document.createElement("div");
  const root = createRoot(host);

  vi.stubGlobal("fetch", request);
  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(ScratchLessonReview, {
          id: "proposal",
          memory: { title: "Correction", content: "Updated instructions" },
          targetId: "retained",
          version: 4,
          pages: [
            { id: "retained", label: "Instructions", revision: 2 },
            { id: "other", label: "Other page", revision: 5 },
          ],
        }),
      ),
    );

    const publish = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "workspace.publishPersonalLesson",
    );

    expect(publish?.disabled).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "/api/librarian/memory/retained?revision=2",
      { signal: expect.any(AbortSignal) },
    );
    await act(async () =>
      retained.resolve(
        Response.json({
          itemId: "retained",
          revision: 2,
          title: "Instructions",
          content: "Retained instructions",
        }),
      ),
    );

    expect(host.querySelector("pre")?.textContent).toContain(
      "-Retained instructions",
    );
    expect(publish?.disabled).toBe(false);
    await act(async () => publish?.click());

    expect(
      JSON.parse(request.mock.calls[1]?.[1]?.body as string),
    ).toMatchObject({
      edits: {
        candidateVersion: 4,
        target: { kind: "personal", id: "retained", revision: 2 },
      },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("requires a fresh diff on the same page after an intervening edit", async () => {
  const fresh = Promise.withResolvers<Response>();
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        itemId: "page",
        revision: 2,
        title: "Instructions",
        content: "Original instruction",
      }),
    )
    .mockResolvedValueOnce(
      Response.json(
        { code: "CONFLICT", details: { reason: "stale_lesson_preview" } },
        { status: 409 },
      ),
    )
    .mockReturnValueOnce(fresh.promise)
    .mockResolvedValueOnce(Response.json({ status: "accepted" }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    );

  vi.stubGlobal("fetch", request);
  document.body.append(host);
  try {
    await act(async () =>
      root.render(
        createElement(ScratchLessonReview, {
          id: "proposal",
          memory: { title: "Correction", content: "Proposed instruction" },
          targetId: "page",
          version: 4,
          pages: [{ id: "page", label: "Instructions", revision: 2 }],
        }),
      ),
    );
    const accept = button("workspace.publishPersonalLesson");

    await act(async () => accept?.click());
    expect(accept?.disabled).toBe(true);
    const reload = button("workspace.reloadPersonalLessonTarget");

    expect(reload).toBeDefined();
    await act(async () => reload?.click());
    expect(accept?.disabled).toBe(true);
    expect(request.mock.calls[2]?.[0]).toBe("/api/librarian/memory/page");
    await act(async () =>
      fresh.resolve(
        Response.json({
          itemId: "page",
          revision: 3,
          title: "Renamed instructions",
          content: "Intervening instruction",
        }),
      ),
    );
    expect(host.querySelector("pre")?.textContent).toContain(
      "--- Renamed instructions",
    );
    expect(host.querySelector("pre")?.textContent).toContain(
      "-Intervening instruction",
    );
    expect(host.querySelector("pre")?.textContent).toContain(
      "+Proposed instruction",
    );
    expect(accept?.disabled).toBe(false);
    await act(async () => accept?.click());
    expect(
      JSON.parse(request.mock.calls[3]?.[1]?.body as string),
    ).toMatchObject({
      edits: {
        candidateVersion: 4,
        target: { kind: "personal", id: "page", revision: 3 },
      },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
