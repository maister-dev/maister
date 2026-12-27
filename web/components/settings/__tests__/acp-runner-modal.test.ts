// @vitest-environment jsdom

import type { ReactElement } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/settings",
}));

import {
  AcpRunnerModal,
  type PresetRow,
  type RunnerRow,
} from "@/components/settings/acp-runner-modal";

const codexPreset: PresetRow = {
  id: "codex-openai",
  adapter: "codex",
  model: "gpt-5-codex",
  provider: { kind: "openai" },
  permissionPolicy: "default",
};

const claudeRunner: RunnerRow = {
  id: "claude-code",
  adapter: "claude",
  capabilityAgent: "claude",
  model: "claude-sonnet-4-6",
  provider: { kind: "anthropic" },
  permissionPolicy: "default",
  readinessStatus: "Ready",
  readinessReasons: [],
  enabled: true,
  env: { ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV" },
};

const geminiVertexRunner: RunnerRow = {
  id: "gemini-vertex",
  adapter: "gemini",
  capabilityAgent: "gemini",
  model: "gemini-2.5-pro",
  provider: {
    kind: "google_vertex",
    projectId: "maister-prod",
    location: "us-central1",
    apiKey: "env:GOOGLE_API_KEY",
  },
  permissionPolicy: "default",
  readinessStatus: "NotReady",
  readinessReasons: [],
  enabled: true,
};

const agyRunner: RunnerRow = {
  id: "agy-native",
  adapter: "agy",
  capabilityAgent: "agy",
  model: "gemini-4-neon",
  provider: { kind: "agent_native" },
  permissionPolicy: "default",
  readinessStatus: "NotReady",
  readinessReasons: [],
  enabled: true,
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(element: ReactElement): Promise<string> {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => root.render(element));

    return document.body.innerHTML.replace("<div></div>", "");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("AcpRunnerModal", () => {
  it("shows runner isolation and its activation restriction for the authorized editor", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "edit",
        runner: {
          ...claudeRunner,
          isolation: { version: 1, revision: 3, value: { network: "none" } },
        },
        presets: [],
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("isolationRunner");
    expect(markup).toContain("isolationRequiredUnavailable");
  });

  it("renders the create form with id/model fields and a preset picker", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "create",
        presets: [codexPreset],
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("createRunnerTitle");
    expect(markup).toContain("fieldId");
    expect(markup).toContain("fieldModel");
    expect(markup).toContain("fromPreset");
    expect(markup).toContain('value="v:gemini"');
    expect(markup).toContain('value="v:opencode"');
    expect(markup).toContain('value="v:agy"');
    // the model field is the discovery-backed input + suggestion affordances
    expect(markup).toContain('aria-label="fieldModel"');
    expect(markup).toContain("modelSuggestions.refresh");
  });

  it("prefills the create form from an agy-native preset", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "create",
        presets: [
          {
            id: "agy-native",
            adapter: "agy",
            model: "gemini-4-neon",
            provider: { kind: "agent_native" },
            permissionPolicy: "default",
          },
        ],
        initialPresetId: "agy-native",
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain('value="gemini-4-neon"');
    expect(markup).toContain("policyDangerous");
    expect(markup).not.toContain("fieldBaseUrl");
  });

  it("prefills the create form from initialPresetId (Use-prefill)", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "create",
        presets: [codexPreset],
        initialPresetId: "codex-openai",
        onClose() {},
        onSaved() {},
      }),
    );

    // Model seeded from the preset (empty without prefill).
    expect(markup).toContain("gpt-5-codex");
    // The openai provider-kind option only exists for the codex adapter, so
    // its presence proves the adapter was seeded to codex.
    expect(markup).toContain('value="v:openai"');
  });

  it("renders the edit form with delete affordance and the runner's values", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "edit",
        runner: claudeRunner,
        presets: [],
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("editRunnerTitle");
    expect(markup).toContain("deleteRunner");
    expect(markup).toContain("claude-sonnet-4-6");
    expect(markup).toContain("claude-code");
    expect(markup).toContain("fieldEnv");
    expect(markup).toContain("fieldEnvHint");
    expect(markup).toContain("ANTHROPIC_MODEL");
    expect(markup).toContain("env:CLAUDE_MODEL_ENV");
  });

  it("renders Gemini provider fields without Claude/Codex-only assumptions", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "edit",
        runner: geminiVertexRunner,
        presets: [],
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("gemini-vertex");
    expect(markup).toContain("google_vertex");
    expect(markup).toContain("fieldProjectId");
    expect(markup).toContain("fieldLocation");
    expect(markup).toContain("maister-prod");
    expect(markup).toContain("us-central1");
    expect(markup).toContain("env:GOOGLE_API_KEY");
  });

  it("offers dangerously_skip_permissions and setupHint.agy for an agy runner", async () => {
    const markup = await render(
      createElement(AcpRunnerModal, {
        mode: "edit",
        runner: agyRunner,
        presets: [],
        unavailableAdapters: ["agy"],
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("agy-native");
    expect(markup).toContain("Antigravity (agy)");
    expect(markup).toContain("agent_native");
    expect(markup).toContain('value="v:dangerously_skip_permissions"');
    expect(markup).toContain("setupHint.agy");
  });

  it("resets selected preset, provider fields, and permission policy when switching adapters", async () => {
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () =>
        root.render(
          createElement(AcpRunnerModal, {
            mode: "create",
            presets: [
              {
                id: "claude-router",
                adapter: "claude",
                model: "claude-sonnet-4-6",
                provider: {
                  kind: "anthropic_compatible",
                  baseUrl: "https://router.example/anthropic",
                  authToken: "env:ROUTER_TOKEN",
                },
                permissionPolicy: "dangerously_skip_permissions",
                env: { ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV" },
              },
            ],
            initialPresetId: "claude-router",
            onClose() {},
            onSaved() {},
          }),
        ),
      );

      const selects = Array.from(document.querySelectorAll("select"));
      const presetSelect = selects.find((el) =>
        Array.from(el.options).some((opt) => opt.value === "v:claude-router"),
      )!;
      const adapterSelect = selects.find((el) =>
        Array.from(el.options).some((opt) => opt.value === "v:agy"),
      )!;

      expect(presetSelect.value).toBe("v:claude-router");
      expect(document.body.innerHTML).toContain("fieldBaseUrl");
      expect(document.body.innerHTML).toContain("ANTHROPIC_MODEL");

      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;

      await act(async () => {
        valueSetter?.call(adapterSelect, "v:agy");
        adapterSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });

      expect(presetSelect.value).not.toBe("v:claude-router");
      expect(document.body.innerHTML).not.toContain("fieldBaseUrl");
      expect(document.body.innerHTML).not.toContain("ANTHROPIC_MODEL");
      expect(document.body.innerHTML).toContain('value="v:agent_native"');
      const policySelect = Array.from(document.querySelectorAll("select")).find(
        (el) =>
          Array.from(el.options).some(
            (opt) => opt.value === "v:dangerously_skip_permissions",
          ),
      )!;

      expect(policySelect.value).toBe("v:default");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

it("UT-UIB-21 uses a scrollable modal body and restores focus after Escape inside a field", async () => {
  const host = document.createElement("div");
  const opener = document.createElement("button");

  document.body.append(opener, host);
  const root = createRoot(host);
  const close = vi.fn(() => root.render(null));

  opener.focus();
  try {
    await act(async () =>
      root.render(
        createElement(AcpRunnerModal, {
          mode: "create",
          presets: [],
          onSaved: vi.fn(),
          onClose: close,
        }),
      ),
    );
    const dialog = document.querySelector<HTMLElement>(
      '[data-slot="modal-dialog"]',
    )!;
    const body = dialog.querySelector<HTMLElement>('[data-slot="modal-body"]')!;
    const input = body.querySelector<HTMLInputElement>('input[type="text"]')!;

    expect(body.className).toContain("overflow-y-auto");
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    opener.remove();
  }
});

describe("AcpRunnerModal isolation save, clear, and 409 recovery", () => {
  function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;

    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return Array.from(document.querySelectorAll("button")).find((button) =>
      button.textContent?.includes(label),
    );
  }

  it("saves and clears runner isolation policy with expectedRevision", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);
    const onSaved = vi.fn();
    const onClose = vi.fn();

    try {
      await act(async () =>
        root.render(
          createElement(AcpRunnerModal, {
            mode: "edit",
            runner: {
              ...claudeRunner,
              isolation: { version: 1, revision: 2, value: { network: "none" } },
            },
            presets: [],
            onSaved,
            onClose,
          }),
        ),
      );

      const textarea = document.querySelector("textarea");

      expect(textarea).not.toBeNull();
      await act(async () =>
        setTextarea(textarea!, '{"workspace":"repo_read"}'),
      );
      await act(async () => findButton("save")?.click());

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "/api/admin/acp-runners/claude-code",
      );
      expect(
        JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)),
      ).toMatchObject({
        isolation: { expectedRevision: 2, value: { workspace: "repo_read" } },
      });
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () =>
        root.render(
          createElement(AcpRunnerModal, {
            mode: "edit",
            runner: {
              ...claudeRunner,
              isolation: {
                version: 1,
                revision: 3,
                value: { workspace: "repo_read" },
              },
            },
            presets: [],
            onSaved,
            onClose,
          }),
        ),
      );

      const modeSelect = Array.from(document.querySelectorAll("select")).find(
        (el) =>
          Array.from(el.options).some((opt) => opt.value === "v:explicit"),
      )!;
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;

      await act(async () => {
        valueSetter?.call(modeSelect, "v:inherit");
        modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => findButton("save")?.click());

      expect(
        JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)),
      ).toMatchObject({
        isolation: { expectedRevision: 3, value: null },
      });
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("exposes Reload on 409 isolation_settings_revision_changed and preserves dirty drafts on same-revision rerenders", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          {
            code: "CONFLICT",
            details: { reason: "isolation_settings_revision_changed" },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          runners: [
            {
              ...claudeRunner,
              isolation: {
                version: 1,
                revision: 9,
                value: { network: "allowlist" },
              },
            },
          ],
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);
    const onRefresh = vi.fn();
    const onRunnerIsolationReloaded = vi.fn();
    const runnerV4: RunnerRow = {
      ...claudeRunner,
      isolation: { version: 1, revision: 4, value: { network: "none" } },
    };

    try {
      await act(async () =>
        root.render(
          createElement(AcpRunnerModal, {
            mode: "edit",
            runner: runnerV4,
            presets: [],
            onSaved: vi.fn(),
            onRefresh,
            onRunnerIsolationReloaded,
            onClose: vi.fn(),
          }),
        ),
      );

      const textarea = document.querySelector("textarea")!;

      await act(async () => setTextarea(textarea, '{"workspace":"worktree"}'));

      // Unrelated parent re-render with the same revision must keep dirty draft.
      await act(async () =>
        root.render(
          createElement(AcpRunnerModal, {
            mode: "edit",
            runner: { ...runnerV4 },
            presets: [],
            onSaved: vi.fn(),
            onRefresh,
            onRunnerIsolationReloaded,
            onClose: vi.fn(),
          }),
        ),
      );
      expect(document.querySelector("textarea")?.value).toBe(
        '{"workspace":"worktree"}',
      );

      await act(async () => findButton("save")?.click());

      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(findButton("save")?.disabled).toBe(true);
      const alert = document.querySelector('[role="alert"]');

      expect(alert?.textContent).toBe("isolation_settings_revision_changed");
      expect(alert?.className).toContain("text-danger");
      expect(alert?.className).not.toContain("text-amber-2");

      // R3-14: Parent re-render caused by onRefresh() delivering a newer server
      // revision MUST NOT wipe the user's unsaved draft or clear the conflict alert
      // until the user explicitly clicks Reload.
      await act(async () =>
        root.render(
          createElement(AcpRunnerModal, {
            mode: "edit",
            runner: {
              ...runnerV4,
              isolation: {
                version: 1,
                revision: 5,
                value: { network: "allowlist" },
              },
            },
            presets: [],
            onSaved: vi.fn(),
            onRefresh,
            onRunnerIsolationReloaded,
            onClose: vi.fn(),
          }),
        ),
      );
      expect(document.querySelector("textarea")?.value).toBe(
        '{"workspace":"worktree"}',
      );
      expect(findButton("save")?.disabled).toBe(true);
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        "isolation_settings_revision_changed",
      );

      const reloadButton = findButton("isolationReload");

      expect(reloadButton).toBeDefined();
      await act(async () => reloadButton?.click());

      expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/admin/acp-runners");
      expect(onRunnerIsolationReloaded).toHaveBeenCalledWith("claude-code", {
        version: 1,
        revision: 9,
        value: { network: "allowlist" },
      });
      expect(document.body.textContent).toContain("isolationRevision");
      expect(findButton("isolationReload")).toBeUndefined();
      expect(findButton("save")?.disabled).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
