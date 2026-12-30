// @vitest-environment jsdom

import type { TaskEditableTarget } from "@/components/board/task-card-editing";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { TaskCardEditModal } from "@/components/board/task-card-editing";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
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

    // A live refresh must preserve the draft and the originally observed revisions.
    await act(async () =>
      root.render(
        createElement(TaskCardEditModal, {
          card: { ...flowCard, revision: 5, targetRevision: 3 },
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );

    const saveBtn2 = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "common.save",
    )!;

    await act(async () => saveBtn2.click());
    expect(putBodies).toHaveLength(2);
    expect(putBodies[1]).toMatchObject({
      executionTarget: { kind: "agent", attachmentId: "link-dev-1" },
      expectedTargetRevision: 2,
      expectedRevision: 4,
      runnerId: null,
    });
    expect(putBodies[1]).not.toHaveProperty("flowId");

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
    expect(patchBodies).toEqual([
      {
        executionTarget: { kind: "agent", attachmentId: "link-dev-1" },
        expectedTargetRevision: 2,
        expectedRevision: 4,
      },
    ]);
    expect(putBodies).toHaveLength(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
