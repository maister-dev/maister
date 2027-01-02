// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LaunchPopover } from "@/components/board/launch-popover";

const { router } = vi.hoisted(() => ({
  router: { refresh: vi.fn(), push: vi.fn() },
}));

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

const launchOptions = {
  launchability: { launchable: true, reason: "ready", blockers: [] },
  flows: [
    {
      id: "flow-1",
      refId: "flow-ref-1",
      name: "Questionnaire",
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
  task: { projectSlug: "course", number: 1, revision: 2 },
  settingsToken: "settings-token",
  qualification: null,
  activeLaunch: null,
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
  vi.clearAllMocks();
  sessionStorage.clear();
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      onopen = null;
      onerror = null;
      close(): void {}
    },
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      createElement(LaunchPopover, {
        taskId: "task-1",
        label: "Launch",
        disabledLabel: "Unavailable",
      }),
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function clickButton(label: string): Promise<void> {
  const button = Array.from(document.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === label,
  );

  if (!button) throw new Error(`Launch button missing: ${label}`);
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}

function serveLaunchResponse(payload: object, status = 202): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/runs/launch-options?")) {
        return Response.json(launchOptions);
      }
      if (url === "/api/task-launch-intents")
        return Response.json(payload, { status });

      throw new Error(`Unexpected launch request: ${url}`);
    }),
  );
}

describe("launch destination", () => {
  it.each([
    { from: "manual", to: "auto_on_ready", automatic: true },
    { from: "auto_on_ready", to: "manual", automatic: false },
  ])("uses only the assigned agent delivery trigger when changing $from to $to", async ({ from, to, automatic }) => {
    const request = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("/api/runs/launch-options?")) return Response.json({
        ...launchOptions,
        selectedFlowId: "",
        assignedAgent: {
          agentId: "team:dev", linkId: "link-dev", eligible: true, workspace: "worktree",
          automaticDeliverySupported: true, blockers: [], name: "Developer",
        },
        executionPolicyDefault: { preset: automatic ? "supervised" : "unattended" },
        deliveryPolicyDefault: { ...launchOptions.deliveryPolicyDefault, strategy: "pull_request", trigger: from },
      });
      if (url === "/api/task-launch-intents") {
        return Response.json({ details: { reason: "launch_settings_changed" } }, { status: 409 });
      }
      throw new Error(`Unexpected launch request: ${url}`);
    });
    vi.stubGlobal("fetch", request);
    await clickButton("Launch");
    await clickButton("launch.execAdvancedShow");
    expect.soft(document.querySelector('button[aria-label="launch.execPromotion"]')).toBeNull();
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="launch.trigger"]');
    if (!trigger) throw new Error("Missing agent delivery trigger");
    await act(async () => trigger.click());
    const option = document.querySelector<HTMLElement>(`[role="option"][data-key="v:${to}"]`);
    if (!option) throw new Error(`Missing trigger: ${to}`);
    await act(async () => option.click());
    expect(document.body.textContent).toContain(automatic ? "launch.prAutomaticPush" : "launch.prManualPush");
    await clickButton("launch.createRun");
    const posted = request.mock.calls.find(([url]) => url === "/api/task-launch-intents")?.[1];
    expect(JSON.parse(String(posted?.body))).toMatchObject({
      deliveryPolicy: { strategy: "pull_request", trigger: to }, autoPromote: automatic,
    });
  });

  it.each(["pull_request", "publish_branch"])("explains manual remote %s publication before submission", async (strategy) => {
    const request = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("/api/runs/launch-options?")) return Response.json({
        ...launchOptions,
        selectedFlowId: "",
        assignedAgent: {
          agentId: "team:dev", linkId: "link-dev", eligible: true, workspace: "worktree",
          automaticDeliverySupported: false, blockers: [], name: "Developer",
        },
        deliveryPolicyDefault: {
          ...launchOptions.deliveryPolicyDefault, strategy, push: "on_success", trigger: "manual",
        },
      });
      if (url === "/api/task-launch-intents")
        return Response.json({ details: { reason: "launch_settings_changed" } }, { status: 409 });
      throw new Error(`Unexpected launch request: ${url}`);
    });
    vi.stubGlobal("fetch", request);
    await clickButton("Launch");
    expect.soft(document.body.textContent).toContain("launch.remoteAgentManualReview");
    expect.soft(document.body.textContent).not.toContain("launch.publishBranchSummary");
    expect.soft(document.querySelector('button[aria-label="launch.trigger"]')).toBeNull();
    await clickButton("launch.createRun");
    const posted = request.mock.calls.find(([url]) => url === "/api/task-launch-intents")?.[1];
    const body = JSON.parse(String(posted?.body));
    expect(body.autoPromote).toBe(false);
    expect(body).not.toHaveProperty("deliveryPolicy");
  });

  it.each(["allowAutoPush", "allowAutoTrigger"])(
    "disables branch publication when %s is denied, keeping manual PRs available",
    async (restriction) => {
      vi.stubGlobal("fetch", async () => Response.json({
        ...launchOptions,
        deliveryPolicyRestrictions: { [restriction]: false },
      }));
      await clickButton("Launch");
      const strategy = document.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="listbox"][aria-label="launch.strategy"]',
      );
      if (!strategy) throw new Error("The delivery strategy selector is missing");
      await act(async () => strategy.click());
      const option = (key: string) => document.querySelector<HTMLElement>(
        `[role="option"][data-key="v:${key}"]`,
      );
      expect(option("publish_branch")?.getAttribute("aria-disabled")).toBe("true");
      expect(option("pull_request")?.getAttribute("aria-disabled")).toBeNull();
    },
  );

  it("only submits an explicit supervisor with its refreshed preview token", async () => {
    const request = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("/api/runs/launch-options?")) {
        const requested = new URL(
          url,
          "https://local.example",
        ).searchParams.get("executionHostId");

        return Response.json({
          ...launchOptions,
          branches: ["main", "release"],
          defaultBaseBranch: requested ? "release" : "main",
          deliveryPolicyDefault: {
            ...launchOptions.deliveryPolicyDefault,
            push: requested ? "on_success" : "never",
          },
          settingsToken: requested
            ? `settings-${requested}`
            : "settings-default",
          executionHostOptions: {
            defaultExecutionHostId: "host-a",
            hosts: [
              { id: "host-a", displayName: "Main supervisor" },
              { id: "host-b", displayName: "Build supervisor" },
            ],
          },
        });
      }
      if (url === "/api/task-launch-intents")
        return Response.json(
          { details: { reason: "launch_settings_changed" } },
          { status: 409 },
        );
      throw new Error(`Unexpected launch request: ${url}`);
    });

    vi.stubGlobal("fetch", request);
    await clickButton("Launch");
    // Only the selected strategy should survive the placement and schedule previews.
    const strategy = document.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="launch.strategy"]',
    );

    if (!strategy) throw new Error("The strategy selector is missing");
    await act(async () => strategy.click());
    const rebase = document.querySelector<HTMLElement>('[role="option"][data-key="v:rebase_merge"]');

    if (!rebase) throw new Error("The rebase option is missing");
    await act(async () => rebase.click());
    const hostSelect = () =>
      document.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="listbox"][aria-label="launch.executionHost"]',
      );
    const select = hostSelect();

    if (!select) throw new Error("The supervisor selector is missing");
    await act(async () => select.click());
    const option = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:host-b"]',
    );

    if (!option) throw new Error("The supervisor option is missing");
    await act(async () => option.click());
    await clickButton("launch.scheduleRun");
    expect(document.body.textContent).toContain("launch.scheduleDefaultHost");
    expect(request.mock.calls.at(-1)?.[0]).not.toContain("executionHostId=");
    await clickButton("launch.returnToLaunch");
    expect(hostSelect()?.textContent).toContain("Build supervisor");
    await clickButton("launch.createRun");
    const submitted = request.mock.calls.find(
      ([url]) => url === "/api/task-launch-intents",
    )?.[1];

    expect(JSON.parse(String(submitted?.body))).toMatchObject({
      executionHostId: "host-b",
      expectedSettingsToken: "settings-host-b",
      baseBranch: "release",
      deliveryPolicy: { strategy: "rebase_merge", push: "on_success" },
    });
  });

  it.each(["Running", "NeedsInput", "Pending"])(
    "keeps an accepted %s launch visible with the correct run destination",
    async (status) => {
      serveLaunchResponse({
        schemaVersion: 1,
        intentId: "intent-1",
        taskId: "task-1",
        state: "run_bound",
        stateVersion: 3,
        basis: "manual",
        acceptedAt: "2026-11-03T09:00:00.000Z",
        taskRevision: 2,
        inputRevision: 1,
        settingsDigest: "a".repeat(64),
        runId: "run-1",
        reason: null,
        runStatus: status,
        snapshot: {
          kind: "flow",
          workspace: "worktree",
          flowId: "flow-1",
          flowRevisionId: "revision-1",
          agentId: null,
          runnerIds: ["codex-sol"],
          baseCommit: "b".repeat(40),
          targetBranch: "main",
          promotionMode: "local_merge",
          autoPromote: false,
        },
      });
      await clickButton("Launch");
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      await clickButton("launch.createRun");

      expect(document.querySelector('a[href="/runs/run-1"]')).not.toBeNull();
      expect(router.push).not.toHaveBeenCalled();
      expect(router.refresh).not.toHaveBeenCalled();
      expect(
        document.querySelector('[data-testid="task-launch-intent-status"]'),
      ).not.toBeNull();
    },
  );

  it("requires a fresh preview after a settings conflict before resubmission", async () => {
    serveLaunchResponse(
      { code: "PRECONDITION", details: { reason: "launch_settings_changed" } },
      409,
    );
    await clickButton("Launch");
    await clickButton("launch.createRun");

    expect(router.push).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "launch.admission.reason.settingsChanged",
    );
    const create = () =>
      Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent === "launch.createRun",
      );

    expect(create()?.disabled).toBe(true);
    await clickButton("launch.refreshPreview");
    expect(document.body.textContent).not.toContain(
      "launch.admission.reason.settingsChanged",
    );
    expect(create()?.disabled).toBe(false);
  });

  it("localizes an actionable typed refusal without exposing backend messages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/runs/launch-options?")) {
          return Response.json(launchOptions);
        }
        if (url === "/api/task-launch-intents") {
          return Response.json(
            {
              code: "PRECONDITION",
              message: "private backend details",
              details: { reason: "launch_input_changed" },
            },
            { status: 409 },
          );
        }

        throw new Error(`Unexpected launch request: ${url}`);
      }),
    );
    await clickButton("Launch");
    await clickButton("launch.createRun");

    expect(router.push).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "launch.admission.reason.inputChanged",
    );
    expect(document.body.textContent).not.toContain("private backend details");
  });

  it("uses OneTimeScheduleFields, hides DST for unambiguous time, fixes button hierarchy, and sends stable Idempotency-Key", async () => {
    const postCalls: Array<{
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    let attempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("/api/runs/launch-options?")) {
          return Response.json(launchOptions);
        }
        if (url === "/api/projects/course/scheduled-launches") {
          attempt += 1;
          postCalls.push({
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          if (attempt === 1) {
            return Response.json(
              { error: { code: "INTERNAL" } },
              { status: 500 },
            );
          }

          return Response.json({ id: "scheduled-1" });
        }

        throw new Error(`Unexpected schedule request: ${url}`);
      }),
    );
    await clickButton("Launch");
    await clickButton("launch.scheduleRun");

    expect(
      document.querySelector('[data-testid="one-time-schedule-fields"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="one-time-dst-selector"]'),
    ).toBeNull();

    const confirmBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("launch.confirmSchedule"),
    );
    const backBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("launch.returnToLaunch"),
    );

    expect(confirmBtn?.className).toContain("button--primary");
    expect(backBtn?.className).toContain("button--secondary");

    const dateInput = document.querySelector<HTMLInputElement>(
      '[data-testid="one-time-date-input"] input, input[data-testid="one-time-date-input"]',
    );
    const timeInput = document.querySelector<HTMLInputElement>(
      '[data-testid="one-time-time-input"] input, input[data-testid="one-time-time-input"]',
    );
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;

    if (!dateInput || !timeInput || !setValue)
      throw new Error("One-time date/time inputs missing");

    act(() => {
      setValue.call(dateInput, "2030-01-01");
      dateInput.dispatchEvent(new Event("input", { bubbles: true }));
      setValue.call(timeInput, "12:00");
      timeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // First attempt fails (500) -> retry sends identical Idempotency-Key
    await clickButton("launch.confirmSchedule");
    await clickButton("launch.confirmSchedule");

    expect(postCalls).toHaveLength(2);
    expect(postCalls[0]!.headers["Idempotency-Key"]).toBeTruthy();
    expect(postCalls[1]!.headers["Idempotency-Key"]).toBe(
      postCalls[0]!.headers["Idempotency-Key"],
    );
    expect("disambiguation" in postCalls[0]!.body).toBe(false);
    expect(postCalls[0]!.body.scheduledLocalTime).toBe("2030-01-01T12:00");

    expect(router.refresh).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Re-opening standalone LaunchPopover resets schedule state & mints a fresh Idempotency-Key,
    // and an ambiguous fall-back DST time shows the DST selector and submits disambiguation.
    await clickButton("Launch");
    await clickButton("launch.scheduleRun");

    const tzInput = document.querySelector<HTMLInputElement>(
      '[data-testid="timezone-combobox"] input[role="combobox"]',
    );

    if (!tzInput) throw new Error("Timezone combobox missing");
    act(() => {
      tzInput.focus();
      setValue.call(tzInput, "Europe/Berlin");
      tzInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const berlinOption = [...document.querySelectorAll('[role="option"]')].find(
      (el) => el.textContent?.includes("Europe/Berlin"),
    );

    if (!berlinOption) throw new Error("Europe/Berlin option missing");
    act(() => {
      (berlinOption as HTMLElement).click();
    });

    const reopenedDateInput = document.querySelector<HTMLInputElement>(
      '[data-testid="one-time-date-input"] input, input[data-testid="one-time-date-input"]',
    )!;
    const reopenedTimeInput = document.querySelector<HTMLInputElement>(
      '[data-testid="one-time-time-input"] input, input[data-testid="one-time-time-input"]',
    )!;

    // Past date disables Confirm schedule and shows inline past-time alert
    act(() => {
      setValue.call(reopenedDateInput, "2020-01-01");
      reopenedDateInput.dispatchEvent(new Event("input", { bubbles: true }));
      setValue.call(reopenedTimeInput, "10:00");
      reopenedTimeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(
      document.querySelector('[data-testid="one-time-past-error"]'),
    ).not.toBeNull();
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="launch-confirm-schedule"]',
      )?.disabled,
    ).toBe(true);

    // 2027-10-31T02:30 Europe/Berlin occurs twice (fall-back DST)
    act(() => {
      setValue.call(reopenedDateInput, "2027-10-31");
      reopenedDateInput.dispatchEvent(new Event("input", { bubbles: true }));
      setValue.call(reopenedTimeInput, "02:30");
      reopenedTimeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(
      document.querySelector('[data-testid="one-time-dst-selector"]'),
    ).not.toBeNull();

    const laterRadio = document.querySelector<HTMLInputElement>(
      'input[type="radio"][value="later"]',
    );

    if (!laterRadio) throw new Error("DST later radio missing");
    act(() => {
      laterRadio.click();
    });

    await clickButton("launch.confirmSchedule");

    expect(postCalls).toHaveLength(3);
    expect(postCalls[2]!.headers["Idempotency-Key"]).toBeTruthy();
    expect(postCalls[2]!.headers["Idempotency-Key"]).not.toBe(
      postCalls[0]!.headers["Idempotency-Key"],
    );
    expect(postCalls[2]!.body.scheduledLocalTime).toBe("2027-10-31T02:30");
    expect(postCalls[2]!.body.timezone).toBe("Europe/Berlin");
    expect(postCalls[2]!.body.disambiguation).toBe("later");
  });

  it("maps structured API error codes on scheduled-launch POST refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);

        if (url.includes("/api/runs/launch-options")) {
          return new Response(JSON.stringify(launchOptions), { status: 200 });
        }
        if (
          url.includes("/scheduled-launches") &&
          init?.method === "POST"
        ) {
          return new Response(
            JSON.stringify({ error: { code: "CONFLICT" } }),
            { status: 409 },
          );
        }

        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await clickButton("Launch");
    await clickButton("launch.scheduleRun");
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="one-time-chip-plus1h"]')!
        .click();
    });
    await clickButton("launch.confirmSchedule");

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "apiErrors.CONFLICT",
    );
  });
});
