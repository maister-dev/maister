// @vitest-environment jsdom

import type { TaskEditableTarget } from "@/components/board/task-card-editing";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { TaskCardEditModal } from "@/components/board/task-card-editing";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string, args?: { value?: string }) =>
    `${namespace}.${key}${args?.value ? " " + args.value : ""}`,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const task: TaskEditableTarget = {
  taskId: "task-1",
  number: 7,
  keyRef: "MAI-7",
  title: "Review the rollout",
  prompt: "Review the rollout checklist",
  flowId: null,
  runnerId: null,
  baseBranch: null,
  targetBranch: null,
  promotionMode: null,
  executionPolicy: null,
  priority: "normal",
  relations: [],
};

it("UT-UIB-14 opens without a transformed containing block and restores the opener after Escape", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 })),
  );
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    act(() =>
      root.render(
        createElement(TaskCardEditModal, {
          card: task,
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );
    const opener = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-card-edit-trigger"]',
    )!;

    opener.focus();
    await act(async () => opener.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const container = dialog.closest<HTMLElement>(
      '[data-slot="modal-container"]',
    );

    expect(container?.classList.contains("animate-none")).toBe(true);
    expect(container?.classList.contains("!will-change-auto")).toBe(true);

    const title = dialog.querySelector<HTMLInputElement>(
      'input[value="Review the rollout"]',
    )!;

    act(() => title.focus());
    expect(document.activeElement).toBe(title);
    await act(async () => {
      title.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("retries and reloads the same assigned task with its effective workspace-free policy", async () => {
  const agent = {
    linkId: "report-link", agentId: "team:report", name: "Reporter",
    packageName: "team", eligible: true, workspace: "none", targetBranchOrigin: "base_derived",
  };
  const fetchOptions = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({
      flows: [], taskAgents: [agent], assignedAgent: agent, runners: [],
      branches: [], branchesUnavailable: true, settingsToken: "report-settings",
      executionPolicyDefault: { preset: "assisted" },
      deliveryPolicyDefault: { strategy: "merge", push: "never", trigger: "manual" },
    }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (revision: number) => root.render(createElement(TaskCardEditModal, {
    card: {
      ...task, assignedAgentLinkId: agent.linkId, revision, targetRevision: 1,
      promotionMode: "pull_request", executionPolicy: { preset: "unattended" },
    },
    slug: "maister", canEdit: true, relationCandidates: [],
  }));
  const clickButton = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label)!;

    await act(async () => button.click());
  };

  vi.stubGlobal("fetch", fetchOptions);
  document.body.append(host);
  try {
    act(() => render(3));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="task-card-edit-trigger"]')!.click());
    await clickButton("launch.retryOptions");
    expect(fetchOptions).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("board.editOptionsUnavailable");
    act(() => render(4));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="task-edit-reload-latest"]')!.click());
    const summary = document.querySelector('[data-testid="task-edit-agent-settings"]')!;

    expect(summary.textContent).toContain("launch.execPresetAssisted");
    expect(summary.textContent).toContain("launch.nonCodeReport");
    expect(document.body.textContent).not.toContain("launch.branchesUnavailable");
    expect(document.body.textContent).not.toContain("launch.execPresetUnattended");
    expect(document.body.textContent).not.toContain("board.editDeliveryStrategyLabel");
    expect(document.body.textContent).not.toContain("run.baseBranch");
    expect(document.body.textContent).not.toContain("run.targetBranch");
    await clickButton("common.save");
    const [url, init] = fetchOptions.mock.calls[3];

    expect(url).toBe("/api/projects/maister/tasks/7");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({
      title: task.title, prompt: task.prompt, priority: task.priority, runnerId: null, expectedRevision: 4,
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["link_override", "recommended"])("previews the %s base before saving and restores Flow defaults on target change", async (origin) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const agent = {
    linkId: "dev", agentId: "team:dev", name: "Developer", packageName: "team",
    eligible: true, workspace: "worktree", targetBranchOrigin: "base_derived",
    baseOverrideOrigin: origin,
  };
  const saved: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH" || init?.method === "PUT") {
      saved.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    const assigned = new URL(url, "http://localhost").searchParams.get("editorTarget") === "agent:dev";
    return Response.json({
      flows: [{ id: "flow-1", name: "Default Flow", enabled: true }],
      taskAgents: [agent], assignedAgent: assigned ? agent : undefined, runners: [],
      selectedRunnerId: assigned ? "agent-runner" : "flow-runner",
      branches: ["main", "develop", "release"], settingsToken: null,
      defaultBaseBranch: assigned ? "develop" : "main",
      defaultTargetBranch: assigned ? "develop" : "main",
      deliveryPolicyDefault: { strategy: assigned ? "pull_request" : "merge", push: "never", trigger: "manual" },
      executionPolicyDefault: { preset: assigned ? "assisted" : "supervised" },
    });
  }));
  const open = async (card: TaskEditableTarget) => {
    act(() => root.render(createElement(TaskCardEditModal, { card, slug: "maister", canEdit: true, relationCandidates: [] })));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="task-card-edit-trigger"]')!.click());
  };
  const choose = async (target: string) => {
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="task-execution-target"] button')!.click());
    await act(async () => document.querySelector<HTMLElement>(`[role="option"][data-key="v:${target}"]`)!.click());
  };
  const save = async () => act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "common.save")!.click());

  document.body.append(host);
  try {
    await open({ ...task, flowId: "flow-1", baseBranch: "release" });
    await choose("agent:dev");
    expect(document.querySelector('[data-testid="task-edit-agent-settings"]')?.textContent).toContain("develop");
    expect(document.body.textContent).toContain(origin === "link_override" ? "board.editAgentBaseLink" : "board.editAgentBaseRecommended");
    expect(document.querySelector('input[value="release"]')).toBeNull();
    expect(document.querySelector('input[placeholder="board.editDefaultValue develop"]')).not.toBeNull();
    await save();
    expect(saved[0]).not.toHaveProperty("baseBranch");
    expect(saved[0]).toMatchObject({ executionTarget: { kind: "agent", attachmentId: "dev" }, runnerId: null });

    await open({ ...task, assignedAgentLinkId: "dev", baseBranch: "release" });
    await choose("flow:flow-1");
    expect(document.body.textContent).toContain("board.editDefaultValue flow-runner");
    expect(document.body.textContent).toContain("board.editDefaultValue launch.strategyMerge");
    expect(document.body.textContent).toContain("board.editDefaultValue launch.execPresetSupervised");
    expect(document.querySelector('input[value="release"]')).not.toBeNull();
    await save();
    expect(saved[1]).toMatchObject({
      executionTarget: { kind: "flow", flowId: "flow-1" },
      baseBranch: "release", runnerId: null, promotionMode: null, executionPolicy: null,
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("F08: omits unchanged flowId/executionTarget on unrelated edit and clears runnerId when switching Flow to Agent", async () => {
  const putBodies: Array<Record<string, unknown>> = [];
  const patchBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/runs/launch-options?")) {
        return Response.json({
          flows: [{ id: "flow-1", name: "Default Flow", enabled: true }],
          taskAgents: [
            {
              linkId: "link-dev-1",
              agentId: "team:dev",
              name: "Developer",
              packageName: "team",
              eligible: true,
            },
          ],
          runners: [
            {
              id: "runner-1",
              adapter: "claude",
              capabilityAgent: "claude",
              model: "sonnet",
              readinessStatus: "Ready",
              enabled: true,
            },
          ],
          selectedRunnerId: "runner-1",
          defaultBaseBranch: "main",
          defaultTargetBranch: "main",
          deliveryPolicyDefault: {
            strategy: "merge",
            push: "never",
            trigger: "manual",
            targetBranch: "main",
          },
          executionPolicyDefault: { preset: "supervised" },
          branches: ["main"],
        });
      }
      if (init?.method === "PUT") {
        putBodies.push(JSON.parse(String(init.body)));

        return Response.json({ ok: true });
      }
      if (init?.method === "PATCH") {
        patchBodies.push(JSON.parse(String(init.body)));

        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );

  const flowCard: TaskEditableTarget = {
    ...task,
    revision: 4,
    targetRevision: 2,
    flowId: "flow-1",
    assignedAgentLinkId: null,
    runnerId: "runner-1",
  };
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    act(() =>
      root.render(
        createElement(TaskCardEditModal, {
          card: flowCard,
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );
    const opener = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-card-edit-trigger"]',
    )!;

    await act(async () => opener.click());

    // 1. Save with no target change -> MUST omit both flowId and executionTarget, and include expectedRevision.
    const saveBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "common.save",
    )!;

    await act(async () => saveBtn.click());
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]).not.toHaveProperty("flowId");
    expect(putBodies[0]).not.toHaveProperty("executionTarget");
    expect(putBodies[0]).toMatchObject({ expectedRevision: 4 });

    // 2. Reopen and switch Flow -> Agent -> MUST send executionTarget, expectedTargetRevision, and runnerId: null!
    await act(async () => opener.click());
    const agentSelectBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="task-execution-target"] button[aria-haspopup="listbox"]',
    )!;

    await act(async () => agentSelectBtn.click());
    const agentOpt = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:agent:link-dev-1"]',
    )!;

    await act(async () => agentOpt.click());
    expect(document.body.textContent).not.toContain("board.editDeliveryStrategyLabel");
    expect(document.body.textContent).not.toContain("launch.execPreset");
    expect(document.body.textContent).not.toContain("run.baseBranch");

    // A live refresh must preserve the draft and the originally observed revisions,
    // while offering an explicit Reload latest action on the stale banner.
    await act(async () =>
      root.render(
        createElement(TaskCardEditModal, {
          card: {
            ...flowCard,
            title: "Updated remotely",
            revision: 5,
            targetRevision: 3,
          },
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );
    expect(
      document.querySelector('[data-testid="task-edit-reload-latest"]'),
    ).not.toBeNull();

    const saveBtn2 = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "common.save",
    )!;

    await act(async () => saveBtn2.click());
    expect(putBodies).toHaveLength(1);
    expect(patchBodies[0]).toMatchObject({
      executionTarget: { kind: "agent", attachmentId: "link-dev-1" },
      expectedTargetRevision: 2,
      expectedRevision: 4,
      runnerId: null,
    });
    expect(patchBodies[0]).not.toHaveProperty("flowId");
    expect(patchBodies[0]).not.toHaveProperty("promotionMode");
    expect(patchBodies[0]).not.toHaveProperty("executionPolicy");
    expect(patchBodies[0]).not.toHaveProperty("baseBranch");
    expect(patchBodies[0]).not.toHaveProperty("targetBranch");

    // Reopen on revision 5, receive revision 6 mid-edit, and verify Reload latest refreshes the draft & tokens.
    await act(async () => opener.click());
    await act(async () =>
      root.render(
        createElement(TaskCardEditModal, {
          card: {
            ...flowCard,
            title: "Latest server title",
            revision: 6,
            targetRevision: 4,
          },
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );
    const reloadBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="task-edit-reload-latest"]',
    )!;

    await act(async () => reloadBtn.click());
    expect(
      document.querySelector('[data-testid="task-edit-reload-latest"]'),
    ).toBeNull();
    expect(
      document.querySelector<HTMLInputElement>(
        'input[value="Latest server title"]',
      ),
    ).not.toBeNull();
    const escapeClose = document.querySelector<HTMLInputElement>(
      'input[value="Latest server title"]',
    )!;

    await act(async () => {
      escapeClose.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    act(() =>
      root.render(
        createElement(TaskCardEditModal, {
          card: { ...flowCard, targetOnly: true },
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );
    await act(async () => opener.click());
    const retryAgent = document.querySelector<HTMLButtonElement>(
      '[data-testid="task-execution-target"] button[aria-haspopup="listbox"]',
    )!;
    const saveRetry = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "common.save",
    )!;

    expect(saveRetry.disabled).toBe(true);
    await act(async () => retryAgent.click());
    await act(async () =>
      document
        .querySelector<HTMLElement>(
          '[role="option"][data-key="v:agent:link-dev-1"]',
        )!
        .click(),
    );
    await act(async () => saveRetry.click());
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[1]).toEqual({
      executionTarget: { kind: "agent", attachmentId: "link-dev-1" },
      expectedTargetRevision: 2,
      expectedRevision: 4,
    });
    expect(putBodies).toHaveLength(1);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
