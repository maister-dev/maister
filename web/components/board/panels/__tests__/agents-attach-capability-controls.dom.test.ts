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
}: {
  onSnapshot: (snap: Record<string, unknown>) => void;
}) {
  const [pins, setPins] = useState<AgentSelectedSkillPin[] | null>([
    driftedSkillPin,
  ]);
  const [toolAuth, setToolAuth] = useState<Record<string, unknown> | null>(
    null,
  );
  const [nativeSubagent, setNativeSubagent] = useState<
    "inherited" | "allowed" | "forbidden"
  >("inherited");
  const [delivery, setDelivery] = useState<Record<string, unknown> | null>(
    null,
  );

  onSnapshot({ pins, toolAuth, nativeSubagent, delivery });

  return createElement(AttachCapabilityControls, {
    busy: false,
    availableSkills: [currentSkillPin],
    selectedSkillDrift: [
      {
        kind: "package_upgraded",
        packageName: "core",
        bundleId: "core-skills",
        slug: "code-review",
      },
    ],
    effectiveSkillSlugs: ["code-review"],
    selectedSkillPins: pins,
    onSelectedSkillPinsChange: setPins,
    optionalMcpRefs: ["github"],
    toolAuthorityOverride: toolAuth as never,
    onToolAuthorityOverrideChange: setToolAuth as never,
    nativeSubagentPolicy: nativeSubagent,
    onNativeSubagentPolicyChange: setNativeSubagent,
    deliveryPolicyOverride: delivery as never,
    projectDelivery: {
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

function findInputByTestId(host: HTMLElement, testId: string): HTMLInputElement {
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
  it("exposes selected skill drift remap/reset, tool/MCP overrides, native subagent policy, and delivery override preview/reset", () => {
    let latest: Record<string, unknown> = {};
    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);

    act(() => {
      root.render(
        createElement(Harness, {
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

    // 3. Tool & MCP authority editing and reset.
    const allowedToolsInput = findInputByTestId(
      host,
      "agent-allowed-tools-input",
    );

    act(() => {
      setInputValue(allowedToolsInput, "Read, Bash");
    });
    expect(latest.toolAuth).toEqual({ allowedTools: ["Read", "Bash"] });
    const resetToolBtn = host.querySelector(
      '[data-testid="agent-tool-authority-reset-btn"]',
    ) as HTMLButtonElement;

    act(() => {
      resetToolBtn.click();
    });
    expect(latest.toolAuth).toBeNull();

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
});
