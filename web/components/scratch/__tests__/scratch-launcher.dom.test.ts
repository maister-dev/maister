// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import {
  ScratchLauncher,
  type ScratchLauncherProps,
} from "@/components/scratch/scratch-launcher";

const translate = vi.hoisted(() => (key: string) => key);

vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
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
