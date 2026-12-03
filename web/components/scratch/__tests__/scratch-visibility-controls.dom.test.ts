// @vitest-environment jsdom

import type { ReactElement } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { TaskHandoff } from "@/components/product-workspace/task-handoff";
import {
  ScratchLauncher,
  type ScratchLauncherProps,
} from "@/components/scratch/scratch-launcher";
import { ScratchLinkTaskDialog } from "@/components/scratch/scratch-link-task-dialog";
import { ScratchVisibilityControl } from "@/components/scratch/scratch-visibility-control";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";

const { refresh, translate, searchTasks } = vi.hoisted(() => ({
  refresh: vi.fn(),
  translate: (key: string) => key,
  searchTasks: vi.fn(),
}));

vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/app/(app)/product/task-handoff-actions", () => ({
  refreshHandoffDiscussion: vi.fn(),
  searchHandoffTasks: searchTasks,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const projectId = "project";
const runId = "run";
const taskId = "c5254709-5e17-4f41-b0f3-08507a2c6bbb";
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  await act(async () => root.render(element));

  return host;
}

function button(root: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll("button")).find(
    (node) => node.textContent?.trim() === text,
  );

  expect(found, `button with text "${text}"`).toBeDefined();

  return found!;
}

function launcherFetch() {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.startsWith("/api/scratch-runs/launch-options")) {
      return Response.json({
        machine: { id: "local", label: "Local", readOnly: true },
        projects: [{ id: projectId, name: "Project", slug: "fixture" }],
        selectedProjectId: projectId,
        defaultRunnerId: "runner",
        branches: ["main"],
        runners: [
          {
            id: "runner",
            displayLabel: "runner",
            adapter: "claude",
            capabilityAgent: "claude",
            enabled: true,
            ready: true,
          },
        ],
        workModes: [],
        reasoningEfforts: [],
        capabilities: {
          mcps: [],
          skills: [],
          rules: [],
          agentDefinitions: [],
          restrictions: [],
          defaultSelectedMcpIds: [],
        },
      });
    }

    if (url === "/api/scratch-runs") {
      return Response.json({ code: "PRECONDITION" }, { status: 409 });
    }

    return Response.json({ capabilities: [] });
  });

  vi.stubGlobal("fetch", fetcher);

  return fetcher;
}

const launcherProps: ScratchLauncherProps = {
  initialProjectId: projectId,
  initialPrompt: "Review this change",
};

it("launches privately by default and sends the selected visibility", async () => {
  const fetcher = launcherFetch();
  const host = await mount(
    createElement<ScratchLauncherProps>(ScratchLauncher, launcherProps),
  );
  const submit = host.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )!;

  expect(button(host, "visibility.private").getAttribute("aria-pressed")).toBe(
    "true",
  );
  await act(async () => submit.click());
  await act(async () => button(host, "visibility.project").click());
  expect(button(host, "visibility.project").getAttribute("aria-pressed")).toBe(
    "true",
  );
  await act(async () => submit.click());
  await act(async () => button(host, "visibility.private").click());
  expect(button(host, "visibility.private").getAttribute("aria-pressed")).toBe(
    "true",
  );

  const launches = fetcher.mock.calls
    .filter(([url]) => url === "/api/scratch-runs")
    .map(([, request]) => JSON.parse(String(request?.body)));

  expect(launches).toMatchObject([
    { visibility: "private" },
    { visibility: "project" },
  ]);
});

it("locks a task-linked Product launch to the project team", async () => {
  const fetcher = launcherFetch();
  const host = await mount(
    createElement<ScratchLauncherProps>(ScratchLauncher, {
      ...launcherProps,
      linkedTaskId: taskId,
      projectConversation: true,
    }),
  );

  expect(button(host, "visibility.private").disabled).toBe(true);
  expect(button(host, "visibility.project").getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(host.textContent).toContain("visibility.linkedLockedHint");
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );

  const launch = fetcher.mock.calls.find(
    ([url]) => url === "/api/scratch-runs",
  );

  expect(JSON.parse(String(launch?.[1]?.body))).toMatchObject({
    linkedTaskId: taskId,
    visibility: "project",
  });
});

it.each([
  ["private", "project", "Share"],
  ["project", "private", "Hide"],
] as const)(
  "confirms before changing %s visibility",
  async (visibility, next, action) => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(Response.json({ ok: true, visibility: next }));
    const invalidated = vi.fn();

    window.addEventListener(
      PRODUCT_PROJECT_CONVERSATIONS_CHANGED,
      invalidated,
      {
        once: true,
      },
    );

    vi.stubGlobal("fetch", fetcher);
    const host = await mount(
      createElement(ScratchVisibilityControl, {
        canChange: true,
        linkedTaskId: null,
        runId,
        visibility,
      }),
    );

    await act(async () => button(host, `visibility.${visibility}`).click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      `visibility.confirm${action}Body`,
    );
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () =>
      button(document, `visibility.confirm${action}Action`).click(),
    );
    expect(fetcher).toHaveBeenCalledWith(
      `/api/scratch-runs/${runId}/visibility`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ visibility: next }),
      }),
    );
    expect(refresh).toHaveBeenCalledOnce();
    expect(invalidated).toHaveBeenCalledOnce();
  },
);

it("disables hiding a linked scratch and shows teammates a read-only project badge", async () => {
  const linked = await mount(
    createElement(ScratchVisibilityControl, {
      canChange: true,
      linkedTaskId: taskId,
      runId,
      visibility: "project",
    }),
  );

  expect(button(linked, "visibility.project").disabled).toBe(true);
  const disabled = button(linked, "visibility.project");
  const reasonId = disabled.getAttribute("aria-describedby");

  expect(document.getElementById(reasonId!)?.textContent).toBe(
    "visibility.linkedCannotHide",
  );

  const teammate = await mount(
    createElement(ScratchVisibilityControl, {
      canChange: false,
      linkedTaskId: null,
      runId,
      visibility: "project",
    }),
  );

  expect(teammate.textContent).toBe("visibility.readOnlyProject");
  expect(teammate.querySelector("button")).toBeNull();
});

it("retains the destination when a stale task-link dialog requires sharing consent", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          details: { reason: "scratch_share_confirmation_required" },
        },
        { status: 409 },
      ),
    )
    .mockResolvedValue(Response.json({ ok: true, linkedTaskId: taskId }));

  vi.stubGlobal("fetch", fetcher);
  searchTasks.mockResolvedValue({
    ok: true,
    tasks: [{ id: taskId, number: 9, title: "Fix build" }],
  });

  const host = await mount(
    createElement(ScratchLinkTaskDialog, {
      projectSlug: "fixture",
      runId,
      visibility: "project",
    }),
  );

  await act(async () => button(host, "linkTask.button").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

  expect(dialog.textContent).not.toContain("linkTask.privatePromoteNotice");
  expect(button(dialog, "linkTask.confirmAction").disabled).toBe(true);
  expect(searchTasks).toHaveBeenCalledWith("fixture", "");
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
      .click(),
  );
  const option = document.querySelector<HTMLElement>(
    `[role="option"][data-key="v:${taskId}"]`,
  )!;

  await act(async () => option.click());
  await act(async () => button(dialog, "linkTask.confirmAction").click());
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenNthCalledWith(
    1,
    `/api/scratch-runs/${runId}/link-task`,
    expect.objectContaining({ body: JSON.stringify({ taskId }) }),
  );
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
    "linkTask.privatePromoteNotice",
  );
  expect(refresh).not.toHaveBeenCalled();
  await act(async () => button(dialog, "linkTask.shareAction").click());
  expect(fetcher).toHaveBeenNthCalledWith(
    2,
    `/api/scratch-runs/${runId}/link-task`,
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ taskId, confirmShare: true }),
    }),
  );
  expect(refresh).toHaveBeenCalledOnce();
});

it("shows the sharing notice inside the Product handoff for a private scratch", async () => {
  const host = await mount(
    createElement(TaskHandoff, {
      context: {
        projectSlug: "fixture",
        runId,
        discussion: null,
        tasks: [],
        scratchVisibility: "private",
      },
    }),
  );

  expect(host.querySelector("form")?.textContent).toContain(
    "handoffPrivatePromoteNotice",
  );
});

it("submits the same Product handoff intent after a stale form receives a sharing warning", async () => {
  const request = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json(
        { reason: "scratch_share_confirmation_required" },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ number: 9 }));

  vi.stubGlobal("fetch", request);
  const host = await mount(
    createElement(TaskHandoff, {
      context: {
        projectSlug: "fixture",
        runId,
        discussion: {
          messageIds: ["msg"],
          digest: "digest",
          count: 1,
          excerpt: false,
        },
        tasks: [{ id: taskId, number: 9, title: "Fix build" }],
        scratchVisibility: "project",
      },
    }),
  );
  const form = host.querySelector("form")!;

  await act(async () =>
    form
      .querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
      .click(),
  );
  const option = document.querySelector<HTMLElement>(
    `[role="option"][data-key="v:${taskId}"]`,
  )!;

  await act(async () => option.click());
  await act(async () => button(form, "sendToTask").click());
  expect(form.querySelector('[role="alert"]')?.textContent).toContain(
    "handoffPrivatePromoteNotice",
  );
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => button(form, "shareAndSendToTask").click());
  expect(request).toHaveBeenCalledTimes(2);
  const [before, after] = request.mock.calls.map(([, init]) =>
    JSON.parse(String(init.body)),
  );

  expect(before).toMatchObject({
    destination: { kind: "attach", taskId },
    discussion: { messageIds: ["msg"], digest: "digest" },
  });
  expect(after).toEqual({ ...before, confirmShare: true });
});
