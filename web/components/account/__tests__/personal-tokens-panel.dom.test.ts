// @vitest-environment jsdom

// ADR-168 follow-up, found by adversarial review. Two defects in the personal
// token surface, both invisible to the service-layer suites:
//   1. Its dialogs carried `aria-modal="true"` and nothing else, so the row's
//      destructive Revoke button stayed in the tab order behind an open editor.
//   2. Its scope picker was a hand-maintained list that had drifted 8 scopes
//      behind the vocabulary — including the two grants ADR-168 exists to add.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => {
    const fn = (key: string): string => `${namespace}.${key}`;

    fn.has = (key: string): boolean => !key.includes("unknownScope");

    return fn;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));

import {
  PersonalTokensPanel,
  type PersonalTokensPanelProps,
} from "@/components/account/personal-tokens-panel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(tokens: PersonalTokensPanelProps["tokens"]): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);

  const root = createRoot(host);

  roots.push(root);
  act(() => {
    root.render(createElement(PersonalTokensPanel, { tokens }));
  });

  return host;
}

function activeToken(): PersonalTokensPanelProps["tokens"][number] {
  return {
    id: "tok-1",
    name: "Personal agent",
    kind: "user",
    ownerUserId: "user-1",
    scopes: ["tasks:read"],
    humanHitl: false,
    prefix: "mai_abcd1234",
    createdAt: new Date("2026-01-01").toISOString(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
}

function byLabel(host: HTMLElement, label: string): HTMLElement | undefined {
  return Array.from(host.querySelectorAll<HTMLElement>("button")).find(
    (el) => el.getAttribute("aria-label") === label,
  );
}

describe("PersonalTokensPanel — editing must not expose Revoke", () => {
  it("moves focus into the dialog and keeps the destructive row action out of it", async () => {
    const host = render([activeToken()]);
    const edit = byLabel(host, "account.personalTokens.actions.edit");

    expect(edit).toBeDefined();

    await act(async () => {
      edit?.focus();
      edit?.click();
    });

    // React Aria defers focus for a virtual click until the next frame.
    await act(async () => {
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');

    expect(dialog).not.toBeNull();

    // Initial focus is inside the dialog — not left on the trigger, from where
    // the next Tab reaches the row's Revoke button.
    expect(dialog!.contains(document.activeElement)).toBe(true);

    // And the containment holds: every focusable the trap cycles through
    // belongs to the dialog, so Revoke is unreachable while it is open.
    const revoke = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("actions.revoke"),
    );

    expect(revoke).toBeDefined();
    expect(dialog!.contains(revoke!)).toBe(false);
  });
});

describe("PersonalTokensPanel — the scope picker is the whole vocabulary", () => {
  it("UT-EDGE-EXTI-07 clears the final base grant without silently enabling full access", async () => {
    const host = render([]);

    await act(async () => host.querySelector("button")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const checkbox = (key: string) =>
      [...dialog.querySelectorAll("label")]
        .find((label) => label.textContent?.includes(key))!
        .querySelector("input")!;
    const button = dialog.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    expect(checkbox("scopeLabels.all").checked).toBe(false);
    expect(checkbox("scopeLabels.hitlRead").checked).toBe(true);
    expect(checkbox("scopeLabels.hitlInboxRead").checked).toBe(true);
    await act(async () => checkbox("create.humanHitl").click());
    for (const key of ["scopeLabels.hitlRead", "scopeLabels.hitlInboxRead"])
      await act(async () => checkbox(key).click());
    expect(button.disabled).toBe(true);
    expect(checkbox("scopeLabels.all").checked).toBe(false);
    expect(dialog.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "scopesRequired",
    );
    await act(async () => checkbox("scopeLabels.spacesReleaseObserve").click());
    expect(button.disabled).toBe(false);
  });

  it("offers the grants ADR-168 exists to add after issuance", () => {
    const host = render([activeToken()]);
    const edit = byLabel(host, "account.personalTokens.actions.edit");

    act(() => {
      edit!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const labels = Array.from(
      document.querySelectorAll<HTMLElement>('[role="dialog"] label'),
    ).map((el) => el.textContent ?? "");

    for (const key of [
      "scopeLabels.flowsRead",
      "scopeLabels.runnersRead",
      "scopeLabels.schedulesRead",
      "scopeLabels.spacesReleaseObserve",
      "scopeLabels.memoryRead",
    ]) {
      expect(labels.some((l) => l.includes(key))).toBe(true);
    }

    // The exact-only human grant keeps its own checkbox and stays out of the
    // broad picker, as this surface's POST contract requires.
    expect(
      labels.filter((l) => l.includes("scopeLabels.hitlRespondHuman")),
    ).toHaveLength(0);
  });

  it("submits explicit R1 evidence grants independently of wildcard on creation and edit", async () => {
    const fetcher = vi
      .fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockImplementation(async () => new Response(null, { status: 409 }));

    vi.stubGlobal("fetch", fetcher);
    const host = render([{ ...activeToken(), scopes: ["*"] }]);
    const create = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "account.personalTokens.actions.new",
    )!;
    const edit = byLabel(host, "account.personalTokens.actions.edit")!;
    const grants = [
      ["all", "*"],
      ["runsChangesRead", "runs:changes:read"],
      ["runsArtifactsRead", "runs:artifacts:read"],
      ["hitlLookupRepo", "hitl:lookup:repo"],
    ] as const;

    for (const trigger of [create, edit]) {
      await act(async () => trigger.click());
      const dialog = document.querySelector('[role="dialog"]')!;
      const checkbox = (key: string) =>
        [...dialog.querySelectorAll("label")]
          .find((label) => label.textContent?.includes(`scopeLabels.${key}`))
          ?.querySelector("input");

      for (const [key] of grants) {
        const input = checkbox(key);

        expect(input, key).toBeDefined();
        if (!input?.checked) await act(async () => input?.click());
      }
      await act(async () => dialog.querySelector("form")?.requestSubmit());
      const [url, options] = fetcher.mock.lastCall!;

      expect(url).toBe(
        trigger === create
          ? "/api/account/tokens"
          : "/api/account/tokens/tok-1",
      );
      expect(JSON.parse(String(options.body))).toMatchObject({
        scopes: grants.map(([, scope]) => scope),
        ...(trigger === create ? { humanHitl: false } : {}),
      });
      await act(async () => {
        dialog.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
        );
      });
    }
  });
});

it("UT-UIB-10 returns focus to each trigger when Escape originates in the expiry field", async () => {
  const host = render([activeToken()]);
  const triggers = [
    [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "account.personalTokens.actions.new",
    )!,
    byLabel(host, "account.personalTokens.actions.edit")!,
  ];

  for (const trigger of triggers) {
    await act(async () => {
      trigger.focus();
      trigger.click();
    });
    const dialog = document.querySelector('[role="dialog"]');
    const expiry = dialog?.querySelector<HTMLInputElement>(
      'input[type="datetime-local"]',
    );

    expect(dialog?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(expiry).toBeDefined();
    act(() => expiry?.focus());
    expect(document.activeElement).toBe(expiry);
    await act(async () => {
      expiry?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  }
});

it("submits the local expiry as an ISO timestamp and announces a failed creation", async () => {
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 409 }));

  vi.stubGlobal("fetch", fetcher);
  const host = render([]);
  const create = host.querySelector("button")!;

  await act(async () => create.click());
  const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
  const expiry = form.querySelector<HTMLInputElement>(
    'input[type="datetime-local"]',
  )!;
  const value = "2027-01-13T15:30";
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  await act(async () => {
    setter.call(expiry, value);
    expiry.dispatchEvent(new Event("input", { bubbles: true }));
    form.requestSubmit();
  });

  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "/api/account/tokens",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        scopes: ["hitl:inbox:read", "hitl:read"],
        humanHitl: false,
        expiresAt: new Date(value).toISOString(),
      }),
    }),
  );
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    "apiErrors.requestFailed",
  );
});

it("confirms revocation and restores the row opener when cancelled", async () => {
  const request = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 204 }),
  );

  vi.stubGlobal("fetch", request);
  const host = render([activeToken()]);
  const opener = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "account.personalTokens.actions.revoke",
  )!;
  const confirmation = () =>
    document.querySelector<HTMLElement>(
      '[data-testid="personal-token-revoke-confirm"]',
    );
  const action = (label: string): HTMLButtonElement =>
    [...confirmation()!.querySelectorAll("button")].find(
      (button) => button.textContent === label,
    )!;

  act(() => opener.focus());
  await act(async () => opener.click());
  expect(confirmation()).not.toBeNull();
  expect(request).not.toHaveBeenCalled();
  await act(async () => action("account.personalTokens.revoke.cancel").click());
  expect(confirmation()).toBeNull();
  await act(async () =>
    vi.waitFor(() => expect(document.activeElement).toBe(opener)),
  );

  await act(async () => opener.click());
  await act(async () =>
    action("account.personalTokens.actions.revoke").click(),
  );
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/account/tokens/tok-1", {
    method: "DELETE",
  });
  expect(confirmation()).toBeNull();
  expect(opener.disabled).toBe(true);
});

it("renders grouped searchable scope picker, exact-only badges, StatusChip, LocalTime, and unknown scope fallback", async () => {
  const host = render([
    {
      ...activeToken(),
      scopes: ["tasks:read", "unknown:scope:legacy"],
    },
  ]);

  expect(host.textContent).toContain("unknown:scope:legacy");
  expect(host.querySelector("time")).not.toBeNull();
  expect(host.textContent).toContain("account.personalTokens.status.active");

  const opener = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "account.personalTokens.actions.new",
  )!;

  await act(async () => opener.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

  expect(dialog.querySelector('[data-scope-group="broad"]')).not.toBeNull();
  expect(dialog.querySelector('[data-scope-group="scratch"]')).not.toBeNull();
  expect(
    dialog.querySelectorAll('[data-scope-badge="exact-only"]').length,
  ).toBeGreaterThan(0);
  expect(
    dialog.querySelectorAll('[data-scope-badge="high-privilege"]').length,
  ).toBeGreaterThan(0);

  const search = dialog.querySelector<HTMLInputElement>(
    '[data-testid="scope-picker-search"]',
  )!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  await act(async () => {
    setter.call(search, "scratch:start");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(dialog.querySelectorAll("[data-scope-item]").length).toBe(1);
  expect(
    dialog.querySelector('[data-scope-item="scratch:start"]'),
  ).not.toBeNull();
});

it("resyncs table rows when tokens prop updates, resets create draft on close, and omits untouched expiresAt on PATCH", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  const initial = {
    ...activeToken(),
    name: "Old token name",
    expiresAt: "2027-06-01T12:30:45.000Z",
  };

  await act(async () => {
    root.render(createElement(PersonalTokensPanel, { tokens: [initial] }));
  });
  expect(host.textContent).toContain("Old token name");

  // Prop refresh from router.refresh() must update table rows.
  await act(async () => {
    root.render(
      createElement(PersonalTokensPanel, {
        tokens: [{ ...initial, name: "Refreshed token name" }],
      }),
    );
  });
  expect(host.textContent).toContain("Refreshed token name");
  expect(host.textContent).not.toContain("Old token name");

  // Abandoned create draft resets when closed.
  const newBtn = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === "account.personalTokens.actions.new",
  )!;

  await act(async () => newBtn.click());
  const nameInput = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input[type="text"]',
  )!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  await act(async () => {
    setter.call(nameInput, "Abandoned draft");
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    nameInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await act(async () => newBtn.click());
  expect(
    document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[type="text"]',
    )!.value,
  ).toBe("");
  await act(async () => {
    document
      .querySelector('[role="dialog"]')!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
  });

  // Editing name without touching expiresAt omits expiresAt from PATCH body.
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ ...initial, name: "Renamed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );

  vi.stubGlobal("fetch", fetcher);
  const edit = byLabel(host, "account.personalTokens.actions.edit")!;

  await act(async () => edit.click());
  const editInput = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input[type="text"]',
  )!;

  await act(async () => {
    setter.call(editInput, "Renamed");
    editInput.dispatchEvent(new Event("input", { bubbles: true }));
    document
      .querySelector<HTMLFormElement>('[role="dialog"] form')!
      .requestSubmit();
  });
  expect(fetcher).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as Record<
    string,
    unknown
  >;

  expect(body).toEqual({ name: "Renamed" });
  expect("expiresAt" in body).toBe(false);
});

it("surfaces clipboard copy failure in the secret reveal dialog", async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({ ...activeToken(), token: "mai_secret_personal" }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
  );

  vi.stubGlobal("fetch", fetcher);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
  });
  const host = render([]);

  await act(async () => host.querySelector("button")!.click());
  await act(async () => {
    document
      .querySelector<HTMLFormElement>('[role="dialog"] form')!
      .requestSubmit();
  });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const copyBtn = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent === "account.personalTokens.actions.copy",
  )!;

  await act(async () => copyBtn.click());
  expect(dialog.textContent).toContain("account.personalTokens.errors.copy");
});
