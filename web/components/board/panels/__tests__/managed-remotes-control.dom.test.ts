// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations:
    (ns: string) =>
    (key: string, vals?: Record<string, unknown>): string =>
      vals ? `${ns}.${key}:${JSON.stringify(vals)}` : `${ns}.${key}`,
}));

import { ManagedRemotesControl } from "@/components/board/panels/managed-remotes-control";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD_SHA = "a".repeat(40);
const REMOTE_SHA = "b".repeat(40);
const SNAPSHOT = "c".repeat(64);
const LOCATOR_DIGEST = "d".repeat(64);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function findButton(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label,
  );
}

function stubInspectionFetch(observed: string | null) {
  const posts: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);

    if (url.includes("/settings/execution-host/v2")) {
      return Response.json({
        bindings: [
          {
            hostId: "host-1",
            displayName: "Host One",
            grantRevision: "grant-1",
            state: "applied",
          },
        ],
      });
    }

    if (url.includes("/remotes/managed?hostId=")) {
      return Response.json({
        hostId: "host-1",
        branch: "feature-new",
        sourceRevision: "1",
        grantRevision: "grant-1",
        locatorDigest: LOCATOR_DIGEST,
        checkoutGeneration: 1,
        expectedHead: HEAD_SHA,
      });
    }

    if (url.includes("/remotes/managed?operationId=")) {
      return Response.json({
        operationId: "op-inspect-1",
        hostId: "host-1",
        branch: "feature-new",
        sourceRevision: "1",
        grantRevision: "grant-1",
        checkoutGeneration: 1,
        remoteId: "origin",
        head: HEAD_SHA,
        observed,
        clean: true,
        upstream: observed ? "origin/feature-new" : null,
        snapshot: SNAPSHOT,
        remotes: [
          {
            name: "origin",
            host: "git.example.test",
            locatorDigest: LOCATOR_DIGEST,
          },
          {
            name: "upstream",
            host: "upstream.example.test",
            locatorDigest: LOCATOR_DIGEST,
          },
        ],
      });
    }

    if (url.endsWith("/remotes/managed") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({
        id: "op-inspect-1",
        state: "succeeded",
        purpose: "remote_mutation",
        acceptedAt: "2026-12-18T00:00:00Z",
        completedAt: "2026-12-18T00:00:01Z",
        appliedAt: "2026-12-18T00:00:01Z",
        retiredAt: null,
        errorReason: null,
      });
    }

    throw new Error(`Unexpected fetch: ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, posts };
}

async function mountAndInspect(): Promise<void> {
  await act(async () => {
    root.render(createElement(ManagedRemotesControl, { projectSlug: "demo" }));
  });
  await flush();

  const checkSource = findButton("projects.git.managed.checkSource");
  expect(checkSource).toBeDefined();
  await act(async () => checkSource!.click());
  await flush();

  const inspect = findButton("projects.git.managed.inspect");
  expect(inspect).toBeDefined();
  await act(async () => inspect!.click());
  await flush();
}

describe("ManagedRemotesControl", () => {
  it("renders Push with expectedHead null when the branch does not exist on the inspected remote, while hiding Fetch, Pull, and Set upstream", async () => {
    const { posts } = stubInspectionFetch(null);

    await mountAndInspect();

    const originRow = [...container.querySelectorAll("tbody tr")].find((row) =>
      row.textContent?.includes("origin"),
    );
    const upstreamRow = [...container.querySelectorAll("tbody tr")].find(
      (row) => row.textContent?.includes("upstream"),
    );

    expect(originRow).toBeDefined();
    expect(upstreamRow).toBeDefined();

    const originButtons = [...originRow!.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    );
    expect(originButtons).toContain("projects.git.push");
    expect(originButtons).not.toContain("projects.git.fetch");
    expect(originButtons).not.toContain("projects.git.managed.pull");
    expect(originButtons).not.toContain("projects.git.managed.setUpstream");

    const upstreamButtons = [...upstreamRow!.querySelectorAll("button")].map(
      (b) => b.textContent?.trim(),
    );
    expect(upstreamButtons).not.toContain("projects.git.push");

    const pushButton = [...originRow!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "projects.git.push",
    )!;
    await act(async () => pushButton.click());
    await flush();

    expect(posts.at(-1)).toMatchObject({
      hostId: "host-1",
      reviewId: "op-inspect-1",
      change: {
        action: "push",
        remoteId: "origin",
        snapshot: SNAPSHOT,
        expectedHead: null,
      },
    });
  });

  it("renders Fetch, Pull, Push, and Set upstream when the inspected remote already has the branch", async () => {
    stubInspectionFetch(REMOTE_SHA);

    await mountAndInspect();

    const originRow = [...container.querySelectorAll("tbody tr")].find((row) =>
      row.textContent?.includes("origin"),
    );
    const originButtons = [...originRow!.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    );

    expect(originButtons).toEqual([
      "projects.git.fetch",
      "projects.git.managed.pull",
      "projects.git.push",
      "projects.git.managed.setUpstream",
    ]);
  });
});
