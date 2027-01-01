// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { refreshMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));
vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { TaskAgentActions } from "@/components/social/task-agent-actions";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const labels = {
  runAgent: "Run agent",
  sendToTriage: "Send to triage",
  allowReassignment: "Allow reassignment of current target",
  allowReassignmentHint:
    "Current target (Developer) may be replaced once during this triage round.",
  busy: "Working…",
  errorGeneric: "Action failed",
  agentPickerLabel: "Agent to run",
};

describe("TaskAgentActions browser reassignment consent (F15)", () => {
  it.each([
    { expectedInputRevision: 5, expectedTargetRevision: 2 },
    { expectedInputRevision: 4, expectedTargetRevision: 3 },
  ])("requires new consent after a refresh changes the observed revisions to %o", async (revisions) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null));

    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);
    const render = (observed: typeof revisions) =>
      act(() => {
        root.render(
          createElement(TaskAgentActions, {
            slug: "demo",
            taskId: "task-1",
            taskNumber: 42,
            showSendToTriage: true,
            triageReassignment: { hasProtectedTarget: true, ...observed },
            agents: [],
            labels,
          }),
        );
      });

    render({ expectedInputRevision: 4, expectedTargetRevision: 2 });
    const checkbox = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

    act(() => checkbox().click());
    expect(checkbox().checked).toBe(true);
    render(revisions);
    expect(checkbox().checked).toBe(false);
    expect(host.textContent).not.toContain(labels.allowReassignmentHint);
    await act(async () => {
      host.querySelector("button")!.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({});
  });

  it("keeps reassignment unchecked by default and sends revision-bound idempotent consent with stable key on retry", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "temporary" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);

    act(() => {
      root.render(
        createElement(TaskAgentActions, {
          slug: "demo",
          taskId: "task-1",
          taskNumber: 42,
          showSendToTriage: true,
          triageReassignment: {
            hasProtectedTarget: true,
            expectedInputRevision: 4,
            expectedTargetRevision: 2,
          },
          agents: [],
          labels,
        }),
      );
    });

    const checkboxContainer = host.querySelector(
      '[data-testid="send-to-triage-allow-reassignment"]',
    );
    const checkbox = (
      checkboxContainer instanceof HTMLInputElement
        ? checkboxContainer
        : checkboxContainer?.querySelector('input[type="checkbox"]')
    ) as HTMLInputElement;

    expect(checkbox).toBeTruthy();
    expect(checkbox.checked).toBe(false);

    act(() => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);
    expect(host.textContent).toContain(labels.allowReassignmentHint);

    const sendBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Send to triage"),
    );

    expect(sendBtn).toBeTruthy();

    await act(async () => {
      sendBtn!.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      sendBtn!.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));

    expect(firstBody).toMatchObject({
      allowReassignment: true,
      expectedInputRevision: 4,
      expectedTargetRevision: 2,
    });
    expect(typeof firstBody.idempotencyKey).toBe("string");
    expect(firstBody.idempotencyKey.length).toBeGreaterThan(0);
    expect(secondBody.idempotencyKey).toBe(firstBody.idempotencyKey);
  });

  it("reconciles stale selected agentId when the available agents list changes", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);

    const agentA = {
      id: "core:a",
      name: "Agent A",
      flowRef: null,
      kind: "operational" as const,
      workspace: "none" as const,
    };
    const agentB = {
      id: "core:b",
      name: "Agent B",
      flowRef: null,
      kind: "operational" as const,
      workspace: "none" as const,
    };

    act(() => {
      root.render(
        createElement(TaskAgentActions, {
          slug: "demo project",
          taskId: "task-1",
          taskNumber: 42,
          showSendToTriage: false,
          agents: [agentA, agentB],
          labels,
        }),
      );
    });

    // Remove Agent A on refresh -> Run agent must target Agent B instead of stale Agent A.
    act(() => {
      root.render(
        createElement(TaskAgentActions, {
          slug: "demo project",
          taskId: "task-1",
          taskNumber: 42,
          showSendToTriage: false,
          agents: [agentB],
          labels,
        }),
      );
    });

    const runBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Run agent"),
    )!;

    await act(async () => {
      runBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/demo%20project/agents/core%3Ab/launch",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
