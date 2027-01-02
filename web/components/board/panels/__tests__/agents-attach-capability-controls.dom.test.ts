// @vitest-environment jsdom
import type { AgentSelectedSkillPin } from "@/lib/agents/capability-controls-schema";

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));

import { AttachCapabilityControls } from "@/components/board/panels/agents-attach-capability-controls";
import { AttachmentDeliveryControls } from "@/components/board/panels/attachment-delivery-controls";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const currentSkillPin: AgentSelectedSkillPin = {
  packageName: "core",
  attachmentId: "att-2",
  packageInstallId: "inst-2",
  resolvedRevision: "rev-2",
  bundleId: "core-skills",
  slug: "code-review",
  treeDigest: "a".repeat(64),
};

const driftedSkillPin: AgentSelectedSkillPin = {
  ...currentSkillPin,
  attachmentId: "att-1",
  packageInstallId: "inst-1",
  resolvedRevision: "rev-1",
  treeDigest: "b".repeat(64),
};

function Harness({
  onSnapshot,
  publish = false,
  flowBacked,
  availableSkills = [currentSkillPin],
}: {
  onSnapshot: (snap: Record<string, unknown>) => void;
  publish?: boolean;
  flowBacked?: boolean;
  availableSkills?: AgentSelectedSkillPin[];
}) {
  const [pins, setPins] = useState<AgentSelectedSkillPin[] | null>([
    driftedSkillPin,
  ]);
  const [toolAuth, setToolAuth] = useState<Record<string, unknown> | null>({
    allowedMcpServers: [],
  });
  const [nativeSubagent, setNativeSubagent] = useState<
    "inherited" | "allowed" | "forbidden"
  >("inherited");
  const [delivery, setDelivery] = useState<Record<string, unknown> | null>(
    null,
  );

  onSnapshot({ pins, toolAuth, nativeSubagent, delivery });

  return createElement(AttachCapabilityControls, {
    busy: false,
    flowBacked,
    availableSkills,
    selectedSkillDrift: [
      {
        kind: "package_upgraded",
        packageName: "core",
        bundleId: "core-skills",
        slug: "code-review",
      },
    ],
    inheritedSkillPins: [currentSkillPin],
    selectedSkillPins: pins,
    onSelectedSkillPinsChange: setPins,
    optionalMcpRefs: ["github"],
    toolAuthorityOverride: toolAuth as never,
    onToolAuthorityOverrideChange: setToolAuth as never,
    nativeSubagentPolicy: nativeSubagent,
    nativeSubagentProhibitionAvailable: true,
    onNativeSubagentPolicyChange: setNativeSubagent,
    deliveryPolicyOverride: delivery as never,
    projectDelivery: publish
      ? {
          flowBacked,
          mainBranch: "main",
          strategy: "merge",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
          allowedStrategies: null,
          allowAutoPush: true,
          allowAutoTrigger: true,
        }
      : {
          flowBacked,
          mainBranch: "main",
          strategy: "pull_request",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
          allowedStrategies: ["pull_request"],
          allowAutoPush: false,
          allowAutoTrigger: false,
        },
    onDeliveryPolicyOverrideChange: setDelivery as never,
  });
}

function findInputByTestId(
  host: HTMLElement,
  testId: string,
): HTMLInputElement {
  const el = host.querySelector(`[data-testid="${testId}"]`);
  const input =
    el instanceof HTMLInputElement ? el : el?.querySelector("input");

  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`Input not found for data-testid="${testId}"`);
  }

  return input;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;

  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AttachCapabilityControls (F19)", () => {
  it.each(["merge", "rebase_merge", "ai_rebase_merge", "pull_request"] as const)(
    "allows only local automatic delivery with automatic pushes disabled (%s)",
    async (strategy) => {
      const host = document.createElement("div");
      const root = createRoot(host);
      const change = vi.fn();

      roots.push(root);
      document.body.appendChild(host);
      await act(async () => root.render(createElement(AttachmentDeliveryControls, {
        busy: false,
        projectDelivery: {
          flowBacked: true, mainBranch: "main", strategy, push: "never",
          trigger: "manual", targetBranch: "main", allowedStrategies: null,
          allowAutoPush: false, allowAutoTrigger: true,
        },
        deliveryPolicyOverride: { strategy },
        onDeliveryPolicyOverrideChange: change,
      })));
      const trigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="agent-delivery-trigger-select"] button[aria-haspopup="listbox"]',
      )!;

      await act(async () => trigger.click());
      const option = document.querySelector<HTMLElement>('[role="option"][data-key="v:auto_on_ready"]')!;

      expect(option.getAttribute("aria-disabled") === "true").toBe(strategy === "pull_request");
      if (strategy === "pull_request") return;
      await act(async () => option.click());
      expect(change).toHaveBeenCalledWith({ strategy, trigger: "auto_on_ready" });
      await act(async () => host.querySelector<HTMLButtonElement>(
        '[data-testid="agent-delivery-strategy-select"] button[aria-haspopup="listbox"]',
      )!.click());
      expect(document.querySelector('[role="option"][data-key="v:publish_branch"]')
        ?.getAttribute("aria-disabled")).toBe("true");
    },
  );

  it("shows the actual automatic branch policy and permits a proven native restriction", async () => {
    let latest: Record<string, unknown> = {};
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () =>
      root.render(
        createElement(Harness, {
          publish: true,
          onSnapshot: (snapshot) => {
            latest = snapshot;
          },
        }),
      ),
    );
    async function select(id: string, key: string): Promise<void> {
      const trigger = host.querySelector<HTMLButtonElement>(
        '[data-testid="' + id + '"] button[aria-haspopup="listbox"]',
      )!;

      await act(async () => trigger.click());
      await act(async () =>
        document
          .querySelector<HTMLElement>(
            '[role="option"][data-key="v:' + key + '"]',
          )!
          .click(),
      );
    }

    await select("agent-native-subagent-policy-select", "forbidden");
    expect(latest.nativeSubagent).toBe("forbidden");
    await select("agent-delivery-strategy-select", "publish_branch");
    expect(latest.delivery).toMatchObject({ strategy: "publish_branch" });
    expect(host.querySelector('[data-testid="agent-delivery-target-branch-input"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="agent-delivery-policy-preview"]')
        ?.textContent,
    ).toContain(
      "strategyPublishBranch · pushOnSuccess · triggerAutoOnReady · main",
    );
  });

  it.each([true, false])("offers AI rebase only to a permitted Flow attachment (flow=%s)", async (flowBacked) => {
    const host = document.createElement("div");
    const root = createRoot(host);

    roots.push(root);
    document.body.appendChild(host);
    await act(async () => root.render(createElement(Harness, {
      flowBacked, publish: true, onSnapshot: () => undefined,
    })));
    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="agent-delivery-strategy-select"] button[aria-haspopup="listbox"]',
    )!;

    await act(async () => trigger.click());
    const option = document.querySelector<HTMLElement>('[role="option"][data-key="v:ai_rebase_merge"]');

    expect(option).not.toBeNull();
    expect(option?.getAttribute("aria-disabled") === "true").toBe(!flowBacked);
  });

  it("keeps only compatible controls and a way to clear old grants on Flow-backed attachments", () => {
    let latest: Record<string, unknown> = {};
    const host = document.createElement("div");
    const root = createRoot(host);

    roots.push(root);
    document.body.appendChild(host);
    act(() => root.render(createElement(Harness, {
      flowBacked: true,
      onSnapshot: (snapshot) => { latest = snapshot; },
    })));
    expect(host.querySelector('[data-testid="agent-tool-authority-control"]')).toBeNull();
    expect(host.querySelector('[data-testid="agent-native-subagent-policy-control"]')).toBeNull();
    expect(host.querySelector('[data-testid="agent-delivery-policy-preview"]')?.textContent).toContain("prManualPush");
    expect(host.querySelector('[data-testid="agent-delivery-push-select"]')).toBeNull();
    const reset = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "resetUnsupportedCapabilities",
    );

    act(() => reset!.click());
    expect(latest.toolAuth).toBeNull();
    expect(latest.pins).toEqual([driftedSkillPin]);
    expect(host.textContent).not.toContain("flowCapabilityUnsupported");
  });

  it("keeps missing pins until explicit removal and never substitutes another bundle or package by slug", () => {
    let latest: Record<string, unknown> = {};
    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);
    act(() => {
      root.render(
        createElement(Harness, {
          availableSkills: [
            { ...currentSkillPin, packageName: "another" },
            { ...currentSkillPin, bundleId: "other-bundle" },
          ],
          onSnapshot: (snap) => {
            latest = snap;
          },
        }),
      );
    });
    const remap = host.querySelector<HTMLButtonElement>(
      '[data-testid="agent-selected-skills-remap-btn"]',
    )!;

    act(() => remap.click());
    expect(latest.pins).toEqual([driftedSkillPin]);
  });

  it("exposes selected skill drift remap/reset, tool/MCP overrides, native subagent policy, and delivery override preview/reset", () => {
    let latest: Record<string, unknown> = {};
    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);

    act(() => {
      root.render(
        createElement(Harness, {
          availableSkills: [
            currentSkillPin,
            { ...currentSkillPin, packageName: "another" },
          ],
          onSnapshot: (snap) => {
            latest = snap;
          },
        }),
      );
    });

    // 1. Drift notice is visible and Remap replaces the old pin with the current release pin.
    expect(
      host.querySelector('[data-testid="agent-selected-skills-drift"]'),
    ).toBeTruthy();
    const remapBtn = host.querySelector(
      '[data-testid="agent-selected-skills-remap-btn"]',
    ) as HTMLButtonElement;

    act(() => {
      remapBtn.click();
    });
    expect(latest.pins).toEqual([currentSkillPin]);

    // 2. Restore package defaults resets selectedSkillPins to null.
    const resetSkillsBtn = host.querySelector(
      '[data-testid="agent-selected-skills-reset-btn"]',
    ) as HTMLButtonElement;

    act(() => {
      resetSkillsBtn.click();
    });
    expect(latest.pins).toBeNull();
    act(() =>
      findInputByTestId(host, "agent-selected-skills-explicit-toggle").click(),
    );
    expect(latest.pins).toEqual([currentSkillPin]);

    // 3. Tool & MCP authority editing and reset.
    const allowedToolsInput = findInputByTestId(
      host,
      "agent-allowed-tools-input",
    );

    for (const character of "Read, Bash") {
      act(() =>
        setInputValue(allowedToolsInput, allowedToolsInput.value + character),
      );
    }
    expect(latest.toolAuth).toEqual({
      allowedTools: ["Read", "Bash"],
      allowedMcpServers: [],
    });
    const denyAll = findInputByTestId(host, "agent-deny-external-mcps");

    expect(denyAll.checked).toBe(true);
    act(() => denyAll.click());
    expect(latest.toolAuth).toEqual({ allowedTools: ["Read", "Bash"] });
    const strict = findInputByTestId(host, "agent-tool-authority-strict");

    act(() => strict.click());
    act(() => setInputValue(allowedToolsInput, ""));
    expect(strict.checked).toBe(true);
    expect(host.textContent).toContain("strictNeedsAllowlist");
    act(() => setInputValue(allowedToolsInput, "Read"));
    expect(latest.toolAuth).toEqual({ allowedTools: ["Read"], strictEnforcement: true });
    expect(host.textContent).not.toContain("strictNeedsAllowlist");
    const mcpInput = findInputByTestId(host, "agent-allowed-mcps-input");

    for (const character of "github,linear") {
      act(() => setInputValue(mcpInput, mcpInput.value + character));
    }
    expect(latest.toolAuth).toMatchObject({
      allowedMcpServers: ["github", "linear"],
    });
    const resetToolBtn = host.querySelector(
      '[data-testid="agent-tool-authority-reset-btn"]',
    ) as HTMLButtonElement;

    act(() => {
      resetToolBtn.click();
    });
    expect(latest.toolAuth).toBeNull();
    expect(findInputByTestId(host, "agent-allowed-tools-input").value).toBe("");

    // 4. Delivery target branch override updates preview and resets cleanly.
    const branchInput = findInputByTestId(
      host,
      "agent-delivery-target-branch-input",
    );

    act(() => {
      setInputValue(branchInput, "release/v2");
    });
    expect(latest.delivery).toEqual({ targetBranch: "release/v2" });
    expect(
      host.querySelector('[data-testid="agent-delivery-policy-preview"]')
        ?.textContent,
    ).toContain("release/v2");
    const resetDeliveryBtn = host.querySelector(
      '[data-testid="agent-delivery-policy-reset-btn"]',
    ) as HTMLButtonElement;

    act(() => {
      resetDeliveryBtn.click();
    });
    expect(latest.delivery).toBeNull();
  });

  it("handles duplicate or untrimmed external allowlist props without a render loop", () => {
    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);
    const renderWith = (allowedTools?: string[], allowedMcpServers?: string[]) =>
      act(() => {
        root.render(
          createElement(AttachCapabilityControls, {
            busy: false,
            availableSkills: [],
            selectedSkillDrift: [],
            inheritedSkillPins: [],
            selectedSkillPins: null,
            onSelectedSkillPinsChange: vi.fn(),
            optionalMcpRefs: [],
            toolAuthorityOverride:
              allowedTools || allowedMcpServers
                ? { allowedTools, allowedMcpServers }
                : null,
            onToolAuthorityOverrideChange: vi.fn(),
            nativeSubagentPolicy: "inherited",
            nativeSubagentProhibitionAvailable: true,
            onNativeSubagentPolicyChange: vi.fn(),
            deliveryPolicyOverride: null,
            onDeliveryPolicyOverrideChange: vi.fn(),
          }),
        );
      });

    renderWith(["Read", "Read", " Bash "], ["github", "github"]);
    expect(findInputByTestId(host, "agent-allowed-tools-input").value).toBe(
      "Read, Read,  Bash ",
    );
    expect(findInputByTestId(host, "agent-allowed-mcps-input").value).toBe(
      "github, github",
    );

    // Updating parent prop to another list or null syncs cleanly.
    renderWith(["Edit"], undefined);
    expect(findInputByTestId(host, "agent-allowed-tools-input").value).toBe(
      "Edit",
    );
    expect(findInputByTestId(host, "agent-allowed-mcps-input").value).toBe("");
  });
});
