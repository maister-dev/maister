// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const enMessages = JSON.parse(
  readFileSync(resolve("messages/en.json"), "utf8"),
) as { agentsAttach: Record<string, unknown> };
const ruMessages = JSON.parse(
  readFileSync(resolve("messages/ru.json"), "utf8"),
) as { agentsAttach: Record<string, unknown> };
const requestedAttachKeys = new Set<string>();

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) => {
    if (namespace === "agentsAttach") requestedAttachKeys.add(key);

    return `${namespace}.${key}`;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import {
  AgentsAttachPanel,
  type AttachedAgentRow,
} from "@/components/board/panels/agents-attach-panel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const ATTACHED: AttachedAgentRow = {
  linkId: "11111111-1111-4111-8111-111111111111",
  enabled: true,
  runnerOverrideId: null,
  branchBase: null,
  executionPolicyOverride: null,
  config: null,
  canReadBrain: false,
  canWriteBrain: false,
  memoryEnabled: true,
  crossProjectReach: false,
  schedulesRevision: 1,
  schedules: [],
  agent: {
    id: "aif:triager",
    name: "Triager",
    packageName: "aif",
    workspace: "none",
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

describe("AgentsAttachPanel — Detach confirmation and attach memory preservation", () => {
  it("requires ConfirmDeleteDialog before sending DELETE on Detach", async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    vi.stubGlobal("fetch", fetcher);

    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () =>
      root.render(
        createElement(AgentsAttachPanel, {
          slug: "demo",
          canManage: true,
          attached: [ATTACHED],
          available: [],
          runners: [],
          eventKinds: [],
        }),
      ),
    );

    const detachBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "agentsAttach.detach",
    )!;

    await act(async () => detachBtn.click());
    expect(fetcher).not.toHaveBeenCalled();

    const confirmDialog = document.querySelector<HTMLElement>(
      '[data-testid="agent-detach-confirm"]',
    );

    expect(confirmDialog).not.toBeNull();

    const confirmBtn = [...confirmDialog!.querySelectorAll("button")].find(
      (b) => b.textContent === "agentsAttach.detach",
    )!;

    await act(async () => confirmBtn.click());
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "/api/projects/demo/agents/aif%3Atriager",
    );
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe("DELETE");
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({});

    for (const key of ["detachTitle", "detachBody", "detachBodyAssigned", "cancel", "detach"]) {
      expect(enMessages.agentsAttach, `en.json missing agentsAttach.${key}`).toHaveProperty(key);
      expect(ruMessages.agentsAttach, `ru.json missing agentsAttach.${key}`).toHaveProperty(key);
    }
    for (const key of requestedAttachKeys) {
      expect(enMessages.agentsAttach, `en.json missing agentsAttach.${key}`).toHaveProperty(key);
      expect(ruMessages.agentsAttach, `ru.json missing agentsAttach.${key}`).toHaveProperty(key);
    }
  });

  it("R16: sends clearAssignedTasks=true when detaching an agent with assigned tasks", async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    vi.stubGlobal("fetch", fetcher);

    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () =>
      root.render(
        createElement(AgentsAttachPanel, {
          slug: "demo",
          canManage: true,
          attached: [
            {
              ...ATTACHED,
              taskParticipation: "manual",
              taskAssignment: {
                eligible: true,
                canParticipate: true,
                blockers: [],
                assignedTaskCount: 2,
                activeAssignedTaskCount: 0,
              },
            },
          ],
          available: [],
          runners: [],
          eventKinds: [],
        }),
      ),
    );

    const detachBtn = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "agentsAttach.detach",
    )!;

    await act(async () => detachBtn.click());
    const confirmDialog = document.querySelector<HTMLElement>(
      '[data-testid="agent-detach-confirm"]',
    )!;

    expect(confirmDialog.textContent).toContain("agentsAttach.detachBodyAssigned");

    const confirmBtn = [...confirmDialog.querySelectorAll("button")].find(
      (b) => b.textContent === "agentsAttach.detach",
    )!;

    await act(async () => confirmBtn.click());
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      clearAssignedTasks: true,
    });
  });

  it("omits memoryEnabled and memoryWritePolicy on initial attach PATCH so package defaults survive", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ review: { revision: 1 } }), {
          status: 201,
        });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    vi.stubGlobal("fetch", fetcher);

    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () =>
      root.render(
        createElement(AgentsAttachPanel, {
          slug: "demo",
          canManage: true,
          attached: [],
          available: [
            {
              id: "aif:reviewer",
              name: "Reviewer",
              packageName: "aif",
              recommended: null,
              configSchema: null,
            },
          ],
          runners: [],
          eventKinds: [],
        }),
      ),
    );

    const attachBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("agentsAttach.attach"),
    )!;

    await act(async () => attachBtn.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect(dialog.querySelector('[data-testid="memory-enabled"]')).toBeNull();

    const saveBtn = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === "agentsAttach.save",
    )!;

    await act(async () => saveBtn.click());

    const patchCall = fetcher.mock.calls.find(
      ([, init]) => init?.method === "PATCH",
    );

    expect(patchCall).toBeDefined();
    const patchBody = JSON.parse(String(patchCall![1]!.body)) as Record<
      string,
      unknown
    >;

    expect(patchBody).not.toHaveProperty("memoryEnabled");
    expect(patchBody).not.toHaveProperty("memoryWritePolicy");
  });
});
