// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskAgentLaunchControl } from "@/components/agents/task-agent-launch-control";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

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

describe("TaskAgentLaunchControl auxiliary helper path (F10)", () => {
  it.each([
    { label: "assigned developer", agentId: "project-team:developer", workspace: "worktree" as const },
    { label: "separate helper agent", agentId: "project-team:analyst", workspace: "none" as const },
  ])(
    "always previews with helper=1 and submits to /api/projects/{slug}/agents/{agentId}/launch for $label",
    async ({ agentId, workspace }) => {
      const requestedUrls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          const parsedBody =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : undefined;

          requestedUrls.push({ method, url: input, body: parsedBody });

          if (input.startsWith("/api/task-launch-intents/options?")) {
            return Response.json({
              taskId: "task-1",
              taskRevision: 5,
              settingsToken: "helper-token-1",
              activeLaunch: null,
              qualification: null,
              isolation: { version: 1, slots: [] },
              target: {
                kind: "agent",
                agentId,
                workspace,
                targetBranch: "main",
                autoPromote: false,
                deliveryPolicy: {
                  strategy: "merge",
                  push: "never",
                  trigger: "manual",
                  targetBranch: "main",
                },
                sessions: [{ sessionName: "agent", model: "sonnet" }],
                runners: [
                  {
                    id: "r1",
                    adapter: "claude",
                    capabilityAgent: "claude",
                    model: "sonnet",
                    ready: true,
                    enabled: true,
                  },
                ],
              },
            });
          }

          if (
            input ===
              `/api/projects/demo/agents/${encodeURIComponent(agentId)}/launch` &&
            method === "POST"
          ) {
            return Response.json(
              {
                schemaVersion: 1,
                intentId: "helper-intent-1",
                taskId: "task-1",
                state: "queued",
                stateVersion: 1,
                basis: "manual",
                acceptedAt: "2026-12-30T10:00:00.000Z",
                taskRevision: 5,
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
                  agentId,
                  runnerIds: ["r1"],
                  baseCommit: null,
                  targetBranch: "main",
                  promotionMode: "local_merge",
                  autoPromote: false,
                },
              },
              { status: 202 },
            );
          }

          throw new Error(`Unexpected request: ${method} ${input}`);
        }),
      );

      act(() =>
        root.render(
          createElement(TaskAgentLaunchControl, {
            slug: "demo",
            taskId: "task-1",
            agentId,
            target: { kind: "agent", workspace },
            label: "Run agent",
          }),
        ),
      );

      const trigger = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "Run agent",
      )!;

      await act(async () => trigger.click());

      const optionsReq = requestedUrls.find((r) =>
        r.url.startsWith("/api/task-launch-intents/options?"),
      );

      expect(optionsReq).toBeDefined();
      const params = new URL(optionsReq!.url, "http://localhost").searchParams;

      expect(params.get("helper")).toBe("1");
      expect(params.get("agentId")).toBe(agentId);

      const submitBtn = [...document.querySelectorAll("button")].find(
        (b) => b.textContent === "launch.createRun",
      )!;

      await act(async () => submitBtn.click());

      const postReq = requestedUrls.find((r) => r.method === "POST");

      expect(postReq).toBeDefined();
      expect(postReq!.url).toBe(
        `/api/projects/demo/agents/${encodeURIComponent(agentId)}/launch`,
      );
      expect(postReq!.body).toMatchObject({
        taskId: "task-1",
        workspace,
        expectedTaskRevision: 5,
        expectedSettingsToken: "helper-token-1",
      });
      // Must NOT post to ordinary primary endpoint /api/task-launch-intents!
      expect(
        requestedUrls.some(
          (r) => r.url === "/api/task-launch-intents" && r.method === "POST",
        ),
      ).toBe(false);
    },
  );
});
