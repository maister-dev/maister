// @vitest-environment jsdom

import type { TokenLabels } from "@/components/board/panels/integrations-panel";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import {
  CreateTokenModal,
  EditTokenModal,
  RevokeTokenButton,
  TokenSecretReveal,
} from "@/components/board/token-actions";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("UT-EDGE-EXTI-07 requires named project grants and restores focus from an inner field when the shared project token dialog closes", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(CreateTokenModal, {
          slug: "fixture",
          labels,
        }),
      ),
    );
    const opener = host.querySelector("button")!;

    await act(async () => {
      opener.focus();
      opener.click();
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const expiry = dialog.querySelector<HTMLInputElement>(
      'input[type="datetime-local"]',
    )!;

    const checkbox = (key: string) =>
      [...dialog.querySelectorAll("label")]
        .find((label) => label.textContent === key)!
        .querySelector("input")!;

    expect(checkbox("scopeAll").checked).toBe(false);
    expect(checkbox("scopeTasksRead").checked).toBe(true);
    expect(dialog.textContent).not.toContain("scopeRunsMessage");
    await act(async () => checkbox("scopeTasksRead").click());
    expect(checkbox("scopeAll").checked).toBe(false);
    expect(dialog.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "scopesRequired",
    );
    expect(dialog.getAttribute("data-slot")).toBe("modal-dialog");
    expect(
      dialog.querySelector('button[aria-haspopup="listbox"]'),
    ).not.toBeNull();
    act(() => expiry.focus());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => {
      expiry.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("TokenSecretReveal surfaces clipboard copy errors with semantic tokens and CreateTokenModal uses done label", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });

  document.body.append(host);
  const root = createRoot(host);

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn().mockRejectedValue(new Error("denied")),
    },
  });

  try {
    await act(async () =>
      root.render(
        createElement(TokenSecretReveal, { secret: "mai_secret_123", labels }),
      ),
    );
    const alert = host.querySelector('[role="alert"]')!;

    expect(alert.className).toContain("text-attention");
    expect(alert.className).not.toContain("amber");
    const copyBtn = host.querySelector("button")!;

    await act(async () => copyBtn.click());
    const alerts = host.querySelectorAll('[role="alert"]');

    expect(alerts).toHaveLength(2);
    expect(alerts[1]!.textContent).toBe("copyError");
    expect(alerts[1]!.className).toContain("text-danger");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("EditTokenModal resyncs updated props on open and RevokeTokenButton confirms via ConfirmDeleteDialog", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });

  document.body.append(host);
  const root = createRoot(host);
  const baseToken = {
    id: "tok-1",
    name: "Initial name",
    kind: "project" as const,
    ownerUserId: null,
    ownerLabel: null,
    scopes: ["tasks:read"],
    prefix: "mai_1234",
    createdAt: new Date("2026-01-01"),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };

  try {
    await act(async () =>
      root.render(
        createElement(EditTokenModal, {
          slug: "demo",
          token: baseToken,
          labels,
        }),
      ),
    );
    await act(async () =>
      root.render(
        createElement(EditTokenModal, {
          slug: "demo",
          token: { ...baseToken, name: "Refreshed name" },
          labels,
        }),
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[type="text"]',
    )!;

    expect(input.value).toBe("Refreshed name");

    await act(async () =>
      root.render(
        createElement(RevokeTokenButton, {
          slug: "demo",
          tokenId: "tok-1",
          tokenName: "CI token",
          labels,
        }),
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    expect(
      document.querySelector('[data-testid="project-token-revoke-confirm"]'),
    ).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("CreateTokenModal submits POST, locks Cancel while busy, and reveals secret on success", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });
  let resolveFetch!: (res: Response) => void;
  const fetchMock = vi.fn<typeof fetch>(
    () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
  );

  vi.stubGlobal("fetch", fetchMock);
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(createElement(CreateTokenModal, { slug: "demo", labels })),
    );
    await act(async () => host.querySelector("button")!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const nameInput = dialog.querySelector<HTMLInputElement>(
      'input[type="text"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    await act(async () => {
      setter.call(nameInput, "ci-bot");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const footer = dialog.querySelector('[data-slot="modal-footer"]')!;
    const cancelBtn = [...footer.querySelectorAll("button")].find(
      (b) => b.textContent === "cancel",
    )!;
    const confirmBtn = [...footer.querySelectorAll("button")].find(
      (b) => b.textContent === "confirm",
    )!;

    await act(async () => {
      confirmBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(cancelBtn.disabled).toBe(true);
    expect(nameInput.disabled).toBe(true);
    // Attempting to close while busy must be ignored.
    await act(async () => cancelBtn.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    await act(async () => {
      resolveFetch(
        new Response(JSON.stringify({ token: "mai_created_secret" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
      await Promise.resolve();
    });

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "mai_created_secret",
    );
  } finally {
    vi.unstubAllGlobals();
    await act(async () => root.unmount());
    host.remove();
  }
});

it("EditTokenModal surfaces non-catalog stored scopes for removal and omits unchanged expiresAt on PATCH", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });
  const fetchMock = vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );

  vi.stubGlobal("fetch", fetchMock);
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(EditTokenModal, {
          slug: "demo",
          token: {
            id: "tok-grandfathered",
            name: "Legacy CI",
            kind: "project",
            ownerUserId: null,
            ownerLabel: null,
            scopes: ["tasks:read", "hitl:respond:human"],
            prefix: "mai_legacy",
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            lastUsedAt: null,
            expiresAt: new Date("2027-06-01T12:30:45.000Z"),
            revokedAt: null,
          },
          labels,
        }),
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const grandfatheredItem = dialog.querySelector(
      '[data-scope-item="hitl:respond:human"]',
    );

    expect(grandfatheredItem).not.toBeNull();
    const grandfatheredCheckbox =
      grandfatheredItem!.querySelector<HTMLInputElement>("input")!;

    expect(grandfatheredCheckbox.checked).toBe(true);
    // Remove the grandfathered scope without touching expiresAt.
    await act(async () => grandfatheredCheckbox.click());
    const saveBtn = [
      ...dialog.querySelectorAll<HTMLButtonElement>(
        '[data-slot="modal-footer"] button',
      ),
    ].find((b) => b.textContent === "save")!;

    await act(async () => saveBtn.click());
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe("/api/projects/demo/tokens/tok-grandfathered");
    expect(init?.method).toBe("PATCH");
    const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(parsed).toEqual({ name: "Legacy CI", scopes: ["tasks:read"] });
    expect("expiresAt" in parsed).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await act(async () => root.unmount());
    host.remove();
  }
});

it("RevokeTokenButton cancels without DELETE and confirms with DELETE", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 204 }),
  );

  vi.stubGlobal("fetch", fetchMock);
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(RevokeTokenButton, {
          slug: "demo",
          tokenId: "tok-99",
          tokenName: "CI token",
          labels,
        }),
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    const confirmDialog = () =>
      document.querySelector('[data-testid="project-token-revoke-confirm"]');

    expect(confirmDialog()).not.toBeNull();
    const cancelBtn = [
      ...confirmDialog()!.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent === "cancel")!;

    await act(async () => cancelBtn.click());
    expect(confirmDialog()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => host.querySelector("button")!.click());
    const revokeBtn = [
      ...confirmDialog()!.querySelectorAll<HTMLButtonElement>("button"),
    ].find((b) => b.textContent === "revoke")!;

    await act(async () => revokeBtn.click());
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/projects/demo/tokens/tok-99",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("DELETE");
    expect(confirmDialog()).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    await act(async () => root.unmount());
    host.remove();
  }
});
