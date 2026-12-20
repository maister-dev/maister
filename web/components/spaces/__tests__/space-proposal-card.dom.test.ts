// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const routerRefresh = vi.fn();
const routerPush = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routerRefresh, push: routerPush }),
}));
vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { SpaceProposalCard } from "@/components/spaces/space-proposal-card";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  routerRefresh.mockReset();
  routerPush.mockReset();
  vi.unstubAllGlobals();
});

function sampleProposal(revision = 1) {
  return {
    proposalId: "prop-1",
    spaceId: "space-1",
    revision,
    status: "draft",
    canConfirm: true,
    title: "Cross-project rollout",
    outcomeSummary: "Coordinate API & UI",
    contextEpoch: "ep-1",
    payloadDigest: "sha256:abc",
    linkedInitiative: null,
    criteria: [{ criterionId: "c-1", summary: "API green" }],
    items: [
      {
        itemId: "item-1",
        projectId: "secret-proj-uuid-999",
        title: "Protected work",
        summary: "Summary",
      },
    ],
    edges: [],
    nativeTaskPublicationRequiredItemIds: ["item-1"],
    diff: null,
    changeLog: [],
  };
}

describe("SpaceProposalCard", () => {
  it("masks unavailable project IDs in publication-review and refetches + refreshes on 409 conflict", async () => {
    let getCount = 0;
    let previewCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const s = String(url);

      if (!init?.method || init.method === "GET") {
        getCount += 1;

        return new Response(JSON.stringify(sampleProposal(getCount)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (s.endsWith("/preview")) {
        previewCalls += 1;
        if (previewCalls === 1) {
          return new Response(
            JSON.stringify({
              previewId: "prev-1",
              audience: ["proj-visible", "secret-proj-uuid-999"],
              taskPublications: [
                {
                  itemId: "item-1",
                  projectId: "secret-proj-uuid-999",
                  title: "Public title",
                  summary: "Public summary",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (s.endsWith("/confirm")) {
        return new Response(
          JSON.stringify({ code: "CONFLICT", message: "stale revision" }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(null, { status: 404 });
    });

    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () => {
      root.render(
        createElement(SpaceProposalCard, {
          discussionId: "disc-1",
          proposalId: "prop-1",
          scopeGeneration: 1,
          expectedRevision: 1,
          projects: [{ projectId: "proj-visible", name: "Visible Project" }],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const titleInput = host.querySelector<HTMLInputElement>(
      '[data-testid="task-publication-title-item-1"] input',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    await act(async () => {
      setter.call(titleInput, "Public title");
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const actionButton = () =>
      [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("spaces.proposal."),
      )!;

    // Trigger preview.
    await act(async () => {
      actionButton().click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const review = host.querySelector('[data-testid="publication-review"]')!;

    expect(review).not.toBeNull();
    expect(review.textContent).toContain("Visible Project");
    expect(review.textContent).toContain("spaces.proposal.projectUnavailable");
    expect(review.textContent).not.toContain("secret-proj-uuid-999");

    // Trigger confirm -> 409 must refetch proposal and call router.refresh().
    await act(async () => {
      actionButton().click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(routerRefresh).toHaveBeenCalledOnce();
    expect(getCount).toBe(2);
    expect(host.querySelector('[data-testid="publication-review"]')).toBeNull();
  });
});
