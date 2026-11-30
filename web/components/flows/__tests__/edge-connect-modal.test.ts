// @vitest-environment jsdom

import type { FlowYamlV1 } from "@/lib/config.schema";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { EdgeConnectModal } from "@/components/flows/edge-connect-modal";
import { flowYamlV1Schema } from "@/lib/config.schema";
import { outcomeExistsForSource } from "@/lib/flows/editor/editor-state";

type ModalProps = Parameters<typeof EdgeConnectModal>[0];

const labels: ModalProps["labels"] = {
  title: "Connect nodes",
  outcome: "Outcome",
  suggestionsHint: "Common outcomes",
  freeTextHint: "Or type a custom outcome",
  retargetWarning: "This outcome already exists and will be retargeted",
  confirm: "Connect",
  cancel: "Cancel",
  suggestion: {
    success: "success",
    failure: "failure",
    rework: "rework",
    takeover: "takeover",
  },
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(overrides?: Partial<ModalProps>): Promise<string> {
  const props: ModalProps = {
    labels,
    source: "plan",
    target: "review",
    duplicate: false,
    onConfirm: () => {},
    onCancel: () => {},
    ...overrides,
  };

  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => root.render(createElement(EdgeConnectModal, props)));

    return document.body.innerHTML;
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("EdgeConnectModal — markup", () => {
  it("renders the dialog with its title, aria-labelledby, and a testid", async () => {
    const html = await render();

    expect(html).toContain('data-testid="edge-connect-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="edge-connect-modal-title"');
    expect(html).toContain('id="edge-connect-modal-title"');
    expect(html).toContain("Connect nodes");
  });

  it("renders the outcome free-text field defaulting to success", async () => {
    const html = await render();

    expect(html).toContain('data-testid="edge-connect-outcome"');
    expect(html).toContain("Outcome");
    // default value is `success`
    expect(html).toContain('value="success"');
  });

  it("renders a suggestion affordance for every common outcome", async () => {
    const html = await render();

    for (const outcome of ["success", "failure", "rework", "takeover"]) {
      expect(html).toContain(
        `data-testid="edge-connect-suggestion-${outcome}"`,
      );
    }
  });

  it("renders confirm and cancel affordances", async () => {
    const html = await render();

    expect(html).toContain('data-testid="edge-connect-confirm"');
    expect(html).toContain('data-testid="edge-connect-cancel"');
    expect(html).toContain("Connect");
    expect(html).toContain("Cancel");
  });

  it("hides the retarget warning when the outcome is new", async () => {
    const html = await render({ duplicate: false });

    expect(html).not.toContain('data-testid="edge-connect-retarget-warning"');
  });

  it("shows the retarget warning when the outcome duplicates an existing one", async () => {
    const html = await render({ duplicate: true });

    expect(html).toContain('data-testid="edge-connect-retarget-warning"');
    expect(html).toContain(
      "This outcome already exists and will be retargeted",
    );
  });
  it("closes on Escape from the outcome input and restores the graph opener", async () => {
    const host = document.createElement("div");
    const opener = document.createElement("button");

    document.body.append(opener, host);
    const root = createRoot(host);
    const cancel = vi.fn(() => root.render(null));

    opener.focus();
    try {
      await act(async () =>
        root.render(
          createElement(EdgeConnectModal, {
            labels,
            source: "plan",
            target: "review",
            duplicate: false,
            onConfirm: vi.fn(),
            onCancel: cancel,
          }),
        ),
      );
      const dialog = document.querySelector<HTMLElement>(
        '[data-slot="modal-dialog"][data-testid="edge-connect-modal"]',
      );

      expect(dialog).not.toBeNull();
      const input = dialog!.querySelector<HTMLInputElement>("input")!;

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
      expect(cancel).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(opener);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      opener.remove();
    }
  });
});

// ─── outcomeExistsForSource ──────────────────────────────────────────────────

const MANIFEST: FlowYamlV1 = flowYamlV1Schema.parse({
  schemaVersion: 1,
  name: "Test Flow",
  nodes: [
    {
      id: "plan",
      type: "ai_coding",
      action: { prompt: "do plan" },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      settings: { decisions: ["approve"] },
    },
  ],
});

describe("outcomeExistsForSource", () => {
  it("returns true when the source already has a transition for the outcome", () => {
    expect(outcomeExistsForSource(MANIFEST, "plan", "success")).toBe(true);
  });

  it("returns false for an outcome the source does not yet have", () => {
    expect(outcomeExistsForSource(MANIFEST, "plan", "failure")).toBe(false);
  });

  it("returns false for a source node with no transitions", () => {
    expect(outcomeExistsForSource(MANIFEST, "review", "success")).toBe(false);
  });

  it("returns false for an unknown source id", () => {
    expect(outcomeExistsForSource(MANIFEST, "ghost", "success")).toBe(false);
  });
});
