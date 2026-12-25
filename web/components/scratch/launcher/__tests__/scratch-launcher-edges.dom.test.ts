// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deriveMachineSelectOptions,
  deriveReadOnlyMachineLabel,
} from "@/components/scratch/launcher/scratch-launcher-types";
import {
  ScratchLauncher,
  type ScratchLauncherProps,
} from "@/components/scratch/scratch-launcher";

const translate = vi.hoisted(
  () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
);
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));

vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function baseLaunchOptions() {
  return {
    machine: { id: "local", label: "Local", readOnly: true },
    projects: [
      { id: "project", slug: "fixture", name: "Fixture", mainBranch: "main" },
    ],
    selectedProjectId: "project",
    defaultRunnerId: "runner-1",
    branches: ["main"],
    runners: [
      {
        id: "runner-1",
        displayLabel: "Runner 1",
        adapter: "claude",
        capabilityAgent: "claude",
        model: null,
        providerKind: "anthropic",
        permissionPolicy: "default",
        enabled: true,
        ready: true,
      },
    ],
    workModes: [{ id: "auto", label: "Auto", selectedByDefault: true }],
    reasoningEfforts: [
      { id: "high", label: "High", selectedByDefault: true },
    ],
    capabilities: {
      mcps: [],
      skills: [],
      rules: [],
      agentDefinitions: [],
      restrictions: [],
      defaultSelectedMcpIds: [],
    },
  };
}

describe("ScratchLauncher edge cases", () => {
  it("prevents duplicate navigation when stopping an accepted launch before stream completion", async () => {
    const onLaunched = vi.fn();
    const streamGate = Promise.withResolvers<void>();
    const stopGate = Promise.withResolvers<Response>();

    const fetcher = vi.fn(async (url: string) => {
      if (url.startsWith("/api/scratch-runs/launch-options")) {
        return Response.json(baseLaunchOptions());
      }
      if (url === "/api/scratch-runs") {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const enc = new TextEncoder();

            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  type: "scratch.launch_progress",
                  stage: "workspace_preparing",
                  runId: "run-stop-race",
                  dialogUrl: "/scratch-runs/run-stop-race",
                })}\n\n`,
              ),
            );
            await streamGate.promise;
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  type: "scratch.launch_progress",
                  stage: "session_ready",
                  runId: "run-stop-race",
                  dialogUrl: "/scratch-runs/run-stop-race",
                })}\n\n`,
              ),
            );
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  type: "scratch.launch_result",
                  result: {
                    runId: "run-stop-race",
                    dialogUrl: "/scratch-runs/run-stop-race",
                  },
                })}\n\n`,
              ),
            );
            controller.close();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url === "/api/scratch-runs/run-stop-race/stop") {
        return stopGate.promise;
      }

      return Response.json({ capabilities: [] });
    });

    vi.stubGlobal("fetch", fetcher);
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);

    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
          initialPrompt: "Check race",
          onLaunched,
        }),
      );
    });

    const submit = host.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    await act(async () => submit.click());

    const receipt = host.querySelector(
      '[data-testid="scratch-accepted-run-receipt"]',
    );

    expect(receipt).not.toBeNull();

    const stopBtn = Array.from(receipt!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "stop",
    )!;

    const stopPromise = act(async () => {
      stopBtn.click();
    });

    stopGate.resolve(Response.json({ stopped: true }));
    await stopPromise;

    streamGate.resolve();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onLaunched).toHaveBeenCalledTimes(1);
    expect(onLaunched).toHaveBeenCalledWith({
      runId: "run-stop-race",
      dialogUrl: "/scratch-runs/run-stop-race",
    });
  });

  it("omits custom branchName in private visibility mode and includes it in project visibility mode", async () => {
    const submittedBodies: Array<Record<string, unknown>> = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/scratch-runs/launch-options")) {
        return Response.json(baseLaunchOptions());
      }
      if (url === "/api/scratch-runs") {
        submittedBodies.push(JSON.parse(String(init?.body ?? "{}")));

        return Response.json({ code: "PRECONDITION" }, { status: 409 });
      }

      return Response.json({ capabilities: [] });
    });

    vi.stubGlobal("fetch", fetcher);
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);

    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
          initialPrompt: "Branch visibility check",
        }),
      );
    });

    // Switch to project visibility, type a branch name, submit
    const projectBtn = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "visibility.project",
    )!;

    await act(async () => projectBtn.click());

    const branchInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="branchName"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    await act(async () => {
      setter.call(branchInput, "feat/shared-branch");
      branchInput.dispatchEvent(new Event("input", { bubbles: true }));
      branchInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const submit = host.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    await act(async () => submit.click());

    // Switch back to private visibility and submit again
    const privateBtn = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "visibility.private",
    )!;

    await act(async () => privateBtn.click());
    await act(async () => submit.click());

    expect(submittedBodies).toHaveLength(2);
    expect(submittedBodies[0]).toMatchObject({
      visibility: "project",
      branchName: "feat/shared-branch",
    });
    expect(submittedBodies[1]).toMatchObject({
      visibility: "private",
    });
    expect(submittedBodies[1]).not.toHaveProperty("branchName");
  });

  it("derives placement select options and read-only machine labels accurately", () => {
    const opts = deriveMachineSelectOptions(
      {
        policy: null,
        inherited: true,
        autoPlacementEnabled: true,
        defaultExecutionHostId: null,
        choices: [{ id: "h1", displayName: "Host 1" }],
      },
      {
        machineAuto: "Auto",
        machineInherited: (label) => `Default (${label})`,
        machineInheritedDefault: "Default",
      },
    );

    expect(opts).toEqual([
      { value: "inherit", label: "Default (Auto)" },
      { value: "pinned:h1", label: "Host 1" },
    ]);

    expect(
      deriveReadOnlyMachineLabel(
        { id: "local", label: "Local machine", readOnly: true },
        "ready",
        {
          loadingMachine: "Loading",
          machineAutoShort: "Auto",
          localMachine: "Local",
        },
      ),
    ).toBe("Local");
  });
});
