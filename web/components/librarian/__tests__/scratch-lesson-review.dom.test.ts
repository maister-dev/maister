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
