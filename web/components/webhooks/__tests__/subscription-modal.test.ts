// @vitest-environment jsdom

import type { SubscriptionModalValue } from "@/components/webhooks/subscription-modal";
import type { ReactElement } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import { SubscriptionModal } from "@/components/webhooks/subscription-modal";

const initial: SubscriptionModalValue = {
  name: "Ops notifier",
  url: "https://hooks.example.com/ops",
  method: "POST",
  headers: { "X-Team": "core" },
  event_types: ["run.done"],
  signing_secret_ref: "env:WEBHOOK_SIGNING_SECRET",
  secondary_signing_secret_ref: null,
  enabled: true,
};

async function renderCreate(): Promise<string> {
  return await render(
    createElement(SubscriptionModal, {
      open: true,
      mode: "create",
      onSubmit() {},
      onClose() {},
    }),
  );
}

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

describe("SubscriptionModal", () => {
  it("renders all field labels in create mode", async () => {
    const markup = await renderCreate();

    expect(markup).toContain("createTitle");
    expect(markup).toContain("fieldName");
    expect(markup).toContain("fieldUrl");
    expect(markup).toContain("fieldMethod");
    expect(markup).toContain("fieldEventTypes");
    expect(markup).toContain("fieldHeaders");
    expect(markup).toContain("fieldSigningSecretRef");
    expect(markup).toContain("fieldSecondarySigningSecretRef");
    expect(markup).toContain("fieldEnabled");
  });

  it("offers the event-type options including the all-events wildcard", async () => {
    const markup = await renderCreate();

    // A representative subset of the taxonomy plus the "*"/all option.
    expect(markup).toContain("run.started");
    expect(markup).toContain("hitl.requested");
    expect(markup).toContain("gate.decided");
    expect(markup).toContain("allEvents");
  });

  it("exposes an env: secret-ref input and NO raw secret-value field", async () => {
    const markup = await renderCreate();

    // Security-critical: the signing-secret field is an env:NAME REFERENCE
    // input (placeholder advertises env:NAME), never a raw value box.
    expect(markup).toContain("env:WEBHOOK_SIGNING_SECRET");
    expect(markup).toContain("secretRefHint");

    // No field is bound to a raw secret value: no password input, and no
    // label/field keyed to a literal "secret value" / "signing_secret".
    expect(markup).not.toContain('type="password"');
    expect(markup.toLowerCase()).not.toContain("secret value");
    expect(markup).not.toContain("signingSecretValue");
    expect(markup).not.toContain("signing_secret_value");
  });

  it("seeds the edit form from the initial value (refs, not values)", async () => {
    const markup = await render(
      createElement(SubscriptionModal, {
        open: true,
        mode: "edit",
        initial,
        onSubmit() {},
        onClose() {},
      }),
    );

    expect(markup).toContain("editTitle");
    expect(markup).toContain("Ops notifier");
    expect(markup).toContain("https://hooks.example.com/ops");
    // The stored signing-secret REF is echoed back; it is an env:NAME string.
    expect(markup).toContain("env:WEBHOOK_SIGNING_SECRET");
  });

  it("renders nothing when closed", async () => {
    const markup = await render(
      createElement(SubscriptionModal, {
        open: false,
        mode: "create",
        onSubmit() {},
        onClose() {},
      }),
    );

    expect(markup).toBe("");
  });
});

it("uses a scrollable modal body and restores focus after Escape inside a field", async () => {
  const host = document.createElement("div");
  const opener = document.createElement("button");

  document.body.append(opener, host);
  const root = createRoot(host);
  const close = vi.fn(() => root.render(null));

  opener.focus();
  try {
    await act(async () =>
      root.render(
        createElement(SubscriptionModal, {
          open: true,
          mode: "create",
          onSubmit: vi.fn(),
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

it("locks submit and Escape while busy, renders inline danger error, footer slot, and fieldset legends", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);
  const onSubmit = vi.fn();
  const onClose = vi.fn();

  try {
    await act(async () =>
      root.render(
        createElement(SubscriptionModal, {
          open: true,
          mode: "edit",
          initial,
          busy: true,
          error: "Destination blocked by egress policy",
          onSubmit,
          onClose,
        }),
      ),
    );
    const dialog = document.querySelector<HTMLElement>(
      '[data-slot="modal-dialog"]',
    )!;
    const footer = dialog.querySelector('[data-slot="modal-footer"]')!;
    const alert = dialog.querySelector('[role="alert"]')!;
    const legends = [...dialog.querySelectorAll("fieldset > legend")];

    expect(footer.textContent).toContain("save");
    expect(alert.textContent).toBe("Destination blocked by egress policy");
    expect(alert.className).toContain("text-danger");
    expect(legends.length).toBeGreaterThanOrEqual(2);

    const saveBtn = [...footer.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("save"),
    )!;

    expect(saveBtn.disabled).toBe(true);
    await act(async () => saveBtn.click());
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () =>
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("excludes user-only attention.* and ping events and submits valid form with edited custom headers", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);
  const onSubmit = vi.fn();

  try {
    await act(async () =>
      root.render(
        createElement(SubscriptionModal, {
          open: true,
          mode: "create",
          onSubmit,
          onClose: vi.fn(),
        }),
      ),
    );
    const dialog = document.querySelector<HTMLElement>(
      '[data-slot="modal-dialog"]',
    )!;

    expect(dialog.textContent).not.toContain("attention.digest");
    expect(dialog.textContent).not.toContain("attention.decision_opened");
    const eventCheckboxes = [...dialog.querySelectorAll("label")];

    expect(eventCheckboxes.some((l) => l.textContent?.trim() === "ping")).toBe(
      false,
    );

    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    const setInput = async (input: HTMLInputElement, val: string) => {
      await act(async () => {
        setter.call(input, val);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    const textInputs = [
      ...dialog.querySelectorAll<HTMLInputElement>('input[type="text"]'),
    ];

    await setInput(textInputs[0]!, "Deploy hook");
    await setInput(textInputs[1]!, "https://hooks.example.com/deploy");
    await setInput(textInputs[2]!, "env:DEPLOY_SECRET");

    const runDoneCheckbox = eventCheckboxes
      .find((l) => l.textContent?.trim() === "run.done")!
      .querySelector("input")!;

    await act(async () => runDoneCheckbox.click());

    const addHeaderBtn = [...dialog.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("addHeader"),
    )!;

    await act(async () => addHeaderBtn.click());
    const headerKeyInput = dialog.querySelector<HTMLInputElement>(
      'input[aria-label="headerKeyLabel"]',
    )!;
    const headerValInput = dialog.querySelector<HTMLInputElement>(
      'input[aria-label="headerValueLabel"]',
    )!;

    await setInput(headerKeyInput, "X-Env");
    await setInput(headerValInput, "prod");

    const saveBtn = [
      ...dialog.querySelectorAll<HTMLButtonElement>(
        '[data-slot="modal-footer"] button',
      ),
    ].find((b) => b.textContent === "save")!;

    expect(saveBtn.disabled).toBe(false);
    await act(async () => saveBtn.click());

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
      name: "Deploy hook",
      url: "https://hooks.example.com/deploy",
      method: "POST",
      headers: { "X-Env": "prod" },
      event_types: ["run.done"],
      signing_secret_ref: "env:DEPLOY_SECRET",
      secondary_signing_secret_ref: null,
      enabled: true,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
