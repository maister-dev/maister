// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LaunchPopover,
  launchPreviewMatches,
} from "@/components/board/launch-popover";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

const baseOptions = {
  launchability: { launchable: true, reason: "ready", blockers: [] },
  flows: [
    {
      id: "flow-1",
      refId: "flow-ref-1",
      name: "Default Flow",
      version: "1.0.0",
      enabled: true,
      isTaskDefault: true,
    },
  ],
  runners: [],
  selectedFlowId: "flow-1",
  selectedRunnerId: null,
  branches: ["main"],
  defaultBaseBranch: "main",
  defaultTargetBranch: "main",
  deliveryPolicyDefault: {
    strategy: "merge",
    push: "never",
    trigger: "manual",
    targetBranch: "main",
  },
  executionPolicyDefault: { preset: "supervised" },
  availablePackageVersions: [],
  task: { projectSlug: "demo", number: 1, revision: 2 },
  settingsToken: "settings-token",
  qualification: null,
  activeLaunch: null,
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      onopen = null;
      onerror = null;
      close(): void {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("LaunchPopover edge cases (Phase 5a)", () => {
  it("launchPreviewMatches detects host, packageVersions, and draftKey mismatches", () => {
    const base = {
      flowId: "f1",
      runnerId: "r1",
      executionHostId: "host-a",
      packageVersions: '{"p1":"try_once"}',
      draftKey: '{"flowRevisionId":"rev-1"}',
    };

    expect(launchPreviewMatches(base, { ...base })).toBe(true);
    expect(
      launchPreviewMatches(base, { ...base, executionHostId: "host-b" }),
    ).toBe(false);
    expect(
      launchPreviewMatches(base, { ...base, packageVersions: "" }),
    ).toBe(false);
    expect(launchPreviewMatches(base, { ...base, draftKey: "" })).toBe(false);
  });

  it("aborts in-flight host pagination request when closing the launch dialog", async () => {
    let hostSignal: AbortSignal | undefined;
    let resolveHosts: ((res: Response) => void) | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("/api/runs/launch-options?")) {
          return Response.json({
            ...baseOptions,
            enrolledChoices: [{ id: "host-1", displayName: "Host 1" }],
            enrolledChoicesCursor: "cursor-2",
            placementV2: { kind: "anyEligible" },
          });
        }
        if (url.startsWith("/api/task-launch-intents/hosts?")) {
          hostSignal = init?.signal ?? undefined;

          return new Promise<Response>((resolve) => {
            resolveHosts = resolve;
          });
        }
        throw new Error(`Unexpected url: ${url}`);
      }),
    );

    act(() =>
      root.render(
        createElement(LaunchPopover, {
          taskId: "task-1",
          label: "Launch",
          disabledLabel: "Unavailable",
        }),
      ),
    );

    const openBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Launch",
    )!;

    await act(async () => openBtn.click());

    const moreHostsBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "launch.executionHostMore",
    )!;

    await act(async () => moreHostsBtn.click());
    expect(hostSignal?.aborted).toBe(false);

    const closeBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="launch.close"]',
    )!;

    await act(async () => closeBtn.click());
    expect(hostSignal?.aborted).toBe(true);
    resolveHosts?.(Response.json({ hosts: [], nextCursor: null }));
  });

  it("reloads launch-options on launch_already_reserved conflict to surface the winning admission", async () => {
    let optionsCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/runs/launch-options?")) {
          optionsCalls += 1;
          if (optionsCalls === 1) return Response.json(baseOptions);

          return Response.json({
            ...baseOptions,
            activeLaunch: {
              schemaVersion: 1,
              intentId: "winner-intent",
              taskId: "task-1",
              state: "run_bound",
              stateVersion: 2,
              basis: "manual",
              acceptedAt: "2026-11-03T09:00:00.000Z",
              taskRevision: 2,
              inputRevision: 1,
              settingsDigest: "a".repeat(64),
              runId: "winning-run-99",
              reason: null,
              runStatus: "Running",
              snapshot: {
                kind: "flow",
                workspace: "worktree",
                flowId: "flow-1",
                flowRevisionId: "rev-1",
                agentId: null,
                runnerIds: ["r1"],
                baseCommit: "b".repeat(40),
                targetBranch: "main",
                promotionMode: "local_merge",
                autoPromote: false,
              },
            },
          });
        }
        if (url === "/api/task-launch-intents") {
          return Response.json(
            {
              code: "CONFLICT",
              details: { reason: "launch_already_reserved" },
            },
            { status: 409 },
          );
        }
        throw new Error(`Unexpected url: ${url}`);
      }),
    );

    act(() =>
      root.render(
        createElement(LaunchPopover, {
          taskId: "task-1",
          label: "Launch",
          disabledLabel: "Unavailable",
        }),
      ),
    );

    const openBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Launch",
    )!;

    await act(async () => openBtn.click());

    const createBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "launch.createRun",
    )!;

    await act(async () => createBtn.click());

    expect(optionsCalls).toBeGreaterThanOrEqual(2);
    expect(
      document.querySelector('a[href="/runs/winning-run-99"]'),
    ).not.toBeNull();
  });
});
