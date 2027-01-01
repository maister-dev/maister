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
  it("names an unavailable fixed source and links to the attachment while launch stays disabled", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...baseOptions,
      selectedFlowId: null,
      defaultBaseBranch: "deleted-report-source",
      settingsToken: null,
      launchability: { launchable: false, reason: "launch_target_unavailable" },
      assignedAgent: {
        linkId: "designer", agentId: "team:design", packageName: "team", name: "Designer",
        eligible: true, blockers: [], workspace: "repo_read", baseBranchFixed: true,
        deliveryObligation: "non_code_report", continuationSupport: "resume_unsupported",
      },
    })));
    act(() => root.render(createElement(LaunchPopover, {
      taskId: "task-1", label: "Launch", disabledLabel: "Unavailable",
    })));
    await act(async () => container.querySelector("button")!.click());
    const card = document.querySelector('[data-testid="launch-assigned-agent"]')!;

    expect(card.textContent).toContain("launch.fixedSourceCorrection");
    expect(card.querySelector('a[href="/projects/demo?tab=agents"]')).not.toBeNull();
    expect(card.textContent).toContain("launch.writableResumeUnsupportedNotice");
    expect(document.querySelector('[data-testid="launch-advanced-options"]')?.textContent)
      .toContain("deleted-report-source");
    const submit = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "launch.createRun");

    expect(submit?.disabled).toBe(true);
  });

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

  it.each([
    { workspace: "worktree", override: true },
    { workspace: "worktree", override: false },
    { workspace: "repo_read", override: true },
    { workspace: "none", override: true },
  ] as const)("refreshes $workspace after an inherited runner change (explicit override: $override)", async ({ workspace, override }) => {
    const submittedBodies: Array<Record<string, unknown>> = [];
    const requestedRunners: Array<string | null> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("/api/runs/launch-options?")) {
          const parsed = new URL(url, "http://localhost");
          const requestedRunner = parsed.searchParams.get("runnerId");
          const inheritedRunner = parsed.searchParams.has("executionHostId") ? "runner-changed" : "runner-default";

          requestedRunners.push(requestedRunner);
          if (requestedRunners.length > 3) throw new Error("Unstable runner preview");

          return Response.json({
            ...baseOptions,
            selectedFlowId: null,
            enrolledChoices: [{ id: "host-2", displayName: "Host 2" }],
            selectedRunnerId: requestedRunner ?? inheritedRunner,
            settingsToken: "preview-" + (requestedRunner ?? inheritedRunner),
            availablePackageVersions: [{
              packageInstallId: "p1", localPackageName: "project-team",
              currentVersionLabel: "v1", newerVersionLabel: "v2", offeredOptions: ["keep", "try_once"],
            }],
            runners: [
              {
                id: inheritedRunner,
                label: inheritedRunner,
                adapter: "claude",
                capabilityAgent: "claude",
                model: "sonnet",
                readinessStatus: "Ready",
                enabled: true,
                pinnedModel: { model: "sonnet", source: "runner" },
              },
              {
                id: "runner-override",
                label: "runner-override",
                adapter: "codex",
                capabilityAgent: "codex",
                model: "gpt-5",
                readinessStatus: "Ready",
                enabled: true,
                pinnedModel: { model: "gpt-5", source: "runner" },
              },
            ],
            assignedAgent: {
              linkId: "link-designer",
              agentId: "project-team:designer",
              name: "Designer",
              packageName: "project-team",
              eligible: true,
              blockers: [],
              runnerId: requestedRunner ?? inheritedRunner,
              workspace,
              deliveryObligation: workspace === "worktree" ? "code_delivery" : "non_code_report",
              continuationSupport: "supported",
            },
            branches: workspace === "none" ? [] : ["main", "develop", "release"],
            branchesUnavailable: workspace === "none",
            defaultBaseBranch: "develop",
            defaultTargetBranch: "release",
            deliveryPolicyDefault: {
              strategy: workspace === "worktree" ? "pull_request" : "merge",
              push: "never",
              trigger: workspace === "worktree" ? "auto_on_ready" : "manual",
              targetBranch: "release",
            },
            executionPolicyDefault: { preset: "assisted", overrides: { permissions: "ask" } },
            task: {
              projectSlug: "demo",
              number: 1,
              revision: 2,
              targetRevision: 3,
            },
          });
        }
        if (url === "/api/task-launch-intents" && init?.method === "POST") {
          submittedBodies.push(JSON.parse(String(init.body)));

          return Response.json(
            {
              schemaVersion: 1,
              intentId: "intent-f09",
              taskId: "task-1",
              state: "queued",
              stateVersion: 1,
              basis: "manual",
              acceptedAt: "2026-12-30T10:00:00.000Z",
              taskRevision: 2,
              inputRevision: 1,
              settingsDigest: "a".repeat(64),
              runId: null,
              reason: null,
              runStatus: null,
              snapshot: {
                kind: "agent",
                workspace,
                flowId: null,
                flowRevisionId: null,
                agentId: "project-team:designer",
                runnerIds: [override ? "runner-override" : "runner-changed"],
                baseCommit: "b".repeat(40),
                targetBranch: "release",
                promotionMode: "local_merge",
                autoPromote: false,
              },
            },
            { status: 202 },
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

    const assignedCard = document.querySelector(
      '[data-testid="launch-assigned-agent"]',
    )!;

    expect(assignedCard.textContent).toContain(workspace);
    expect(document.querySelector('[data-testid="launch-package-versions"]')).toBeNull();
    const advanced = document.querySelector('[data-testid="launch-advanced-options"]');

    if (workspace === "worktree") {
      expect(document.body.textContent).toContain("launch.prAutomaticPush");
      expect(advanced?.textContent).not.toContain("launch.pushNever");
    } else if (workspace === "none") {
      expect(advanced).toBeNull();
      expect(document.body.textContent).not.toContain("launch.branchesUnavailable");
      expect(document.body.textContent).not.toContain("launch.waitForSource");
    }

    // The inherited runner was changed elsewhere before this host switch.
    await act(async () => document.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="launch.executionHost"]',
    )!.click());
    await act(async () => document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:host-2"]',
    )!.click());
    expect(requestedRunners).toEqual([null, null]);

    const runnerSelectBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="launch.runnerModel"]',
    )!;

    expect(runnerSelectBtn.textContent).toContain("runner-changed");
    if (override) {
      await act(async () => runnerSelectBtn.click());
      const runnerOpt = document.querySelector<HTMLElement>(
        '[role="option"][data-key="v:runner-override"]',
      )!;

      await act(async () => runnerOpt.click());
    }

    const createBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "launch.createRun",
    )!;

    await act(async () => createBtn.click());

    expect(requestedRunners).toEqual(override ? [null, null, "runner-override"] : [null, null]);
    expect(submittedBodies).toHaveLength(1);
    expect(submittedBodies[0]).toMatchObject({
      agentId: "project-team:designer",
      workspace,
      autoPromote: workspace === "worktree",
      expectedSettingsToken: override ? "preview-runner-override" : "preview-runner-changed",
      expectedTargetRevision: 3,
    });
    if (override) expect(submittedBodies[0].runnerId).toBe("runner-override");
    else expect(submittedBodies[0]).not.toHaveProperty("runnerId");
    // Untouched deliveryPolicy MUST be omitted so server inherits attachment defaults cleanly.
    expect(submittedBodies[0]).not.toHaveProperty("deliveryPolicy");
    expect(submittedBodies[0]).not.toHaveProperty("baseBranch");
    expect(submittedBodies[0]).not.toHaveProperty("targetBranch");
    expect(submittedBodies[0]).not.toHaveProperty("executionPolicy");
  });
});
