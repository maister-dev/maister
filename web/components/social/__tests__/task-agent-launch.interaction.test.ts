// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TaskAgentActions } from "@/components/social/task-agent-actions";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
} from "@/lib/tasks/launch-v2-receipt";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));
const helperLaunchUrl = "/api/projects/demo/agents/core%3Ahelper/launch";
const labels = {
  runAgent: "Run agent",
  sendToTriage: "Send to triage",
  busy: "Working",
  errorGeneric: "Failed",
  agentPickerLabel: "Agent",
};
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      close(): void {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function click(label: string): Promise<void> {
  const button = [...document.body.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );

  if (!button) throw new Error(`Missing agent action ${label}`);
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}

it.each(["agent", "flow"] as const)(
  "previews the actual %s target, then submits the displayed revision only on Launch",
  async (kind) => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/task-launch-intents/options?"))
        return Response.json({
          taskId: "task-1",
          taskRevision: 8,
          settingsToken: "agent-settings",
          qualification: {
            freshness: "unassessed",
            sourceFailure: {
              runId: "failed-qualifier",
              stage: null,
              causeCode: null,
              modelStarted: null,
            },
          },
          activeLaunch: null,
          target: {
            kind,
            agentId: "core:helper",
            workspace: kind === "agent" ? "none" : "worktree",
            flowId: kind === "agent" ? null : "flow-1",
            flowRefId: kind === "agent" ? null : "core:bugfix",
            targetBranch: "main",
            runnerIds: ["codex-sol"],
            sessions: [
              {
                sessionName: "default",
                runnerId: "codex-sol",
                model: "gpt-6.1-sol",
              },
            ],
            runners: [
              {
                id: "codex-sol",
                capabilityAgent: "codex",
                model: "gpt-6.1-sol",
              },
            ],
            autoPromote: true,
            deliveryPolicy: {
              strategy: "pull_request",
              push: "on_success",
              trigger: "auto_on_ready",
              targetBranch: "main",
            },
            executionPolicy: { preset: "supervised" },
          },
        });
      if (url === helperLaunchUrl && init?.method === "POST")
        return Response.json(
          {
            schemaVersion: 1,
            intentId: "agent-intent",
            taskId: "task-1",
            state: "queued",
            stateVersion: 1,
            basis: "manual",
            acceptedAt: "2026-11-03T09:00:00.000Z",
            taskRevision: 8,
            inputRevision: 1,
            settingsDigest: "a".repeat(64),
            runId: null,
            reason: null,
            snapshot: {
              kind,
              agentId: kind === "agent" ? "core:helper" : null,
              workspace: kind === "agent" ? "none" : "worktree",
              flowId: kind === "agent" ? null : "flow-1",
              flowRevisionId: kind === "agent" ? null : "flow-revision-1",
              runnerIds: ["codex-sol"],
              targetBranch: "main",
              autoPromote: true,
              baseCommit: null,
              promotionMode: "pull_request",
            },
          },
          { status: 202 },
        );

      throw new Error(`Unexpected agent request ${url} ${init?.method}`);
    });

    vi.stubGlobal("fetch", fetcher);
    const agents = [
      {
        id: "core:helper",
        name: "Helper",
        flowRef: kind === "agent" ? null : "core:bugfix",
        kind: "code_delivery" as const,
        workspace: "none" as const,
      },
    ];

    await act(async () =>
      root.render(
        createElement(TaskAgentActions, {
          slug: "demo",
          taskId: "task-1",
          taskNumber: 1,
          showSendToTriage: false,
          agents,
          labels,
        }),
      ),
    );
    await click("Run agent");
    expect(fetcher.mock.calls).toHaveLength(1);
    expect(fetcher.mock.calls[0][0]).toBe(
      `/api/task-launch-intents/options?taskId=task-1&agentId=core%3Ahelper${kind === "agent" ? "&workspace=none" : ""}&helper=1`,
    );
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get("accept")).toContain(TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE);
    expect(fetcher.mock.calls[0][1]?.method).not.toBe("POST");
    expect(document.body.textContent).toContain("gpt-6.1-sol");
    expect(document.body.textContent).toContain("8");
    expect(document.body.textContent).toContain("launch.admission.triageFailed");
    expect(
      document.body.querySelector('a[href="/runs/failed-qualifier"]')?.textContent,
    ).toBe("launch.admission.openFailure");
    expect(document.body.textContent).not.toContain(
      "launch.admission.beforeModelFailure",
    );
    await click("launch.createRun");
    const request = fetcher.mock.calls.find(
      ([url, init]) => url === helperLaunchUrl && init?.method === "POST",
    );

    expect(request).toBeDefined();
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      taskId: "task-1",
      ...(kind === "agent" ? { workspace: "none" } : {}),
      expectedTaskRevision: 8,
      expectedSettingsToken: "agent-settings",
    });
    expect(
      new Headers(request?.[1]?.headers).get("Idempotency-Key"),
    ).toBeTruthy();
    expect(document.body.textContent).toContain("launch.admission.manual");
  },
);

it("blocks an ineligible direct agent and uses the verified v2 placement when it becomes eligible", async () => {
  const placement = { kind: "pinned", executionHostId: "host-1" };
  let eligible = false;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/task-launch-intents/options?"))
      return Response.json({
        taskId: "task-1",
        taskRevision: 8,
        settingsToken: eligible
          ? "verified-agent-settings"
          : "blocked-agent-settings",
        activeLaunch: null,
        activeVersionedLaunch: null,
        qualification: null,
        placementV2: placement,
        isolation: {
          version: 1,
          slots: [
            {
              slotKey: "default",
              class: "isolated",
              eligible,
              reason: eligible ? null : "launch_isolation_unavailable",
            },
          ],
        },
        target: {
          kind: "agent",
          agentId: "core:helper",
          workspace: "worktree",
          sessions: [
            { sessionName: "default", runnerId: "codex-sol", model: "offline" },
          ],
          runners: [
            { id: "codex-sol", capabilityAgent: "codex", model: "offline" },
          ],
          deliveryPolicy: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "main",
          },
          targetBranch: "main",
        },
      });
    if (url === helperLaunchUrl && init?.method === "POST")
      return Response.json(
        {
          schemaVersion: 2,
          requestId: "agent-request",
          stateVersion: 1,
          kind: "pendingSource",
          requestedAt: "2026-11-03T09:00:00.000Z",
          deadline: "2026-11-03T09:10:00.000Z",
          requestedRef: "refs/heads/main",
          reason: "waiting_for_source_verification",
          placement,
        },
        { status: 202 },
      );

    throw new Error(`Unexpected agent request ${url} ${init?.method}`);
  });

  vi.stubGlobal("fetch", fetcher);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");
  const create = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "launch.createRun",
  );

  if (!create) throw new Error("Missing agent Create control");
  await act(async () => create.click());
  expect(
    fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
  ).toHaveLength(0);
  expect(create.disabled).toBe(true);
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
    "launch.admission.reason.isolationUnavailable",
  );
  expect(
    new Headers(fetcher.mock.calls[0][1]?.headers).get("accept"),
  ).toContain(TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE);

  await click("Run agent");
  eligible = true;
  await click("Run agent");
  expect(document.body.textContent).not.toContain(
    "launch.admission.reason.isolationUnavailable",
  );
  await click("launch.createRun");
  const posts = fetcher.mock.calls.filter(
    ([, init]) => init?.method === "POST",
  );

  expect(posts).toHaveLength(1);
  expect(posts[0][0]).toBe(helperLaunchUrl);
  expect(new Headers(posts[0][1]?.headers).get("content-type")).toBe(
    TASK_LAUNCH_V2_MEDIA_TYPE,
  );
  expect(JSON.parse(String(posts[0][1]?.body))).toEqual({
    taskId: "task-1",
    workspace: "worktree",
    expectedTaskRevision: 8,
    expectedSettingsToken: "verified-agent-settings",
    placement,
  });
  expect(document.body.textContent).toContain("launch.stageDStatus.pendingSource");
});

it("keeps a held v2 replacement versioned and starts a new request after its successor settles", async () => {
  const placement = { kind: "pinned", executionHostId: "host-1" };
  const held = {
    schemaVersion: 2,
    requestId: crypto.randomUUID(),
    stateVersion: 3,
    kind: "held",
    reason: "launch_settings_changed",
  };
  let placementAvailable = false;
  let replaced = false;
  let replacementAttempts = 0;
  let newLaunchAttempts = 0;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/task-launch-intents/options?"))
      return Response.json({
        taskId: "task-1",
        taskRevision: 8,
        settingsToken: "agent-settings",
        qualification: null,
        activeLaunch: null,
        ...(!replaced ? { activeLaunchPlacement: placement } : {}),
        activeVersionedLaunch: replaced
          ? null
          : {
              schemaVersion: 1,
              receipt: held,
              source: {
                requestedRef: "refs/heads/main",
                deadline: "2026-11-03T09:10:00.000Z",
              },
            },
        ...(placementAvailable ? { placementV2: placement } : {}),
        isolation: { version: 1, slots: [] },
        target: {
          kind: "agent",
          agentId: "core:helper",
          workspace: "worktree",
          sessions: [
            { sessionName: "default", runnerId: "codex-sol", model: "offline" },
          ],
          runners: [],
          deliveryPolicy: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "main",
          },
          targetBranch: "main",
        },
      });
    if (url === helperLaunchUrl && init?.method === "POST") {
      if (JSON.parse(String(init.body)).replacement) {
        if (++replacementAttempts === 1) throw new TypeError("Response lost");
        replaced = true;

        return Response.json(
          { ...held, requestId: "successor", stateVersion: 1, kind: "failed" },
          { status: 202 },
        );
      }
      if (++newLaunchAttempts === 1) throw new TypeError("Response lost");

      return Response.json(
        { ...held, requestId: "new-agent-request", stateVersion: 1 },
        { status: 202 },
      );
    }

    throw new Error(`Unexpected agent request ${url} ${init?.method}`);
  });

  vi.stubGlobal("fetch", fetcher);
  const renderActions = async (): Promise<void> => {
    await act(async () =>
      root.render(
        createElement(TaskAgentActions, {
          slug: "demo",
          taskId: "task-1",
          taskNumber: 1,
          showSendToTriage: false,
          labels,
          agents: [
            {
              id: "core:helper",
              name: "Helper",
              flowRef: null,
              kind: "code_delivery",
              workspace: "worktree",
            },
          ],
        }),
      ),
    );
  };
  const remountAndRetry = async (): Promise<void> => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderActions();
    await click("Run agent");
    await click("launch.admission.retryRequest");
  };

  await renderActions();
  await click("Run agent");
  await click("launch.stageDReplace");
  const create = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "launch.createRun",
  );

  if (!create) throw new Error("Missing agent Create control");
  await act(async () => create.click());
  expect(create.disabled).toBe(true);
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
    "launch.admission.reason.executionHostUnavailable",
  );
  expect(
    fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
  ).toHaveLength(0);

  await click("Run agent");
  placementAvailable = true;
  await click("Run agent");
  await click("launch.createRun");
  await remountAndRetry();
  await click("launch.stageDNewLaunch");
  await click("launch.createRun");
  await remountAndRetry();
  const posts = fetcher.mock.calls.filter(
    ([, init]) => init?.method === "POST",
  );

  expect(posts).toHaveLength(4);
  const keys = posts.map(([url, init]) => {
    const headers = new Headers(init?.headers);

    expect(url).toBe(helperLaunchUrl);
    expect(headers.get("content-type")).toBe(TASK_LAUNCH_V2_MEDIA_TYPE);
    const key = headers.get("idempotency-key");

    expect(key).toBeTruthy();
    return key;
  });
  const launchBody = {
    taskId: "task-1",
    workspace: "worktree",
    expectedTaskRevision: 8,
    expectedSettingsToken: "agent-settings",
    placement,
  };

  expect(JSON.parse(String(posts[0][1]?.body))).toEqual({
    ...launchBody,
    replacement: {
      requestId: held.requestId,
      expectedStateVersion: held.stateVersion,
    },
  });
  expect(posts[1][1]?.body).toBe(posts[0][1]?.body);
  expect(keys[1]).toBe(keys[0]);
  expect(JSON.parse(String(posts[2][1]?.body))).toEqual(launchBody);
  expect(keys[2]).not.toBe(keys[0]);
  expect(posts[3][1]?.body).toBe(posts[2][1]?.body);
  expect(keys[3]).toBe(keys[2]);
});

async function chooseSelectOption(
  labelText: string,
  optionText: string,
): Promise<void> {
  const trigger = [
    ...document.body.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find((button) => {
    const labelledByIds = (button.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/u)
      .filter(Boolean);
    const hasLabelById = labelledByIds.some(
      (id) => document.getElementById(id)?.textContent?.trim() === labelText,
    );

    return button.getAttribute("aria-label") === labelText || hasLabelById;
  });

  if (!trigger) throw new Error(`Missing select trigger ${labelText}`);
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((item) => item.textContent?.trim() === optionText);

  if (!option) throw new Error(`Missing select option ${optionText}`);
  await act(async () => {
    option.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

it("lets a choose_host refusal switch to an eligible host and submit the refreshed placement and token", async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/task-launch-intents/options?")) {
      const parsed = new URL(url, "http://localhost");
      const chosenHost = parsed.searchParams.get("executionHostId");
      const eligible = chosenHost === "host-eligible";

      return Response.json({
        taskId: "task-1",
        taskRevision: 8,
        settingsToken: eligible ? "token-eligible" : "token-ineligible",
        activeLaunch: null,
        activeVersionedLaunch: null,
        qualification: null,
        placementV2: {
          kind: "pinned",
          executionHostId: chosenHost ?? "host-ineligible",
        },
        executionHostOptions: {
          defaultExecutionHostId: "host-ineligible",
          hosts: [
            { id: "host-ineligible", displayName: "Legacy Host" },
            { id: "host-eligible", displayName: "Isolated Mac" },
          ],
        },
        isolation: {
          version: 1,
          slots: [
            {
              slotKey: "default",
              class: "isolated",
              eligible,
              limitingLayer: eligible ? null : "host",
              reason: eligible ? null : "launch_isolation_unavailable",
              action: eligible ? null : "choose_host",
            },
          ],
        },
        target: {
          kind: "agent",
          agentId: "core:helper",
          workspace: "worktree",
          sessions: [
            { sessionName: "default", runnerId: "codex-sol", model: "offline" },
          ],
          runners: [
            { id: "codex-sol", capabilityAgent: "codex", model: "offline" },
          ],
          deliveryPolicy: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "main",
          },
          targetBranch: "main",
        },
      });
    }
    if (url === helperLaunchUrl && init?.method === "POST")
      return Response.json(
        {
          schemaVersion: 2,
          requestId: "eligible-request",
          stateVersion: 1,
          kind: "pendingSource",
          requestedAt: "2026-11-03T09:00:00.000Z",
          deadline: "2026-11-03T09:10:00.000Z",
          requestedRef: "refs/heads/main",
          reason: "waiting_for_source_verification",
          placement: { kind: "pinned", executionHostId: "host-eligible" },
        },
        { status: 202 },
      );

    throw new Error(`Unexpected agent request ${url} ${init?.method}`);
  });

  vi.stubGlobal("fetch", fetcher);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");

  const create = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "launch.createRun",
  );

  expect(create?.disabled).toBe(true);
  expect(document.body.textContent).toContain(
    "launch.isolationPreview.action.choose_host",
  );

  await chooseSelectOption("launch.executionHost", "Isolated Mac");

  const optionsRequests = fetcher.mock.calls.filter(([url]) =>
    url.startsWith("/api/task-launch-intents/options?"),
  );

  expect(optionsRequests.at(-1)?.[0]).toContain("placement=pinned");
  expect(optionsRequests.at(-1)?.[0]).toContain("executionHostId=host-eligible");
  expect(create?.disabled).toBe(false);

  await click("launch.createRun");

  const post = fetcher.mock.calls.find(
    ([url, init]) => url === helperLaunchUrl && init?.method === "POST",
  );

  expect(post).toBeDefined();
  const body = JSON.parse(String(post?.[1]?.body));

  expect(body).toEqual({
    taskId: "task-1",
    workspace: "worktree",
    expectedTaskRevision: 8,
    expectedSettingsToken: "token-eligible",
    placement: { kind: "pinned", executionHostId: "host-eligible" },
  });
  expect(body).not.toHaveProperty("executionHostId");
});

it("lets replacement switch off an ineligible pinned host and explains zero-host choose_host dead ends", async () => {
  const pendingPinned = {
    schemaVersion: 2,
    requestId: crypto.randomUUID(),
    stateVersion: 2,
    kind: "pendingSource",
    requestedAt: "2026-11-03T09:00:00.000Z",
    deadline: "2026-11-03T09:10:00.000Z",
    requestedRef: "refs/heads/main",
    reason: "waiting_for_source_verification",
    placement: { kind: "pinned", executionHostId: "host-old" },
  };
  let includeEnrolled = true;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/task-launch-intents/options?")) {
      const parsed = new URL(url, "http://localhost");
      const placementKind = parsed.searchParams.get("placement");
      const hostId = parsed.searchParams.get("executionHostId");
      const eligible = placementKind === "anyEligible" || hostId === "host-new";

      return Response.json({
        taskId: "task-1",
        taskRevision: 8,
        settingsToken: eligible ? "token-replaced" : "token-old-pinned",
        qualification: null,
        activeLaunch: null,
        activeVersionedLaunch: {
          schemaVersion: 1,
          receipt: pendingPinned,
          source: {
            requestedRef: "refs/heads/main",
            deadline: "2026-11-03T09:10:00.000Z",
          },
        },
        placementV2:
          placementKind === "anyEligible"
            ? { kind: "anyEligible" }
            : { kind: "pinned", executionHostId: hostId ?? "host-old" },
        enrolledChoices: includeEnrolled
          ? [{ id: "host-new", displayName: "Enrolled Mac" }]
          : [],
        isolation: {
          version: 1,
          slots: [
            {
              slotKey: "default",
              class: "isolated",
              eligible,
              limitingLayer: eligible ? null : "host",
              reason: eligible ? null : "launch_isolation_unavailable",
              action: eligible ? null : "choose_host",
            },
          ],
        },
        target: {
          kind: "agent",
          agentId: "core:helper",
          workspace: "worktree",
          sessions: [
            { sessionName: "default", runnerId: "codex-sol", model: "offline" },
          ],
          runners: [],
          deliveryPolicy: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "main",
          },
          targetBranch: "main",
        },
      });
    }
    if (url === helperLaunchUrl && init?.method === "POST")
      return Response.json(
        {
          schemaVersion: 2,
          requestId: "replaced-request",
          stateVersion: 1,
          kind: "pendingSource",
          requestedAt: "2026-11-03T09:05:00.000Z",
          deadline: "2026-11-03T09:15:00.000Z",
          requestedRef: "refs/heads/main",
          reason: "waiting_for_source_verification",
          placement: { kind: "pinned", executionHostId: "host-new" },
        },
        { status: 202 },
      );

    throw new Error(`Unexpected agent request ${url} ${init?.method}`);
  });

  vi.stubGlobal("fetch", fetcher);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");
  await click("launch.stageDReplace");

  expect(document.body.textContent).toContain(
    "launch.isolationPreview.action.choose_host",
  );
  expect(document.body.textContent).not.toContain("host-old");

  await chooseSelectOption("launch.executionHost", "Enrolled Mac");
  await click("launch.createRun");

  const replacePost = fetcher.mock.calls.find(
    ([url, init]) => url === helperLaunchUrl && init?.method === "POST",
  );

  expect(replacePost).toBeDefined();
  const replaceBody = JSON.parse(String(replacePost?.[1]?.body));

  expect(replaceBody).toEqual({
    taskId: "task-1",
    workspace: "worktree",
    expectedTaskRevision: 8,
    expectedSettingsToken: "token-replaced",
    replacement: {
      requestId: pendingPinned.requestId,
      expectedStateVersion: pendingPinned.stateVersion,
    },
    placement: { kind: "pinned", executionHostId: "host-new" },
  });

  // Zero-host choose_host case renders explicit guidance instead of a silent dead end.
  includeEnrolled = false;
  await act(async () => root.unmount());
  sessionStorage.clear();
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");
  await click("launch.stageDReplace");
  expect(document.body.textContent).toContain("launch.executionHostUnavailableHint");
  const createAfterZeroHosts = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "launch.createRun",
  );

  expect(createAfterZeroHosts?.disabled).toBe(true);
});

it("R2-16 restricts legacy Flow-agent launches to direct hosts and paginates enrolled hosts for direct agents with revocation eviction", async () => {
  // 1. Legacy Flow-agent launch MUST ignore enrolledChoices & enrolledChoicesCursor.
  let versionedFlow = false;
  const flowFetcher = vi.fn(async (url: string) => {
    if (url.startsWith("/api/task-launch-intents/options?")) {
      return Response.json({
        taskId: "task-1",
        taskRevision: 8,
        settingsToken: "flow-token",
        qualification: null,
        activeLaunch: null,
        ...(versionedFlow ? {
          placementV2: { kind: "anyEligible" },
          isolation: { version: 1, slots: [] },
        } : {}),
        executionHostOptions: {
          defaultExecutionHostId: "direct-1",
          hosts: [{ id: "direct-1", displayName: "Direct Host" }],
        },
        enrolledChoices: [{ id: "enrolled-1", displayName: "Enrolled Mac" }],
        enrolledChoicesCursor: "cursor-2",
        target: {
          kind: "flow",
          agentId: "core:flow-helper",
          workspace: "worktree",
          flowId: "flow-1",
          flowRefId: "core:bugfix",
          targetBranch: "main",
          runnerIds: ["codex-sol"],
          sessions: [
            { sessionName: "default", runnerId: "codex-sol", model: "gpt-6" },
          ],
          runners: [],
          autoPromote: false,
          deliveryPolicy: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "main",
          },
          executionPolicy: { preset: "supervised" },
        },
      });
    }
    throw new Error(`Unexpected flow request ${url}`);
  });

  vi.stubGlobal("fetch", flowFetcher);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:flow-helper",
            name: "Flow Helper",
            flowRef: "core:bugfix",
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");

  expect(document.body.textContent).toContain("Direct Host");
  expect(document.body.textContent).not.toContain("Enrolled Mac");
  expect(document.body.textContent).not.toContain("launch.executionHostMore");
  await chooseSelectOption("launch.executionHost", "Direct Host");
  const direct = new URL(flowFetcher.mock.calls.at(-1)![0], "http://localhost");
  expect(direct.searchParams.get("executionHostId")).toBe("direct-1");
  expect(direct.searchParams.has("placement")).toBe(false);
  await click("Run agent");
  versionedFlow = true;
  await click("Run agent");
  expect(document.body.textContent).toContain("launch.executionHostMore");
  await chooseSelectOption("launch.executionHost", "Enrolled Mac");
  const enrolled = new URL(flowFetcher.mock.calls.at(-1)![0], "http://localhost");
  expect(enrolled.searchParams.get("executionHostId")).toBe("enrolled-1");
  expect(enrolled.searchParams.get("placement")).toBe("pinned");
  expect(enrolled.searchParams.get("helper")).toBe("1");

  await act(async () => root.unmount());
  sessionStorage.clear();
  root = createRoot(container);

  // 2. Direct agent launch paginates enrolled hosts via /api/task-launch-intents/hosts,
  // preserves page-2 choice across preview reload, and evicts hosts on 403 revocation.
  let hostPageStatus = 200;
  const delayedPreview = Promise.withResolvers<void>();
  const agentFetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/task-launch-intents/options?")) {
      const parsed = new URL(url, "http://localhost");
      const hostId = parsed.searchParams.get("executionHostId");
      const workspace = parsed.searchParams.get("workspace");
      const eligible = hostId === "enrolled-2" || workspace === "none";

      if (workspace === "none") await delayedPreview.promise;

      return Response.json({
        taskId: "task-1",
        taskRevision: 8,
        settingsToken: eligible ? "token-page-2" : "token-page-1",
        qualification: null,
        activeLaunch: null,
        activeVersionedLaunch: null,
        placementV2: hostId
          ? { kind: "pinned", executionHostId: hostId }
          : { kind: "anyEligible" },
        enrolledChoices: [{ id: "enrolled-1", displayName: "Enrolled Page 1" }],
        enrolledChoicesCursor: "cursor-page-2",
        isolation: {
          version: 1,
          slots: [
            {
              slotKey: "default",
              class: "isolated",
              eligible,
              limitingLayer: eligible ? null : "host",
              reason: eligible ? null : "launch_isolation_unavailable",
              action: eligible ? null : "choose_host",
            },
          ],
        },
        target: {
          kind: "agent",
          agentId: "core:helper",
          workspace,
          sessions: [
            { sessionName: "default", runnerId: "codex-sol", model: "offline" },
          ],
          runners: [],
          deliveryPolicy: {
            strategy: "pull_request",
            push: "on_success",
            trigger: "manual",
            targetBranch: "main",
          },
          targetBranch: "main",
        },
      });
    }
    if (url === "/api/task-launch-intents/hosts?taskId=task-1&cursor=cursor-page-2") {
      return Response.json({
        hosts: [{ id: "enrolled-2", displayName: "Enrolled Page 2" }],
        nextCursor: "cursor-page-3",
      });
    }
    if (url === "/api/task-launch-intents/hosts?taskId=task-1&cursor=cursor-page-3") {
      return new Response(null, { status: hostPageStatus });
    }
    if (url === helperLaunchUrl && init?.method === "POST") {
      return Response.json(
        {
          schemaVersion: 2,
          requestId: "req-page-2",
          stateVersion: 1,
          kind: "pendingSource",
          requestedAt: "2026-11-03T09:00:00.000Z",
          deadline: "2026-11-03T09:10:00.000Z",
          requestedRef: "refs/heads/main",
          reason: "waiting_for_source_verification",
          placement: { kind: "pinned", executionHostId: "enrolled-2" },
        },
        { status: 202 },
      );
    }

    throw new Error(`Unexpected agent request ${url} ${init?.method}`);
  });

  vi.stubGlobal("fetch", agentFetcher);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");
  expect(document.body.textContent).toContain("Enrolled Page 1");
  expect(document.body.textContent).not.toContain("Enrolled Page 2");

  await click("launch.executionHostMore");
  expect(document.body.textContent).toContain("Enrolled Page 2");

  await chooseSelectOption("launch.executionHost", "Enrolled Page 2");
  expect(document.body.textContent).toContain("Enrolled Page 2");

  // Submit page-2 host choice first and verify pinned v2 placement + token.
  await click("launch.createRun");
  const page2Post = agentFetcher.mock.calls.find(
    ([url, init]) => url === helperLaunchUrl && init?.method === "POST",
  );

  expect(page2Post).toBeDefined();
  expect(JSON.parse(String(page2Post?.[1]?.body))).toMatchObject({
    expectedSettingsToken: "token-page-2",
    placement: { kind: "pinned", executionHostId: "enrolled-2" },
  });

  // R4-12: selecting a page-2 host, closing, and reopening MUST reset host choice
  // alongside extraHosts so preview and submit match the visible project default.
  await act(async () => root.unmount());
  sessionStorage.clear();
  agentFetcher.mockClear();
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");
  await click("launch.executionHostMore");
  await chooseSelectOption("launch.executionHost", "Enrolled Page 2");
  expect(document.body.textContent).toContain("Enrolled Page 2");

  // Close and reopen the launch popover.
  await click("Run agent");
  agentFetcher.mockClear();
  await click("Run agent");

  // Preview on reopen must NOT query executionHostId=enrolled-2, and because
  // the default host is ineligible in this fixture, Launch is disabled instead
  // of silently submitting the hidden page-2 host.
  const reopenOptionsCalls = agentFetcher.mock.calls.filter(([url]) =>
    String(url).startsWith("/api/task-launch-intents/options"),
  );

  expect(reopenOptionsCalls.length).toBeGreaterThan(0);
  for (const [url] of reopenOptionsCalls) {
    expect(String(url)).not.toContain("executionHostId=enrolled-2");
  }
  expect(document.body.textContent).not.toContain("Enrolled Page 2");
  const reopenLaunchButton = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "launch.createRun",
  );

  expect(reopenLaunchButton?.disabled).toBe(true);

  // Fresh mount to verify revocation on a later host page evicts previously disclosed hosts and disables Launch.
  await act(async () => root.unmount());
  sessionStorage.clear();
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(TaskAgentActions, {
        slug: "demo",
        taskId: "task-1",
        taskNumber: 1,
        showSendToTriage: false,
        labels,
        agents: [
          {
            id: "core:helper",
            name: "Helper",
            flowRef: null,
            kind: "code_delivery",
            workspace: "worktree",
          },
        ],
      }),
    ),
  );
  await click("Run agent");
  await click("launch.executionHostMore");
  expect(document.body.textContent).toContain("Enrolled Page 2");

  // An authorized preview can still be in flight when the next page revokes access.
  await chooseSelectOption("launch.agent.workspace", "launch.agent.workspaceOptions.none");
  const pending = agentFetcher.mock.calls.at(-1);

  expect(pending?.[0]).toContain("workspace=none");
  hostPageStatus = 403;
  await click("launch.executionHostMore");
  const launchButton = () => [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "launch.createRun",
  );
  const expectRevoked = (): void => {
    expect(document.body.textContent).not.toContain("Enrolled Page 1");
    expect(document.body.textContent).not.toContain("Enrolled Page 2");
    expect(document.body.textContent).toContain("launch.executionHostPageUnavailable");
    expect(launchButton()?.disabled).toBe(true);
  };

  expectRevoked();
  await act(async () => delayedPreview.resolve());
  expectRevoked();
  expect(pending?.[1]?.signal?.aborted).toBe(true);
  await click("launch.retryPreview");
  expect(document.body.textContent).toContain("Enrolled Page 1");
  expect(document.body.textContent).not.toContain("Enrolled Page 2");
  expect(launchButton()?.disabled).toBe(false);
});
