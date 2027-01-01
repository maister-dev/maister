// @vitest-environment jsdom

// P1.5 (ADR-111): the per-instance agent-config section of the attach/edit
// modal renders ONE control per declared `config_schema` param (seeded from the
// effective value = instance config ?? declared default) and folds the
// collected values into the SAME aggregating PATCH body (`configValues`) — one
// fetch, no extra round-trip.

import type {
  AttachedAgentRow,
  AgentRecommendedView,
} from "@/components/board/panels/agents-attach-panel";
import type { AgentConfigParam } from "@/lib/agents/definition";

import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (namespace: string) =>
    (
      key: string,
      params?: { summary?: string; runner?: string; value?: string },
    ): string =>
      `${namespace}.${key}${params?.summary ? " " + params.summary : ""}${params?.runner ? " " + params.runner : ""}${params?.value ? " " + params.value : ""}`,
}));

import { AttachEditModal } from "@/components/board/panels/agents-attach-edit-modal";

type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

const roots: Root[] = [];

const CONFIG_SCHEMA: AgentConfigParam[] = [
  {
    key: "detect_duplicates",
    type: "boolean",
    default: true,
    label: "Detect duplicates",
    description: "Flag likely-duplicate tasks.",
  },
  {
    key: "auto_enqueue",
    type: "enum",
    values: ["off", "when_confident", "always"],
    default: "off",
    label: "Auto enqueue",
  },
  { key: "intake_note", type: "string", default: "triage" },
  { key: "max_rounds", type: "number", default: 3 },
];

function buildRow(over?: {
  configSchema?: AgentConfigParam[] | null;
  config?: Record<string, unknown> | null;
  canReadBrain?: boolean;
  canWriteBrain?: boolean;
}): AttachedAgentRow {
  const recommended: AgentRecommendedView | null = null;

  return {
    linkId: "link-1",
    enabled: true,
    runnerOverrideId: null,
    branchBase: null,
    executionPolicyOverride: null,
    config: over?.config ?? null,
    canReadBrain: over?.canReadBrain ?? false,
    canWriteBrain: over?.canWriteBrain ?? false,
    memoryEnabled: false,
    crossProjectReach: false,
    schedulesRevision: 1,
    schedules: [],
    agent: {
      id: "core:triager",
      name: "triager",
      packageName: "core",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      enabled: true,
      quarantinedAt: null,
      flowRef: null,
      recommended,
      configSchema:
        over?.configSchema === undefined ? CONFIG_SCHEMA : over.configSchema,
      effectiveMcps: [],
    },
  };
}

function render(row: AttachedAgentRow): { container: HTMLDivElement } {
  const container = document.createElement("div");
  const root = createRoot(container);

  document.body.appendChild(container);
  roots.push(root);

  act(() => {
    root.render(
      createElement(AttachEditModal, {
        slug: "proj",
        row,
        runners: [{ id: "unverified", label: "Unverified" }, { id: "verified", label: "Verified" }],
        eventKinds: [],
        onClose() {},
        onSaved() {},
      }),
    );
  });

  return { container };
}

function findByTestId<T extends HTMLElement>(id: string): T {
  const el = document.body.querySelector<T>(`[data-testid="${id}"]`);

  if (!el) throw new Error(`testid not found: ${id}`);

  return el;
}

function inputByTestId(id: string): HTMLInputElement {
  const input = findByTestId(id).querySelector("input");

  if (!input) throw new Error(`Input is missing inside ${id}`);

  return input;
}

async function openConfigEnum(): Promise<HTMLElement[]> {
  const trigger = findByTestId("config-auto_enqueue").querySelector("button");

  if (!trigger) throw new Error("Missing configuration enum trigger");

  await click(trigger);

  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
}

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(document.body.querySelectorAll("button")).find(
    (item) => (item.textContent ?? "").includes(label),
  );

  if (!button) throw new Error(`button not found: ${label}`);

  return button;
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function setValue(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  await act(async () => {
    const prototype =
      element instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;

    setter?.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
}

// A native click toggles `checked` and fires React's onChange with the toggled
// value — more reliable than poking the `checked` setter under act().
async function toggleCheckbox(element: HTMLInputElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("AttachEditModal configuration section (ADR-111)", () => {
  const projectDelivery = {
    mainBranch: "main", strategy: "merge", push: "never", trigger: "auto_on_ready",
    targetBranch: null, allowedStrategies: null, allowAutoPush: true, allowAutoTrigger: true,
  } as const;

  it.each(["none", "repo_read"])("shows manual report acceptance for %s and clears historical Git overrides", async (workspace) => {
    const row = buildRow();
    render({
      ...row, agent: { ...row.agent, kind: "code_delivery", workspace },
      projectDelivery, deliveryPolicyOverride: { strategy: "merge" },
    });
    expect(findByTestId("agent-delivery-policy-preview").textContent).toBe("agentsAttach.deliveryPolicyReport");
    expect(document.querySelector('[data-testid="agent-delivery-strategy-select"]')).toBeNull();
    expect(document.querySelector('[data-testid="agent-delivery-target-branch-input"]')).toBeNull();
    expect(findButton("agentsAttach.save").disabled).toBe(false);
    await click(findByTestId("agent-delivery-policy-reset-btn"));
    expect(document.querySelector('[data-testid="agent-delivery-policy-reset-btn"]')).toBeNull();
    expect(findByTestId("agent-delivery-policy-preview").textContent).toBe("agentsAttach.deliveryPolicyReport");
  });

  it.each(["auto_on_ready", "manual"] as const)("derives an inherited %s PR target from the edited base until the target is explicit", async (trigger) => {
    const row = buildRow();
    render({
      ...row, agent: { ...row.agent, kind: "code_delivery", workspace: "worktree" },
      projectDelivery: { ...projectDelivery, strategy: "pull_request", trigger },
    });
    const base = inputByTestId("agent-branch-base");
    const target = inputByTestId("agent-delivery-target-branch-input");
    const preview = findByTestId("agent-delivery-policy-preview");
    await setValue(base, "review-release");
    expect(preview.textContent).toContain("review-release");
    expect(target.placeholder).toBe("review-release");
    await setValue(target, "main");
    expect(preview.textContent).toContain("main");
    await setValue(target, "");
    expect(preview.textContent).toContain("review-release");
  });

  it("requires repair of stored incompatible delivery and proof for the proposed runner", async () => {
    render({
      ...buildRow(),
      runnerOverrideId: "verified",
      nativeSubagentPolicy: "forbidden",
      nativeSubagentProhibitionAvailable: true,
      nativeSubagentProhibitionByRunner: { verified: true, unverified: false },
      deliveryPolicyOverride: { strategy: "merge" },
      projectDelivery: {
        mainBranch: "main",
        strategy: "pull_request",
        push: "never",
        trigger: "auto_on_ready",
        targetBranch: "main",
        allowedStrategies: ["pull_request"],
        allowAutoPush: true,
        allowAutoTrigger: true,
      },
    });
    const save = findButton("agentsAttach.save");

    expect(save.disabled).toBe(true);
    await click(findByTestId("agent-delivery-policy-reset-btn"));
    expect(findByTestId("agent-delivery-policy-preview").textContent).toContain("agentsAttach.deliveryPolicyEffectivePreview");
    expect(save.disabled).toBe(false);

    async function chooseRunner(id: string): Promise<void> {
      const trigger = document.querySelector<HTMLButtonElement>(
        '[data-testid="agent-runner-override"] button[aria-haspopup="listbox"]',
      )!;

      await act(async () => trigger.click());
      await act(async () => document.querySelector<HTMLElement>(
        `[role="option"][data-key="v:${id}"]`,
      )!.click());
    }

    await chooseRunner("unverified");
    expect(save.disabled).toBe(true);
    expect(findByTestId("agent-native-subagent-policy-control").textContent).toContain("nativeSubagentForbiddenUnavailable");
    await chooseRunner("verified");
    expect(save.disabled).toBe(false);
  });

  it.each([
    { reviewed: false, expected: true },
    { reviewed: true, expected: undefined },
  ])(
    "sets and clears source review intent through the actual form (previously reviewed: $reviewed)",
    async ({ reviewed, expected }) => {
      const calls: Array<{
        schedules: readonly { reviewForAssignments?: boolean }[];
      }> = [];

      vi.stubGlobal(
        "fetch",
        vi.fn<FetchLike>(async (_input, init) => {
          calls.push(
            JSON.parse(String(init?.body)) as {
              schedules: readonly { reviewForAssignments?: boolean }[];
            },
          );

          return new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json" },
          });
        }),
      );
      render({
        ...buildRow(),
        schedules: [
          {
            id: "91d76dcb-8fbd-4f77-a860-78e1f011549d",
            triggerType: "cron",
            cronExpr: "* * * * *",
            timezone: "UTC",
            requestAtLaunch: "Inspect the authorized component",
            enabled: true,
            assignmentReview: reviewed
              ? {
                  schemaVersion: 1,
                  reviewerUserId: "actual-operator",
                  reviewedAt: "2026-11-07T07:00:00.000Z",
                  sourceRevision: 1,
                  sourceSha256: "0".repeat(64),
                }
              : null,
          },
        ],
      });
      const checkbox = document.body.querySelector<HTMLInputElement>(
        'input[aria-describedby^="schedule-review-help-"]',
      );

      expect(checkbox).not.toBeNull();
      expect(checkbox!.checked).toBe(reviewed);
      await toggleCheckbox(checkbox!);
      await click(findButton("agentsAttach.save"));
      await flush();
      expect(calls).toHaveLength(1);
      expect(calls[0].schedules[0].reviewForAssignments).toBe(expected);
      expect(JSON.stringify(calls)).not.toContain("reviewerUserId");
    },
  );

  it.each([false, true])(
    "sets and clears separate event context sharing through the form (previous approval: %s)",
    async (sharing) => {
      const calls: Array<{
        schedules: readonly {
          reviewForAssignments?: boolean;
          shareEventContext?: boolean;
        }[];
      }> = [];

      vi.stubGlobal(
        "fetch",
        vi.fn<FetchLike>(async (_input, init) => {
          calls.push(JSON.parse(String(init?.body)));

          return new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json" },
          });
        }),
      );
      render({
        ...buildRow(),
        schedules: [
          {
            id: "91d76dcb-8fbd-4f77-a860-78e1f011549d",
            triggerType: "event",
            eventKinds: ["run.done"],
            enabled: true,
            assignmentReview: {
              schemaVersion: 2,
              reviewerUserId: "actual-operator",
              reviewedAt: "2026-11-07T07:00:00.000Z",
              sourceRevision: 1,
              sourceSha256: "0".repeat(64),
              eventCursor: "91",
              sourceSharing: sharing ? "producing_run" : "none",
            },
          },
        ],
      });
      const checkbox = document.body.querySelector<HTMLInputElement>(
        'input[aria-describedby^="schedule-sharing-help-"]',
      );

      expect(checkbox).not.toBeNull();
      expect(checkbox!.checked).toBe(sharing);
      await toggleCheckbox(checkbox!);
      await click(findButton("agentsAttach.save"));
      await flush();
      expect(calls).toHaveLength(1);
      expect(calls[0].schedules[0]).toMatchObject({
        reviewForAssignments: true,
        ...(!sharing ? { shareEventContext: true } : {}),
      });
      expect(calls[0].schedules[0].shareEventContext).toBe(
        sharing ? undefined : true,
      );
      expect(JSON.stringify(calls)).not.toContain("eventCursor");
    },
  );

  it("renders one control per declared param seeded from the effective value", async () => {
    render(buildRow({ config: { auto_enqueue: "always" } }));

    // boolean → checkbox seeded from default (true)
    const boolean = inputByTestId("config-detect_duplicates");

    expect(boolean.type).toBe("checkbox");
    expect(boolean.checked).toBe(true);

    // enum → select seeded from the INSTANCE value (overrides default)
    const enumOptions = await openConfigEnum();

    expect(enumOptions.map((option) => option.textContent?.trim())).toEqual([
      "off",
      "when_confident",
      "always",
    ]);
    expect(
      enumOptions
        .find((option) => option.textContent?.trim() === "always")
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    // string → text input seeded from default
    const text = inputByTestId("config-intake_note");

    expect(text.value).toBe("triage");

    // number → number input seeded from default
    const num = inputByTestId("config-max_rounds");

    expect(num.type).toBe("number");
    expect(num.value).toBe("3");
  });

  it("renders no configuration section when the agent declares no params", () => {
    render(buildRow({ configSchema: null }));

    expect(
      document.body.querySelector('[data-testid="config-section"]'),
    ).toBeNull();
  });

  it("seeds the Brain-axis toggles and folds them into the SAME aggregating PATCH (ADR-122)", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });

      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    });

    vi.stubGlobal("fetch", fetchMock);

    // read granted, write not — the two axes are independent.
    render(buildRow({ configSchema: null, canReadBrain: true }));

    const read = inputByTestId("brain-read");
    const write = inputByTestId("brain-write");

    expect(read.checked).toBe(true);
    expect(write.checked).toBe(false);

    // Grant write too, leaving read on.
    await toggleCheckbox(write);

    await click(findButton("agentsAttach.save"));
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls[0].body.canReadBrain).toBe(true);
    expect(calls[0].body.canWriteBrain).toBe(true);
  });

  it("folds edited values into ONE aggregating PATCH (configValues in the body)", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });

      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    });

    vi.stubGlobal("fetch", fetchMock);

    render(buildRow());

    // Flip the boolean off, switch the enum, edit string + number.
    await toggleCheckbox(inputByTestId("config-detect_duplicates"));
    const options = await openConfigEnum();
    const confident = options.find(
      (option) => option.textContent?.trim() === "when_confident",
    );

    expect(confident).toBeDefined();
    await click(confident!);
    await setValue(inputByTestId("config-intake_note"), "deep");
    await setValue(inputByTestId("config-max_rounds"), "5");

    await click(findButton("agentsAttach.save"));
    await flush();

    // Exactly one PATCH to the agent endpoint (single aggregating call).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls[0].url).toBe("/api/projects/proj/agents/core%3Atriager");
    expect(calls[0].body.configValues).toEqual({
      detect_duplicates: false,
      auto_enqueue: "when_confident",
      intake_note: "deep",
      max_rounds: 5,
    });
    // The other aggregating fields ride the same body.
    expect(calls[0].body).toHaveProperty("enabled");
    expect(calls[0].body).toHaveProperty("schedules");
  });
});

async function selectLabels(fieldLabel: string): Promise<string[]> {
  const trigger = [
    ...document.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find((button) =>
    (button.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/u)
      .some((id) => document.getElementById(id)?.textContent === fieldLabel),
  );

  if (!trigger) throw new Error(`Missing select named ${fieldLabel}`);
  await click(trigger);

  return [...document.querySelectorAll('[role="option"]')].map(
    (option) => option.textContent?.trim() ?? "",
  );
}

describe("AttachEditModal (M39 instance policy controls)", () => {
  it("offers the three explicit auto-apply values", async () => {
    render({
      ...buildRow({ configSchema: null }),
      executionPolicyOverride: { autoApply: "full" },
    });

    expect(await selectLabels("agentsAttach.autoApply")).toEqual(
      expect.arrayContaining([
        "agentsAttach.autoApplyOff",
        "agentsAttach.autoApplyPermissions",
        "agentsAttach.autoApplyFull",
      ]),
    );
  });

  it("renders the branch base and on-budget-breach choices", async () => {
    render({
      ...buildRow({ configSchema: null }),
      branchBase: "develop",
      executionPolicyOverride: { onBudgetBreach: "terminate_restorable" },
    });

    expect(
      [...document.querySelectorAll("input")].find(
        (input) => input.value === "develop",
      ),
    ).toBeDefined();
    expect(await selectLabels("agentsAttach.onBudgetBreach")).toEqual(
      expect.arrayContaining([
        "agentsAttach.budgetEscalate",
        "agentsAttach.budgetTerminate",
        "agentsAttach.budgetTerminateRestorable",
      ]),
    );
  });

  it("offers an add-mention control and renders a mention grant without cron or event fields", () => {
    render({
      ...buildRow({ configSchema: null }),
      schedules: [{ triggerType: "mention", enabled: true }],
    });
    const dialog = document.querySelector('[role="dialog"]');

    expect(dialog?.textContent).toContain("agentsAttach.addMention");
    expect(dialog?.textContent).toContain("agentsAttach.mentionRow");
    expect(dialog?.textContent).toContain("agentsAttach.mentionHint");
    expect(dialog?.textContent).not.toContain("agentsAttach.cronExpr");
    expect(dialog?.textContent).not.toContain("agentsAttach.eventKinds");
  });

  it("retries only PATCH (without duplicate POST) when attach POST succeeds and PATCH fails, and disables ConfigField while busy", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let failFirstPatch = true;
    let resolveSecondPatch!: (res: Response) => void;

    vi.stubGlobal(
      "fetch",
      vi.fn<FetchLike>((input, init) => {
        const method = init?.method ?? "GET";

        calls.push({ method, url: String(input) });
        if (method === "POST") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                review: { fingerprint: "fp-created", source: "package" },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            ),
          );
        }
        if (failFirstPatch) {
          failFirstPatch = false;

          return Promise.resolve(
            new Response(
              JSON.stringify({ code: "CONFLICT", message: "patch failed" }),
              { status: 409, headers: { "content-type": "application/json" } },
            ),
          );
        }

        return new Promise<Response>((resolve) => {
          resolveSecondPatch = resolve;
        });
      }),
    );

    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);
    const onSaved = vi.fn();

    act(() => {
      root.render(
        createElement(AttachEditModal, {
          slug: "proj",
          row: buildRow(),
          runners: [],
          eventKinds: [],
          attachAgentId: "core:triager",
          onClose() {},
          onSaved,
        }),
      );
    });

    // First Save: POST succeeds, PATCH fails -> error shown.
    await click(findButton("agentsAttach.save"));
    await flush();
    expect(calls.map((c) => c.method)).toEqual(["POST", "PATCH"]);
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      "apiErrors.CONFLICT",
    );

    // Second Save: must NOT re-POST, must disable ConfigField while in flight.
    await click(findButton("agentsAttach.save"));
    expect(calls.map((c) => c.method)).toEqual(["POST", "PATCH", "PATCH"]);
    expect(inputByTestId("config-intake_note").disabled).toBe(true);

    await act(async () => {
      resolveSecondPatch(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("A2: unblocks Save after tool edits under forbidden via one-click reset button", async () => {
    render({
      ...buildRow({ configSchema: null }),
      runnerOverrideId: "verified",
      nativeSubagentPolicy: "forbidden",
      nativeSubagentProhibitionAvailable: true,
      nativeSubagentProhibitionByRunner: { verified: true },
    });

    const save = findButton("agentsAttach.save");

    expect(save.disabled).toBe(false);
    await setValue(inputByTestId("agent-allowed-tools-input"), "Read");
    expect(save.disabled).toBe(true);

    const policySection = findByTestId("agent-native-subagent-policy-control");
    const alert = policySection.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain("agentsAttach.nativeSubagentRecheck");

    const resetBtn = findByTestId<HTMLButtonElement>(
      "agent-native-subagent-reset-btn",
    );

    await click(resetBtn);
    expect(save.disabled).toBe(false);
    expect(policySection.querySelector('[role="alert"]')).toBeNull();
  });

  it("A2: shows partial-attach hint and calls onSaved when closing after POST succeeded and PATCH failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<FetchLike>((_input, init) => {
        if ((init?.method ?? "GET") === "POST") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                review: { fingerprint: "fp-created", source: "package" },
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            ),
          );
        }

        return Promise.resolve(
          new Response(
            JSON.stringify({ code: "CONFLICT", message: "patch failed" }),
            { status: 409, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );

    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);
    const onSaved = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root.render(
        createElement(AttachEditModal, {
          slug: "proj",
          row: buildRow({ configSchema: null }),
          runners: [],
          eventKinds: [],
          attachAgentId: "core:triager",
          onClose,
          onSaved,
        }),
      );
    });

    expect(
      document.body.querySelector("#attach-edit-title")?.textContent,
    ).toBe("agentsAttach.attachTitle");

    await click(findButton("agentsAttach.save"));
    await flush();

    expect(
      findByTestId("attach-partial-failure-hint").textContent,
    ).toContain("agentsAttach.attachPartialFailureHint");
    expect(onSaved).not.toHaveBeenCalled();

    await click(findButton("agentsAttach.cancel"));
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows recommended runner on Inherit option and preserves an unknown persisted runnerOverrideId", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.appendChild(container);
    roots.push(root);

    const baseRow = buildRow({ configSchema: null });

    act(() => {
      root.render(
        createElement(AttachEditModal, {
          slug: "proj",
          row: {
            ...baseRow,
            runnerOverrideId: "deleted-runner-99",
            agent: {
              ...baseRow.agent,
              recommended: { runner: "runner-rec" },
            },
          },
          runners: [{ id: "runner-rec", label: "Claude Sonnet" }],
          eventKinds: [],
          onClose: vi.fn(),
          onSaved: vi.fn(),
        }),
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="agent-runner-override"] button[aria-haspopup="listbox"]',
    )!;

    expect(trigger.textContent).toContain("deleted-runner-99");
    await act(async () => trigger.click());
    const inheritOpt = document.querySelector<HTMLElement>(
      '[role="option"][data-key="__maister_select_empty__"]',
    )!;
    const unknownOpt = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:deleted-runner-99"]',
    )!;

    expect(inheritOpt.textContent).toContain(
      "agentsAttach.runnerInherit Claude Sonnet",
    );
    expect(unknownOpt.textContent).toContain("deleted-runner-99");
    expect(unknownOpt.textContent).toContain(
      "agentsAttach.blockerReason_runner_unavailable",
    );
  });

  it("localizes recommended autoApply and onBudgetBreach inherit option labels instead of interpolating raw enum keys", async () => {
    const baseRow = buildRow({ configSchema: null });

    render({
      ...baseRow,
      agent: {
        ...baseRow.agent,
        recommended: {
          executionPolicy: {
            autoApply: "permissions",
            onBudgetBreach: "terminate_restorable",
          },
        },
      },
    });

    const autoApplyLabels = await selectLabels("agentsAttach.autoApply");

    expect(autoApplyLabels).toContain(
      "agentsAttach.autoApplyInherit (agentsAttach.autoApplyPermissions)",
    );
    expect(autoApplyLabels.join(" ")).not.toContain("(permissions)");

    const budgetLabels = await selectLabels("agentsAttach.onBudgetBreach");

    expect(budgetLabels).toContain(
      "agentsAttach.budgetInherit (agentsAttach.budgetTerminateRestorable)",
    );
    expect(budgetLabels.join(" ")).not.toContain("terminate_restorable");
  });
});
