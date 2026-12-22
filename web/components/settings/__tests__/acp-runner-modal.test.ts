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
