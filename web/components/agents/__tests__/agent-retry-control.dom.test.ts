// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { AgentRetryControl } from "@/components/agents/agent-retry-control";
import { AgentRetryBatchControl } from "@/components/agents/agent-retry-batch-control";
import {
  AgentsAttachPanel,
  type AttachedAgentRow,
} from "@/components/board/panels/agents-attach-panel";
import { selectOptionKey } from "@/components/ui/select-field-key";

const options = {
  eligible: true,
  reason: null,
  expiresAt: "2026-11-02T12:05:00Z",
  previewFingerprint: "a".repeat(64),
  sourceRunnerId: "old",
  selectedRunnerId: "current",
  strategy: "pre_work_retry",
  qualificationOptIn: false,
  existingIntentId: null,
  runners: [
    { id: "alphabetical", label: "First runner", ready: true, reason: null },
    { id: "current", label: "Current runner", ready: true, reason: null },
  ],
  differences: [],
};
let root: Root;

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function click(label: string): Promise<void> {
  const element = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === label,
  );

  if (!element) throw new Error(`Missing button ${label}`);
  await act(async () => element.click());
}

function selectTrigger(scope: ParentNode = document): HTMLButtonElement {
  const trigger = scope.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  );

  if (!trigger) throw new Error("Runner selector is missing");

  return trigger;
}

function selectTriggerByLabel(
  label: string,
  scope: ParentNode = document,
): HTMLButtonElement | null {
  for (const trigger of scope.querySelectorAll<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  )) {
    if (trigger.getAttribute("aria-label") === label) return trigger;

    const labelledBy = trigger.getAttribute("aria-labelledby");

    if (
      labelledBy
        ?.split(/\s+/)
        .some((id) => document.getElementById(id)?.textContent?.trim() === label)
    ) {
      return trigger;
    }
  }

  return null;
}

async function chooseRunner(
  trigger: HTMLButtonElement,
  value: string,
): Promise<void> {
  await act(async () => trigger.click());
  const key = selectOptionKey(value);
  const option = document.querySelector<HTMLElement>(
    `[role="option"][data-key=${JSON.stringify(key)}]`,
  );

  if (!option) throw new Error(`Runner option is missing: ${value}`);
  await act(async () => option.click());
}

function render(): void {
  const element = document.createElement("div");

  document.body.append(element);
  root = createRoot(element);
  act(() => root.render(createElement(AgentRetryControl, { runId: "source" })));
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps the current runner visible with actionable refusal and announces an unchanged refresh", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        ...options,
        eligible: false,
        reason: "reconciliation_required",
      }),
    ),
  );
  render();
  await click("retry");

  expect(selectTrigger().textContent).toContain("Current runner");
  expect(document.body.textContent).toContain("refusal.reconciliation");
  expect(
    [...document.querySelectorAll("button")].find(
      (item) => item.textContent === "confirmRetry",
    )?.disabled,
  ).toBe(true);
  await click("refresh");
  expect(document.body.textContent).toContain("previewRefreshed");
});

it("can prepare a fresh preview after a settled refusal without stale receipt hiding the runner", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? response({
            retryIntentId: "intent",
            sourceRunId: "source",
            runId: null,
            intentState: "refused",
            runStatus: null,
            queueReason: null,
            refusalReason: "retry_context_changed",
            cleanup: null,
          })
        : response(options),
    ),
  );
  render();
  await click("retry");
  await click("confirmRetry");
  expect(
    document.querySelector('[data-testid="agent-retry-receipt"]'),
  ).not.toBeNull();
  await click("prepareAnotherAttempt");
  expect(
    document.querySelector('[data-testid="agent-retry-receipt"]'),
  ).toBeNull();
  expect(selectTrigger().textContent).toContain("Current runner");
});

it("replays an unknown acceptance with exactly the same request and runner", async () => {
  const bodies: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return response(options);
      bodies.push(String(init.body));
      if (bodies.length === 1) throw new TypeError("Connection lost");

      return response({
        retryIntentId: "intent",
        sourceRunId: "source",
        runId: "child",
        intentState: "launched",
        runStatus: "Pending",
        queueReason: null,
        refusalReason: null,
        cleanup: null,
      });
    }),
  );
  render();
  await click("retry");
  await click("confirmRetry");
  expect(document.body.textContent).toContain("retryUnknown");
  await click("retrySameRequest");
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(JSON.parse(bodies[0]).runnerId).toBe("current");
  expect(document.body.textContent).toContain("status.Pending");
});

it("offers a newly configured runner for the batch, explicitly qualifies legacy tasks and reports each accepted or refused item", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const preview = {
    items: [
      {
        runId: "a",
        taskId: "task-a",
        title: "Task A",
        options: {
          ...options,
          strategy: "fresh_qualification",
          qualificationOptIn: true,
        },
        reason: null,
      },
      { runId: "b", taskId: "task-b", title: "Task B", options, reason: null },
      {
        runId: "duplicate",
        taskId: "task-a",
        title: "Earlier task A failure",
        options: null,
        reason: "retry_duplicate_task",
      },
    ],
    runners: options.runners,
    selectedRunnerId: "current",
    totalFailed: 3,
    hasMore: false,
    nextCursor: null,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return response(preview);
      bodies.push(JSON.parse(String(init.body)));

      return response({
        items: [
          {
            runId: "a",
            state: "accepted",
            reason: null,
            receipt: {
              retryIntentId: "intent-a",
              sourceRunId: "a",
              runId: "child-a",
              intentState: "launched",
              runStatus: "Pending",
              queueReason: null,
              refusalReason: null,
              cleanup: null,
            },
          },
          {
            runId: "b",
            state: "refused",
            reason: "retry_task_busy",
            receipt: null,
          },
        ],
      });
    }),
  );
  const element = document.createElement("div");

  document.body.append(element);
  root = createRoot(element);
  await act(async () =>
    root.render(
      createElement(AgentRetryBatchControl, {
        slug: "project",
        agentId: "core:triager",
        initialRunnerId: "current",
        offerAfterRunnerChange: true,
      }),
    ),
  );
  expect(selectTrigger().textContent).toContain("Current runner");
  expect(document.body.textContent).toContain("qualificationOptIn");
  expect(document.body.textContent).toContain("refusal.duplicateTask");
  expect(bodies).toHaveLength(0);
  await click("confirmBatchRetry");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({
    runnerId: "current",
    items: [
      { runId: "a", strategy: "fresh_qualification" },
      { runId: "b", strategy: "pre_work_retry" },
    ],
  });
  expect(document.body.textContent).toContain("status.Pending");
  expect(document.body.textContent).toContain("refusal.taskBusy");
  await click("prepareAnotherBatch");
  await click("confirmBatchRetry");
  expect(bodies[1]).toMatchObject({ items: [{ runId: "b" }] });
});

it("only offers failed work after successfully saving a changed enabled agent runner", async () => {
  const row: AttachedAgentRow = {
    linkId: "link",
    enabled: true,
    runnerOverrideId: "old",
    branchBase: null,
    executionPolicyOverride: null,
    config: null,
    canReadBrain: false,
    canWriteBrain: false,
    memoryEnabled: false,
    crossProjectReach: false,
    schedulesRevision: 0,
    schedules: [],
    agent: {
      id: "core:triager",
      name: "Triager",
      packageName: "core",
      workspace: "repo_read",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      enabled: true,
      quarantinedAt: null,
      flowRef: null,
      recommended: null,
      configSchema: null,
      effectiveMcps: [],
    },
  };
  const calls: Array<{ url: string; method: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET" });

      return response(
        init?.method === "PATCH"
          ? {}
          : {
              items: [
                {
                  runId: "source",
                  taskId: "task",
                  title: "Task",
                  options,
                  reason: null,
                },
              ],
              runners: options.runners,
              selectedRunnerId: "current",
              totalFailed: 1,
              hasMore: false,
              nextCursor: null,
            },
      );
    }),
  );
  const element = document.createElement("div");

  document.body.append(element);
  root = createRoot(element);
  act(() =>
    root.render(
      createElement(AgentsAttachPanel, {
        slug: "project",
        canManage: true,
        attached: [row],
        available: [],
        runners: [
          { id: "old", label: "Old runner" },
          { id: "current", label: "Current runner" },
        ],
        eventKinds: [],
      }),
    ),
  );
  await click("edit");
  await click("save");
  expect(calls).toHaveLength(1);
  expect(
    document.querySelector('[data-testid="agent-retry-batch-dialog"]'),
  ).toBeNull();
  await click("edit");
  const runner = selectTriggerByLabel("runnerOverride");

  if (!runner) throw new Error("Attachment runner selector is missing");
  await chooseRunner(runner, "current");
  await click("save");
  expect(calls.map((item) => item.method)).toEqual(["PATCH", "PATCH", "GET"]);
  expect(
    document.querySelector('[data-testid="agent-retry-batch-dialog"]'),
  ).not.toBeNull();
  expect(
    selectTrigger(
      document.querySelector('[data-testid="agent-retry-batch-dialog"]')!,
    ).disabled,
  ).toBe(false);
  expect(document.body.textContent).toContain("runnerChangedRetryOffer");
  expect(calls.some((item) => item.url.endsWith("/retry"))).toBe(false);
});

it("retains the whole keyed batch request after an unknown response", async () => {
  const bodies: string[] = [];
  const firstAttempt = Promise.withResolvers<Response>();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST")
        return response({
          items: [
            {
              runId: "a",
              taskId: "task-a",
              title: "Task A",
              options,
              reason: null,
            },
            {
              runId: "b",
              taskId: "task-b",
              title: "Task B",
              options,
              reason: null,
            },
          ],
          runners: options.runners,
          selectedRunnerId: "current",
          totalFailed: 2,
          hasMore: false,
          nextCursor: null,
        });
      bodies.push(String(init.body));
      if (bodies.length === 1) return firstAttempt.promise;

      return response({
        items: [
          { runId: "a", state: "accepted", reason: null, receipt: null },
          {
            runId: "b",
            state: "unknown",
            reason: "retry_admission_failed",
            receipt: null,
          },
        ],
      });
    }),
  );
  const element = document.createElement("div");

  document.body.append(element);
  root = createRoot(element);
  act(() =>
    root.render(
      createElement(AgentRetryBatchControl, {
        slug: "project",
        agentId: "core:triager",
      }),
    ),
  );
  await click("retryAllFailed");
  await click("confirmBatchRetry");
  const dialog = document.querySelector(
    '[data-testid="agent-retry-batch-dialog"]',
  )!;

  expect(dialog.getAttribute("aria-busy")).toBe("true");
  act(() =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
  );
  expect(
    document.querySelector('[data-testid="agent-retry-batch-dialog"]'),
  ).toBe(dialog);
  await act(async () => firstAttempt.reject(new TypeError("Connection lost")));
  expect(document.body.textContent).toContain("retryUnknown");
  await click("retrySameRequest");
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  expect(JSON.parse(bodies[0]).items).toHaveLength(2);
  expect(
    [...document.querySelectorAll("button")].some(
      (item) => item.textContent === "retrySameRequest",
    ),
  ).toBe(true);
});

it("reloads the full retry receipt after cleanup rearm instead of treating a cleanup acknowledgement as the receipt", async () => {
  let rearmed = false;
  const receipt = {
    retryIntentId: "intent",
    sourceRunId: "source",
    runId: null,
    intentState: "refused",
    runStatus: null,
    queueReason: null,
    refusalReason: "retry_context_changed",
    cleanup: {
      state: "exhausted",
      revision: 4,
      reason: "retry_cleanup_failed",
    },
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("retry-options"))
        return response({
          ...options,
          existingIntentId: "intent",
          eligible: false,
        });
      if (init?.method === "POST") {
        rearmed = true;

        return response({
          retryIntentId: "intent",
          dispositionRevision: 5,
          state: "armed",
        });
      }

      return response(
        rearmed
          ? {
              ...receipt,
              cleanup: { state: "armed", revision: 5, reason: null },
            }
          : receipt,
      );
    }),
  );
  render();
  await click("retry");
  await click("retryCleanupAction");
  expect(document.body.textContent).toContain("retryState.refused");
  expect(document.body.textContent).toContain("retryCleanup.armed");
  expect(document.body.textContent).not.toContain("retryState.undefined");
});

it.each([true, false])(
  "advances past one hundred retained failures with an eligible first window=%s",
  async (firstWindowEligible) => {
    const batches: string[][] = [];
    const cursors: string[] = [];
    let firstReads = 0;
    const page = (start: number, nextCursor: string | null) => ({
      items: Array.from({ length: 50 }, (_, index) => ({
        runId: `run-${start + index}`,
        taskId: `task-${start + index}`,
        title: `Task ${start + index}`,
        options:
          firstWindowEligible || start > 100
            ? options
            : {
                ...options,
                eligible: false,
                reason: "retry_successor_already_owned",
                existingIntentId: "owned-intent",
              },
        reason:
          firstWindowEligible || start > 100
            ? null
            : "retry_successor_already_owned",
      })),
      runners: options.runners,
      selectedRunnerId: "current",
      totalFailed: 150,
      hasMore: nextCursor !== null,
      nextCursor,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as {
            items: Array<{ runId: string }>;
          };

          batches.push(body.items.map((item) => item.runId));

          return response({
            items: body.items.map((item) => ({
              runId: item.runId,
              state: "accepted",
              reason: null,
              receipt: {
                retryIntentId: `intent-${item.runId}`,
                sourceRunId: item.runId,
                runId: null,
                intentState: "accepted",
                runStatus: null,
                queueReason: null,
                refusalReason: null,
                cleanup: null,
              },
            })),
          });
        }
        const cursor =
          new URL(url, "http://test").searchParams.get("cursor") ?? "first";

        cursors.push(cursor);
        if (cursor === "first") {
          firstReads++;
          const initial = page(1, "second");

          return response(
            firstReads === 1
              ? initial
              : {
                  ...initial,
                  items: [
                    {
                      runId: "new-failure",
                      taskId: "new-task",
                      title: "Newly failed work",
                      options,
                      reason: null,
                    },
                    ...initial.items.slice(0, 49),
                  ],
                },
          );
        }

        return response(
          cursor === "second" ? page(51, "third") : page(101, null),
        );
      }),
    );
    const element = document.createElement("div");

    document.body.append(element);
    root = createRoot(element);
    act(() =>
      root.render(
        createElement(AgentRetryBatchControl, {
          slug: "project",
          agentId: "core:triager",
        }),
      ),
    );
    await click("retryAllFailed");
    await click("previewMoreFailed");
    if (firstWindowEligible) {
      await click("confirmBatchRetry");
      expect(batches[0]).toHaveLength(100);
    } else {
      expect(
        [...document.querySelectorAll("button")].find(
          (item) => item.textContent === "confirmBatchRetry",
        )?.disabled,
      ).toBe(true);
      expect(batches).toHaveLength(0);
    }
    await click("nextFailedWindow");
    expect(document.body.textContent).toContain("Task 101");
    expect(document.body.textContent).not.toContain("Task 50");
    expect(selectTrigger().textContent).toContain("Current runner");
    await click("confirmBatchRetry");
    expect(batches.at(-1)?.[0]).toBe("run-101");
    await click("latestFailedWork");
    expect(document.body.textContent).toContain("Newly failed work");
    expect(cursors).toEqual(["first", "second", "third", "first"]);
  },
);

it("refreshes a stale cleanup revision and creates a new key after a definitive conflict", async () => {
  const bodies: Array<{
    expectedDispositionRevision: number;
    requestKey: string;
  }> = [];
  let revision = 4;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("retry-options"))
        return response({
          ...options,
          existingIntentId: "intent",
          eligible: false,
        });
      if (init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        revision = bodies.length === 1 ? 6 : 7;

        return response(
          bodies.length === 1
            ? { reason: "retry_cleanup_revision_stale" }
            : {
                retryIntentId: "intent",
                dispositionRevision: 7,
                state: "armed",
              },
          bodies.length === 1 ? 409 : 200,
        );
      }

      return response({
        retryIntentId: "intent",
        sourceRunId: "source",
        runId: null,
        intentState: "refused",
        runStatus: null,
        queueReason: null,
        refusalReason: "retry_context_changed",
        cleanup: {
          state: revision === 7 ? "armed" : "exhausted",
          revision,
          reason: null,
        },
      });
    }),
  );
  render();
  await click("retry");
  await click("retryCleanupAction");
  expect(document.body.textContent).toContain("cleanupConflict");
  await click("retryCleanupAction");
  expect(bodies[1].expectedDispositionRevision).toBe(6);
  expect(bodies[1].requestKey).not.toBe(bodies[0].requestKey);
  expect(document.body.textContent).toContain("retryCleanup.armed");
});

it("keeps an unknown old batch explicitly recoverable after history selection changes and retries a failed initial preview", async () => {
  let reads = 0;
  const bodies: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/retry")) {
        bodies.push(String(init?.body));
        throw new TypeError("Connection lost");
      }
      reads++;
      if (reads === 1) throw new TypeError("Preview unavailable");

      return response({
        items: [
          {
            runId: "old",
            taskId: "task",
            title: "Original task",
            options,
            reason: null,
          },
        ],
        runners: options.runners,
        selectedRunnerId: "current",
        totalFailed: 1,
        hasMore: false,
        nextCursor: null,
      });
    }),
  );
  const element = document.createElement("div");

  document.body.append(element);
  root = createRoot(element);
  const props = { slug: "project", agentId: "core:triager", runIds: ["old"] };

  act(() => root.render(createElement(AgentRetryBatchControl, props)));
  await click("retrySelected");
  await click("refresh");
  await click("confirmBatchRetry");
  const closeButton = document.querySelector<HTMLButtonElement>(
    '[data-testid="agent-retry-batch-dialog"] button[aria-label="close"]',
  );

  await act(async () => closeButton?.click());
  act(() =>
    root.render(
      createElement(AgentRetryBatchControl, { ...props, runIds: [] }),
    ),
  );
  await click("recoverPendingBatch");
  expect(document.body.textContent).toContain("pendingBatchHint");
  expect(document.body.textContent).toContain("Original task");
  await click("retrySameRequest");
  expect(bodies[1]).toBe(bodies[0]);
  expect(reads).toBe(2);
});

it("refreshes the displayed canonical task request when the runner changes and submits that exact decision", async () => {
  const bodies: string[] = [];
  const request = {
    taskId: "task",
    agentId: "agent",
    workspace: "none",
    relaunchOfRunId: "source",
    runnerId: "current",
    expectedTaskRevision: 7,
    expectedSettingsToken: "current-token",
  };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      bodies.push(String(init.body));

      return response({
        retryIntentId: "intent",
        sourceRunId: "source",
        runId: null,
        intentState: "accepted",
        runStatus: null,
        queueReason: null,
        refusalReason: null,
        cleanup: null,
      });
    }
    const selected = url.includes("runnerId=alphabetical")
      ? "alphabetical"
      : "current";

    return response({
      ...options,
      selectedRunnerId: selected,
      launchRequest: {
        ...request,
        runnerId: selected,
        expectedSettingsToken: `${selected}-token`,
      },
      launchPreview: {
        title: "Retry current specification",
        prompt: "The exact reviewed task input",
      },
    });
  });

  vi.stubGlobal("fetch", fetcher);
  render();
  await click("retry");
  expect(
    document.querySelector('[data-testid="retry-task-preview"]')?.textContent,
  ).toContain("The exact reviewed task input");
  const select = selectTrigger();

  await chooseRunner(select, "alphabetical");
  expect(
    fetcher.mock.calls.some(([url]) => url.endsWith("?runnerId=alphabetical")),
  ).toBe(true);
  await click("confirmRetry");
  expect(JSON.parse(bodies[0])).toMatchObject({
    runnerId: "alphabetical",
    launchRequest: {
      ...request,
      runnerId: "alphabetical",
      expectedSettingsToken: "alphabetical-token",
    },
  });
});

it("keeps the visible paged batch and explicit choices coherent with the selected runner", async () => {
  const bodies: string[] = [];
  const pages: Array<{ cursor: string | null; runnerId: string }> = [];
  let failRunnerRefresh = false;
  const firstPage = [
    "a",
    "b",
    "newly-eligible",
    ...Array.from({ length: 47 }, (_, index) => `first-${index}`),
  ];
  const secondPage = [
    "page-two",
    ...Array.from({ length: 49 }, (_, index) => `second-${index}`),
  ];
  const thirdPage = [
    "page-three",
    ...Array.from({ length: 49 }, (_, index) => `third-${index}`),
  ];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/retry")) {
      bodies.push(String(init?.body));
      const accepted = JSON.parse(String(init?.body)) as {
        items: Array<{ runId: string }>;
      };

      return response(
        {
          items: accepted.items.map(({ runId }) => ({
            runId,
            state: "accepted",
            reason: null,
            receipt: {
              retryIntentId: `intent-${runId}`,
              sourceRunId: runId,
              runId: null,
              intentState: "accepted",
              runStatus: null,
              queueReason: "capacity",
              refusalReason: null,
              cleanup: null,
            },
          })),
        },
        202,
      );
    }
    const search = new URL(url, "http://test").searchParams;
    const filter =
      init?.method === "POST"
        ? (JSON.parse(String(init.body)) as {
            runIds: string[];
            runnerId?: string;
          })
        : null;
    const runnerId = filter?.runnerId ?? search.get("runnerId") ?? "current";
    const cursor = search.get("cursor");
    const runIds =
      filter?.runIds ??
      (cursor === "third"
        ? thirdPage
        : cursor === "second"
          ? secondPage
          : firstPage);

    pages.push({ cursor, runnerId });
    if (failRunnerRefresh) {
      failRunnerRefresh = false;

      return response({ code: "EXECUTOR_UNAVAILABLE" }, 503);
    }

    return response({
      items: runIds.map((runId) => ({
        runId,
        taskId: `task-${runId}`,
        title: `Task ${runId}`,
        reason: null,
        options: {
          ...options,
          previewFingerprint: (runnerId === "alphabetical" ? "a" : "b").repeat(
            64,
          ),
          eligible:
            ["a", "b", "page-two", "page-three"].includes(runId) ||
            (runId === "newly-eligible" && runnerId === "alphabetical"),
          launchRequest: {
            taskId: `task-${runId}`,
            agentId: "agent",
            workspace: "none",
            relaunchOfRunId: runId,
            runnerId,
            expectedTaskRevision: 7,
            expectedSettingsToken: `${runnerId}-${runId}`,
          },
        },
      })),
      runners: options.runners,
      selectedRunnerId: runnerId,
      totalFailed: 150,
      hasMore: !filter && cursor !== "third",
      nextCursor:
        filter || cursor === "third"
          ? null
          : cursor === "second"
            ? "third"
            : "second",
    });
  });

  vi.stubGlobal("fetch", fetcher);
  const element = document.createElement("div");

  document.body.append(element);
  root = createRoot(element);
  act(() =>
    root.render(
      createElement(AgentRetryBatchControl, {
        slug: "project",
        agentId: "agent",
      }),
    ),
  );
  await click("retryAllFailed");
  expect(
    document.querySelectorAll('input[type="checkbox"]:checked'),
  ).toHaveLength(2);
  const excluded = document
    .querySelector('a[href="/runs/b"]')!
    .closest('[data-testid="agent-retry-batch-item"]')!
    .querySelector<HTMLInputElement>("input")!;
  const included = document
    .querySelector('a[href="/runs/a"]')!
    .closest('[data-testid="agent-retry-batch-item"]')!
    .querySelector<HTMLInputElement>("input")!;

  await act(async () => {
    excluded.click();
    included.click();
  });
  const selector = selectTrigger();
  const beforeEmptyRunner = fetcher.mock.calls.length;

  await chooseRunner(selector, "");
  expect(fetcher).toHaveBeenCalledTimes(beforeEmptyRunner);

  await chooseRunner(selector, "alphabetical");
  expect(pages.at(-1)?.runnerId).toBe("alphabetical");
  expect(
    document.querySelectorAll('input[type="checkbox"]:checked'),
  ).toHaveLength(0);
  const intended = document
    .querySelector('a[href="/runs/a"]')!
    .closest('[data-testid="agent-retry-batch-item"]')!
    .querySelector<HTMLInputElement>("input")!;

  await act(async () => intended.click());
  await click("previewMoreFailed");
  expect(pages.at(-1)).toEqual({ cursor: "second", runnerId: "alphabetical" });
  expect(document.querySelector('a[href="/runs/page-two"]')).not.toBeNull();
  failRunnerRefresh = true;
  await chooseRunner(selector, "current");
  expect(
    [...document.querySelectorAll("button")].find(
      (item) => item.textContent === "confirmBatchRetry",
    )?.disabled,
  ).toBe(true);
  expect(bodies).toHaveLength(0);
  await chooseRunner(selector, "alphabetical");
  expect(document.querySelector('a[href="/runs/page-two"]')).not.toBeNull();
  const lastPreview = fetcher.mock.calls
    .filter(
      ([url, init]) =>
        url.endsWith("/retry-options") && init?.method === "POST",
    )
    .at(-1);

  expect(JSON.parse(String(lastPreview?.[1]?.body))).toEqual({
    runIds: [...firstPage, ...secondPage],
    runnerId: "alphabetical",
  });
  await click("confirmBatchRetry");
  expect(bodies).toHaveLength(1);
  expect(JSON.parse(bodies[0])).toEqual({
    runnerId: "alphabetical",
    items: [
      {
        runId: "a",
        requestKey: expect.any(String),
        previewFingerprint: "a".repeat(64),
        strategy: "pre_work_retry",
        launchRequest: expect.objectContaining({
          relaunchOfRunId: "a",
          runnerId: "alphabetical",
          expectedSettingsToken: "alphabetical-a",
        }),
      },
      {
        runId: "page-two",
        requestKey: expect.any(String),
        previewFingerprint: "a".repeat(64),
        strategy: "pre_work_retry",
        launchRequest: expect.objectContaining({
          relaunchOfRunId: "page-two",
          runnerId: "alphabetical",
          expectedSettingsToken: "alphabetical-page-two",
        }),
      },
    ],
  });
  expect(document.body.textContent).toContain("retryState.accepted");
  await click("nextFailedWindow");
  expect(pages.at(-1)).toEqual({ cursor: "third", runnerId: "alphabetical" });
  expect(document.querySelector('a[href="/runs/page-three"]')).not.toBeNull();
  expect(document.querySelector('a[href="/runs/page-two"]')).toBeNull();
  expect(
    document.querySelectorAll('input[type="checkbox"]:checked'),
  ).toHaveLength(1);
  await click("latestFailedWork");
  expect(pages.at(-1)).toEqual({ cursor: null, runnerId: "alphabetical" });
  expect(
    document.querySelectorAll('input[type="checkbox"]:checked'),
  ).toHaveLength(3);
});
