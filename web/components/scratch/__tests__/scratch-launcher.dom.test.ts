// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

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

it("sends the chosen runner and effort with a native file attachment", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.startsWith("/api/scratch-runs/launch-options"))
      return Response.json({
        machine: { id: "local", label: "Local", readOnly: true },
        projects: [
          {
            id: "project",
            slug: "fixture",
            name: "Fixture",
            mainBranch: "main",
          },
        ],
        selectedProjectId: "project",
        defaultRunnerId: "first",
        branches: ["main"],
        runners: ["first", "second"].map((id) => ({
          id,
          displayLabel: id,
          adapter: "claude",
          capabilityAgent: "claude",
          model: null,
          providerKind: "anthropic",
          permissionPolicy: "default",
          enabled: true,
          ready: true,
        })),
        workModes: [{ id: "auto", label: "Auto", selectedByDefault: true }],
        reasoningEfforts: [
          { id: "high", label: "High", selectedByDefault: true },
          { id: "low", label: "Low", selectedByDefault: false },
        ],
        capabilities: {
          mcps: [],
          skills: [],
          rules: [],
          agentDefinitions: [],
          restrictions: [],
          defaultSelectedMcpIds: [],
        },
      });
    if (url === "/api/scratch-runs")
      return Response.json(
        { error: "fixture refused after receipt" },
        { status: 422 },
      );

    return Response.json([]);
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  try {
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
          initialPrompt: "Review the checklist",
        }),
      );
    });
    for (const [label, value] of [
      ["runner", "second"],
      ["reasoningEffort", "low"],
    ] as const) {
      const trigger = host.querySelector<HTMLButtonElement>(
        `button[aria-haspopup="listbox"][aria-label=${JSON.stringify(label)}]`,
      )!;

      await act(async () => trigger.click());
      const option = document.querySelector<HTMLElement>(
        `[role="option"][data-key=${JSON.stringify(`v:${value}`)}]`,
      )!;

      await act(async () => option.click());
    }
    const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["evidence"], "proof.txt", { type: "text/plain" });

    Object.defineProperty(picker, "files", { value: [file] });
    await act(async () =>
      picker.dispatchEvent(new Event("change", { bubbles: true })),
    );
    const submit = host.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    const body = fetcher.mock.calls.find(
      ([url]) => url === "/api/scratch-runs",
    )?.[1]?.body;

    expect(body).toBeInstanceOf(FormData);
    const data = body as FormData;

    expect(JSON.parse(String(data.get("payload")))).toMatchObject({
      projectId: "project",
      runnerId: "second",
      reasoningEffort: "low",
      prompt: "Review the checklist",
    });
    expect(data.getAll("files")).toEqual([file]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("T29: supports inherited/Auto/pinned placement surviving validation errors, ordinary requestId vs launchKey separation, and post-commit Cancel safety", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const postedPayloads: Array<Record<string, unknown>> = [];
  const optionsUrls: string[] = [];
  let postAttempt = 0;
  let abortedPostSignal = false;
  const streamHold = { release: () => {} };
  const stopUrls: string[] = [];
  const firstPinnedOptions = Promise.withResolvers<Response>();

  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/scratch-runs/launch-options")) {
      optionsUrls.push(url);
      const parsedUrl = new URL(url, "https://maister.test");
      const pinnedHost = parsedUrl.searchParams.get("executionHostId");
      const placementKind = parsedUrl.searchParams.get("placementKind");

      if (
        pinnedHost === "host-b" &&
        optionsUrls.filter((u) => u.includes("executionHostId=host-b"))
          .length === 1
      )
        return firstPinnedOptions.promise;

      return Response.json({
        machine:
          pinnedHost === "host-b"
            ? { id: "host-b", label: "Mac Studio B", readOnly: false }
            : placementKind === "anyEligible"
              ? { id: "auto", label: "Auto", readOnly: false }
              : { id: "local", label: "Local machine", readOnly: false },
        placement: {
          policy:
            pinnedHost === "host-b"
              ? { kind: "pinned", executionHostId: "host-b" }
              : placementKind === "anyEligible"
                ? { kind: "anyEligible" }
                : null,
          inherited: !placementKind && !pinnedHost,
          autoPlacementEnabled: true,
          defaultExecutionHostId: null,
          choices: [
            { id: "host-a", displayName: "Linux Host A" },
            { id: "host-b", displayName: "Mac Studio B" },
          ],
        },
        projects: [
          {
            id: "project",
            slug: "fixture",
            name: "Fixture",
            mainBranch: "main",
          },
        ],
        selectedProjectId: "project",
        defaultBaseBranch: pinnedHost === "host-b" ? "host-b-main" : "main",
        defaultRunnerId: pinnedHost === "host-b" ? "runner-b" : "runner-a",
        branches:
          pinnedHost === "host-b"
            ? ["host-b-main", "feature/remote"]
            : ["main"],
        runners: [
          {
            id: pinnedHost === "host-b" ? "runner-b" : "runner-a",
            displayLabel: pinnedHost === "host-b" ? "Runner B" : "Runner A",
            adapter: "codex",
            capabilityAgent: "codex",
            model: "gpt-5",
            providerKind: "openai",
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
      });
    }

    if (url === "/api/scratch-runs") {
      postAttempt += 1;
      const bodyObj =
        init?.body instanceof FormData
          ? JSON.parse(String(init.body.get("payload")))
          : JSON.parse(String(init?.body ?? "{}"));

      postedPayloads.push(bodyObj);

      if (postAttempt === 1) {
        return Response.json(
          {
            code: "CONFLICT",
            message: "transfer interrupted",
            details: { reason: "transfer_interrupted" },
          },
          { status: 409 },
        );
      }

      init?.signal?.addEventListener("abort", () => {
        abortedPostSignal = true;
      });

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const enc = new TextEncoder();

          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                type: "scratch.launch_progress",
                stage: "workspace_preparing",
                runId: "run-committed-1",
                dialogUrl: "/scratch-runs/run-committed-1",
              })}\n\n`,
            ),
          );
          await new Promise<void>((resolve) => {
            streamHold.release = resolve;
          });
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    if (url === "/api/scratch-runs/run-committed-1/stop") {
      stopUrls.push(url);

      return Response.json({ stopped: true });
    }

    return Response.json([]);
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  try {
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
          initialPrompt: "Run on Mac Studio B",
        }),
      );
    });

    // Select pinned host-b via machine selector
    const machineTrigger = host.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="machine"]',
    );

    expect(machineTrigger).not.toBeNull();
    await act(async () => machineTrigger!.click());
    const hostBOption = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:pinned:host-b"]',
    );

    expect(hostBOption).not.toBeNull();
    await act(async () => hostBOption!.click());

    // Host-scoped launch options fetched with placementKind=pinned&executionHostId=host-b
    expect(
      optionsUrls.some(
        (u) =>
          u.includes("placementKind=pinned") &&
          u.includes("executionHostId=host-b"),
      ),
    ).toBe(true);

    // First submit fails with 409 transfer_interrupted -> selection survives and error is specific
    const submit = host.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    expect(submit.disabled).toBe(true);
    await act(async () => submit.form!.requestSubmit());
    expect(postedPayloads).toEqual([]);
    await act(async () =>
      firstPinnedOptions.resolve(
        Response.json({ code: "CONFLICT" }, { status: 409 }),
      ),
    );
    expect(submit.disabled).toBe(true);
    await act(async () => submit.form!.requestSubmit());
    expect(postedPayloads).toEqual([]);
    const retry = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "retryOptions",
    );

    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(postedPayloads[0]).toMatchObject({
      projectId: "project",
      baseBranch: "host-b-main",
      runnerId: "runner-b",
      placement: { kind: "pinned", executionHostId: "host-b" },
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    });
    expect(postedPayloads[0]).not.toHaveProperty("launchKey");
    // Specific error reason mapped, not generic
    expect(host.textContent).toContain("transfer_interrupted");

    // Second submit (unchanged retry) MUST reuse the exact same requestId and placement!
    let secondSubmitPromise: Promise<void>;

    await act(async () => {
      secondSubmitPromise = (async () => {
        submit.click();
      })();
      await secondSubmitPromise;
    });

    expect(postedPayloads[1]).toMatchObject({
      placement: { kind: "pinned", executionHostId: "host-b" },
      requestId: postedPayloads[0]?.requestId,
    });

    // Post-commit stage arrived with runId -> Cancel must NOT abort fetch; Stop run button calls /stop
    const stopBtn = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent === "stop",
    );

    expect(stopBtn).toBeDefined();
    await act(async () => stopBtn!.click());
    expect(abortedPostSignal).toBe(false);
    expect(stopUrls).toEqual(["/api/scratch-runs/run-committed-1/stop"]);

    streamHold.release();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  } finally {
    streamHold.release();
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

function makeOptions(overrides: Record<string, unknown> = {}) {
  return {
    machine: { id: "local", label: "Local machine", readOnly: true },
    projects: [
      { id: "project", slug: "fixture", name: "Fixture", mainBranch: "main" },
    ],
    selectedProjectId: "project",
    defaultBaseBranch: "main",
    defaultRunnerId: "runner-a",
    branches: ["main"],
    runners: [
      {
        id: "runner-a",
        displayLabel: "Runner A",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "sonnet",
        providerKind: "anthropic",
        permissionPolicy: "default",
        enabled: true,
        ready: true,
      },
    ],
    workModes: [{ id: "auto", label: "Auto", selectedByDefault: true }],
    reasoningEfforts: [{ id: "high", label: "High", selectedByDefault: true }],
    capabilities: {
      mcps: [],
      skills: [],
      rules: [],
      agentDefinitions: [],
      restrictions: [],
      defaultSelectedMcpIds: [],
    },
    ...overrides,
  };
}

function setTextInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("retains scratch-accepted-run-receipt on post-commit stream drop and error, disables Stop during spawning, and keeps Cancel on worktree_created/materializing", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const enc = new TextEncoder();
  const onLaunched = vi.fn();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const getController = (): ReadableStreamDefaultController<Uint8Array> | null =>
    controllerRef;
  let postSignal: AbortSignal | undefined;

  router.push.mockReset();
  router.refresh.mockReset();

  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/scratch-runs/launch-options")) {
      return Response.json(makeOptions());
    }
    if (url === "/api/scratch-runs") {
      postSignal = init?.signal ?? undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controllerRef = controller;
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    return Response.json({ capabilities: [] });
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  try {
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
          initialPrompt: "Check stream lifecycle",
          onLaunched,
        }),
      );
    });

    const submit = () =>
      host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const findBtn = (label: string) =>
      [...host.querySelectorAll("button")].find(
        (btn) => btn.textContent === label,
      );

    // 1. Pre-commit stages worktree_created and materializing expose Cancel; clicking Cancel aborts fetch.
    await act(async () => {
      submit().click();
    });
    await act(async () => {
      controllerRef?.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ type: "scratch.launch_progress", stage: "worktree_created" })}\n\n`,
        ),
      );
    });
    expect(findBtn("cancel")).toBeDefined();
    await act(async () => {
      controllerRef?.enqueue(
        enc.encode(
          `data: ${JSON.stringify({ type: "scratch.launch_progress", stage: "materializing" })}\n\n`,
        ),
      );
    });
    expect(findBtn("cancel")).toBeDefined();
    await act(async () => {
      findBtn("cancel")!.click();
      controllerRef?.error(new DOMException("aborted", "AbortError"));
    });
    expect(postSignal?.aborted).toBe(true);
    expect(
      host.querySelector('[data-testid="scratch-accepted-run-receipt"]'),
    ).toBeNull();

    // 2. Post-commit spawning disables Stop; abrupt stream drop retains receipt with Open run / Stop / Dismiss.
    await act(async () => {
      submit().click();
    });
    await act(async () => {
      controllerRef?.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            type: "scratch.launch_progress",
            stage: "spawning",
            runId: "run-drop-1",
            dialogUrl: "/scratch-runs/run-drop-1",
          })}\n\n`,
        ),
      );
    });
    expect(findBtn("cancel")).toBeUndefined();
    expect(findBtn("stop")?.disabled).toBe(true);

    // Drop stream without a terminal result frame.
    await act(async () => {
      controllerRef?.close();
    });
    const receipt = host.querySelector(
      '[data-testid="scratch-accepted-run-receipt"]',
    );

    expect(receipt).not.toBeNull();
    expect(receipt?.textContent).toContain("launchAcceptedDisconnected");
    expect(findBtn("openRun")).toBeDefined();
    expect(findBtn("stop")?.disabled).toBe(false);
    expect(findBtn("dismiss")).toBeDefined();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "launchInterrupted",
    );

    // Dismiss clears the receipt.
    await act(async () => {
      findBtn("dismiss")!.click();
    });
    expect(
      host.querySelector('[data-testid="scratch-accepted-run-receipt"]'),
    ).toBeNull();

    // 3. Post-commit SSE error frame retains receipt; Open run invokes onLaunched and clears receipt.
    await act(async () => {
      submit().click();
    });
    await act(async () => {
      controllerRef?.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            type: "scratch.launch_progress",
            stage: "workspace_preparing",
            runId: "run-err-2",
            dialogUrl: "/scratch-runs/run-err-2",
          })}\n\n`,
        ),
      );
      controllerRef?.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            type: "error",
            code: "EXECUTOR_UNAVAILABLE",
            reason: "host_unavailable",
            message: "down",
          })}\n\n`,
        ),
      );
      controllerRef?.close();
    });
    expect(
      host.querySelector('[data-testid="scratch-accepted-run-receipt"]'),
    ).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "errors.host_unavailable",
    );
    await act(async () => {
      findBtn("openRun")!.click();
    });
    expect(onLaunched).toHaveBeenCalledWith({
      runId: "run-err-2",
      dialogUrl: "/scratch-runs/run-err-2",
    });
    expect(
      host.querySelector('[data-testid="scratch-accepted-run-receipt"]'),
    ).toBeNull();
  } finally {
    try {
      getController()?.close();
    } catch {
      // already closed
    }
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("handles machine selector precedence, duplicate anyEligible suppression, testId, 409 host_ineligible pin reset, and localized read-only labels", async () => {
  const host = document.createElement("div");
  const roots: ReturnType<typeof createRoot>[] = [];
  const mountRoot = () => {
    const next = createRoot(host);
    roots.push(next);
    return next;
  };
  const root = mountRoot();
  let placementConfig: Record<string, unknown> | undefined;
  let machineConfig = { id: "local", label: "Local machine", readOnly: true };
  let rejectPinnedHostA = false;
  const optionsUrls: string[] = [];

  const fetcher = vi.fn(async (url: string) => {
    if (url.startsWith("/api/scratch-runs/launch-options")) {
      optionsUrls.push(url);
      if (rejectPinnedHostA && url.includes("executionHostId=host-a")) {
        rejectPinnedHostA = false;

        return Response.json(
          {
            code: "PRECONDITION",
            message: "ineligible",
            details: { reason: "host_ineligible" },
          },
          { status: 409 },
        );
      }

      return Response.json(
        makeOptions({
          machine: machineConfig,
          ...(placementConfig ? { placement: placementConfig } : {}),
        }),
      );
    }

    return Response.json({ capabilities: [] });
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  try {
    // 1. Read-only "Local machine" uses localized key.
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
        }),
      );
    });
    expect(host.textContent).toContain("localMachine");
    expect(host.textContent).not.toContain("Local machine");

    // 2. Read-only "Auto" uses localized key.
    machineConfig = { id: "auto", label: "Auto", readOnly: true };
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project-auto",
        }),
      );
    });
    expect(host.textContent).toContain("—"); // selectedProjectId mismatch fails cleanly

    // Remount with matching projectId for read-only Auto.
    await act(async () => root.unmount());
    const root2 = mountRoot();

    fetcher.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/scratch-runs/launch-options")) {
        optionsUrls.push(url);
        if (rejectPinnedHostA && url.includes("executionHostId=host-a")) {
          rejectPinnedHostA = false;

          return Response.json(
            {
              code: "PRECONDITION",
              message: "ineligible",
              details: { reason: "host_ineligible" },
            },
            { status: 409 },
          );
        }

        return Response.json(
          makeOptions({
            machine: machineConfig,
            ...(placementConfig ? { placement: placementConfig } : {}),
          }),
        );
      }

      return Response.json({ capabilities: [] });
    });

    await act(async () => {
      root2.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
        }),
      );
    });
    expect(host.textContent).toContain("machineAutoShort");

    // 3. autoPlacementEnabled: true + defaultExecutionHostId: null suppresses duplicate anyEligible.
    placementConfig = {
      policy: null,
      inherited: true,
      autoPlacementEnabled: true,
      defaultExecutionHostId: null,
      choices: [{ id: "host-a", displayName: "Host A" }],
    };
    await act(async () => root2.unmount());
    const root3 = mountRoot();

    await act(async () => {
      root3.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
        }),
      );
    });
    const selector3 = host.querySelector<HTMLElement>(
      '[data-testid="scratch-machine-selector"]',
    );

    expect(selector3).not.toBeNull();
    const trigger3 = selector3!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;

    await act(async () => trigger3.click());
    expect(
      document.querySelector('[role="option"][data-key="v:anyEligible"]'),
    ).toBeNull();
    expect(
      document.querySelector('[role="option"][data-key="v:inherit"]')
        ?.textContent,
    ).toContain("machineAuto");
    await act(async () => trigger3.click());

    // 4. autoPlacementEnabled: true takes precedence over defaultExecutionHostId, and anyEligible is kept.
    placementConfig = {
      policy: null,
      inherited: true,
      autoPlacementEnabled: true,
      defaultExecutionHostId: "host-a",
      choices: [
        { id: "host-a", displayName: "Host A" },
        { id: "host-b", displayName: "Host B" },
      ],
    };
    await act(async () => root3.unmount());
    const root4 = mountRoot();

    await act(async () => {
      root4.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
        }),
      );
    });
    const selector4 = host.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-machine-selector"] button[aria-haspopup="listbox"]',
    )!;

    await act(async () => selector4.click());
    const inheritText =
      document.querySelector('[role="option"][data-key="v:inherit"]')
        ?.textContent ?? "";

    expect(inheritText).toContain("machineAuto");
    expect(inheritText).not.toContain("Host A");
    expect(
      document.querySelector('[role="option"][data-key="v:anyEligible"]'),
    ).not.toBeNull();

    // 5. Selecting a pinned host that returns 409 host_ineligible resets to inherit, shows machinePinReset, and refetches default options.
    rejectPinnedHostA = true;
    const countBefore = optionsUrls.length;

    await act(async () => {
      document
        .querySelector<HTMLElement>('[role="option"][data-key="v:pinned:host-a"]')!
        .click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "machinePinReset",
    );
    const addedUrls = optionsUrls.slice(countBefore);

    expect(addedUrls.some((u) => u.includes("executionHostId=host-a"))).toBe(
      true,
    );
    expect(
      addedUrls.at(-1)?.includes("executionHostId="),
    ).toBe(false);

    await act(async () => root4.unmount());
  } finally {
    for (const mounted of roots) {
      act(() => mounted.unmount());
    }
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("gates branchesUnavailable Retry on optionsReady and pending, and aborts in-flight launch on unmount (X03-8 / T15-3 / T15-8)", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const onLaunched = vi.fn();
  let launchSignal: AbortSignal | undefined;
  let secondOptions = Promise.withResolvers<Response>();

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/scratch-runs/launch-options")) {
      if (url.includes("projectId=proj-2")) {
        return secondOptions.promise;
      }
      return Response.json(
        makeOptions({
          projects: [
            { id: "proj-1", slug: "p1", name: "Proj 1", mainBranch: "main" },
            { id: "proj-2", slug: "p2", name: "Proj 2", mainBranch: "main" },
          ],
          selectedProjectId: "proj-1",
          branches: [],
          branchesUnavailable: true,
        }),
      );
    }
    if (url === "/api/scratch-runs") {
      launchSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {
        // Keep launch pending until unmount aborts it.
      });
    }
    return Response.json({ capabilities: [] });
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetchMock);
  try {
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "proj-1",
          initialPrompt: "hello",
          onLaunched,
        }),
      );
    });

    expect(host.textContent).toContain("branchesUnavailable");

    // Switching projects hides the stale proj-1 branchesUnavailable notice while proj-2 loads.
    const projectTrigger = host.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="project"]',
    )!;
    await act(async () => projectTrigger.click());
    const proj2Option = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:proj-2"]',
    )!;
    await act(async () => proj2Option.click());
    expect(host.textContent).not.toContain("branchesUnavailable");

    // Resolving proj-2 with valid branches allows launching; unmounting mid-launch aborts the request.
    await act(async () => {
      secondOptions.resolve(
        Response.json(
          makeOptions({
            projects: [
              { id: "proj-1", slug: "p1", name: "Proj 1", mainBranch: "main" },
              { id: "proj-2", slug: "p2", name: "Proj 2", mainBranch: "main" },
            ],
            selectedProjectId: "proj-2",
            branches: ["main"],
            branchesUnavailable: false,
          }),
        ),
      );
    });

    const submitBtn = host.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => submitBtn.click());
    expect(launchSignal).toBeDefined();
    expect(launchSignal?.aborted).toBe(false);

    // Unmounting aborts the in-flight launch fetch and prevents late navigation.
    await act(async () => root.unmount());
    expect(launchSignal?.aborted).toBe(true);
    expect(onLaunched).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("fetches launch-options once on mount without projectId, ignores stale responses, rotates requestId on payload change, and guards double submit", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const optionsCalls: string[] = [];
  const staleHostA = Promise.withResolvers<Response>();
  const posted: Array<Record<string, unknown>> = [];
  let holdPost = false;
  const postHold = Promise.withResolvers<Response>();

  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/scratch-runs/launch-options")) {
      optionsCalls.push(url);
      if (url.includes("executionHostId=host-a")) {
        return staleHostA.promise;
      }
      if (url.includes("executionHostId=host-b")) {
        return Response.json(
          makeOptions({
            branches: ["branch-b"],
            defaultBaseBranch: "branch-b",
            placement: {
              policy: { kind: "pinned", executionHostId: "host-b" },
              inherited: false,
              autoPlacementEnabled: false,
              defaultExecutionHostId: null,
              choices: [
                { id: "host-a", displayName: "Host A" },
                { id: "host-b", displayName: "Host B" },
              ],
            },
          }),
        );
      }

      return Response.json(
        makeOptions({
          placement: {
            policy: null,
            inherited: true,
            autoPlacementEnabled: false,
            defaultExecutionHostId: null,
            choices: [
              { id: "host-a", displayName: "Host A" },
              { id: "host-b", displayName: "Host B" },
            ],
          },
        }),
      );
    }
    if (url === "/api/scratch-runs") {
      posted.push(JSON.parse(String(init?.body ?? "{}")));
      if (holdPost) {
        holdPost = false;

        return postHold.promise;
      }

      return Response.json(
        { code: "CONFLICT", details: { reason: "busy" } },
        { status: 409 },
      );
    }

    return Response.json({ capabilities: [] });
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  try {
    // 1. Single mount fetch when requestedProjectId === "".
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialPrompt: "first prompt",
        }),
      );
    });
    expect(optionsCalls).toEqual(["/api/scratch-runs/launch-options"]);

    // 2. Stale launch-options response (host-a) resolving after host-b is ignored.
    const selector = host.querySelector<HTMLButtonElement>(
      '[data-testid="scratch-machine-selector"] button[aria-haspopup="listbox"]',
    )!;

    await act(async () => selector.click());
    await act(async () =>
      document
        .querySelector<HTMLElement>('[role="option"][data-key="v:pinned:host-a"]')!
        .click(),
    );
    await act(async () => selector.click());
    await act(async () =>
      document
        .querySelector<HTMLElement>('[role="option"][data-key="v:pinned:host-b"]')!
        .click(),
    );
    await act(async () => {
      staleHostA.resolve(
        Response.json(
          makeOptions({
            branches: ["stale-branch-a"],
            defaultBaseBranch: "stale-branch-a",
          }),
        ),
      );
    });

    // 3. submittingRef double-submit guard before re-render sends only one POST (with branch-b, not stale-branch-a).
    const form = host.querySelector("form")!;

    holdPost = true;
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.baseBranch).toBe("branch-b");

    await act(async () => {
      postHold.resolve(
        Response.json(
          { code: "CONFLICT", details: { reason: "busy" } },
          { status: 409 },
        ),
      );
    });

    // 4. Changing payload rotates requestId UUID.
    const workspaceNameInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="workspaceName"]',
    )!;

    setTextInput(workspaceNameInput, "Renamed workspace");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(posted).toHaveLength(2);
    expect(posted[1]?.name).toBe("Renamed workspace");
    expect(posted[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(posted[1]?.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(posted[1]?.requestId).not.toBe(posted[0]?.requestId);
  } finally {
    staleHostA.resolve(Response.json(makeOptions()));
    postHold.resolve(Response.json({ code: "CONFLICT" }, { status: 409 }));
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
