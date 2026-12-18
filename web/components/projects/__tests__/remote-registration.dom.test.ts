// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routerMock = vi.hoisted(() => ({
  refresh: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: unknown;
    [key: string]: unknown;
  }) => createElement("a", { href, ...rest }, children as never),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (ns: string) =>
    (key: string, vals?: Record<string, unknown>): string =>
      vals ? `${ns}.${key}:${JSON.stringify(vals)}` : `${ns}.${key}`,
}));

import {
  OwnerConsent,
  RemoteRegistration,
} from "@/components/projects/remote-registration";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;

  readyState = FakeEventSource.CONNECTING;
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(ev: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (ev: Event) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string): void {
    const event = new Event(type);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

const hosts = [
  {
    id: "host-shared",
    label: "Shared Host",
    personal: false,
    available: true,
  },
  {
    id: "host-personal",
    label: "Personal Host",
    personal: true,
    available: true,
  },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function selectOption(
  scope: HTMLElement,
  optionText: string,
): Promise<void> {
  const trigger = scope.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  );
  if (!trigger) throw new Error("Missing select trigger");
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (el) => el.textContent?.includes(optionText),
  );
  if (!option) throw new Error(`Missing option matching ${optionText}`);
  await act(async () => option.click());
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("OwnerConsent", () => {
  it.each(["expired", "committed", "cancelled", "revoked", "declined"] as const)(
    "renders terminal %s state inside a card shell with a back link",
    async (decision) => {
      await act(async () => {
        root.render(createElement(OwnerConsent, { review: { decision } as never }));
      });
      const section = container.querySelector("section");
      expect(section?.className).toContain("rounded-xl");
      expect(container.querySelector('[role="status"]')).not.toBeNull();
      const homeLink = container.querySelector<HTMLAnchorElement>('a[href="/"]');
      expect(homeLink?.textContent).toBe("projects.remote.backHome");
    },
  );

  it("allows granting pending consent and gates granted revoke behind ConfirmDialog", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true }, { status: 202 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const baseReview = {
      intentId: "intent-1",
      locator: "git@example.test:team/repo.git",
      locatorDigest: "a".repeat(64),
      hostId: "host-personal",
      hostLabel: "Personal Host",
      storeId: "store-1",
      actorName: "Ada",
      actorEmail: "ada@example.test",
      previewRevision: 1,
      consentEpoch: 1,
      expiresAt: "2026-12-20T00:00:00.000Z",
    };

    await act(async () => {
      root.render(
        createElement(OwnerConsent, {
          review: { ...baseReview, decision: "pending" } as never,
        }),
      );
    });

    const grantBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.grant"),
    );
    expect(grantBtn).toBeDefined();
    await act(async () => grantBtn!.click());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/registrations/intent-1/consent",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"decision":"grant"'),
      }),
    );

    // Granted state uses ConfirmDialog before revoking.
    fetchMock.mockClear();
    await act(async () => {
      root.render(
        createElement(OwnerConsent, {
          review: { ...baseReview, decision: "granted" } as never,
        }),
      );
    });

    const revokeBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.revoke"),
    );
    expect(revokeBtn).toBeDefined();
    await act(async () => revokeBtn!.click());
    expect(fetchMock).not.toHaveBeenCalled();

    const dialog = document.querySelector(
      '[data-testid="remote-consent-revoke-confirm"]',
    );
    expect(dialog).not.toBeNull();
    const confirmBtn = [...dialog!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.revoke"),
    );
    await act(async () => confirmBtn!.click());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/registrations/intent-1/consent",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"decision":"revoke"'),
      }),
    );
  });
});

describe("RemoteRegistration", () => {
  it("falls back when crypto.randomUUID is unavailable, guards empty Enter submit and in-flight re-entrancy, and rotates key after expiry", async () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) =>
        originalCrypto.getRandomValues(arr),
      randomUUID: undefined,
    });

    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      (_input?: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(createElement(RemoteRegistration, { hosts }));
    });

    // Empty Enter submit is blocked (T15-1).
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Select host and fill locator.
    await selectOption(container, "Shared Host");
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      setInputValue(input, "git@example.test:team/repo.git");
    });

    // Submit twice synchronously before first fetch settles -> only 1 POST sent.
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(firstBody.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    // Expire response resets cached idempotencyKey (T15-7).
    await act(async () => {
      resolveFetch(
        Response.json(
          { status: 409, reason: "registration_intent_expired" },
          { status: 409 },
        ),
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "projects.remote.expired",
    );

    // Next submit mints a fresh idempotencyKey.
    fetchMock.mockImplementationOnce(async () =>
      Response.json({ intentId: "intent-2" }, { status: 202 }),
    );
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(secondBody.idempotencyKey).not.toBe(firstBody.idempotencyKey);
    expect(routerMock.replace).toHaveBeenCalledWith(
      "/projects/new?registration=intent-2",
    );
  });

  it("handles SSE rotate without flashing disconnect, exposes Reconnect on CLOSED, shows full consent URL, and omits Content-Type on DELETE cancel", async () => {
    vi.useFakeTimers();
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const fetchMock = vi.fn(
      async (_input?: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({}, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const intent = {
      intentId: "intent-pending",
      hostId: "host-personal",
      state: "pending_consent",
      previewRevision: 1,
      expiresAt: "2026-12-20T00:00:00.000Z",
    };

    await act(async () => {
      root.render(
        createElement(RemoteRegistration, { hosts, intent: intent as never }),
      );
    });

    // Consent link displays full URL including origin.
    const consentLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/projects/new/consent/intent-pending"]',
    );
    expect(consentLink?.textContent).toContain(
      "/projects/new/consent/intent-pending",
    );

    // Clipboard failure shows manualCopy alert, then retry clears it and shows copied.
    const copyBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.copy"),
    )!;
    await act(async () => copyBtn.click());
    expect(container.textContent).toContain("projects.remote.manualCopy");
    await act(async () => copyBtn.click());
    expect(container.textContent).not.toContain("projects.remote.manualCopy");
    expect(container.textContent).toContain("projects.remote.copied");

    // Routine 60s rotation + quick reopen does not flash disconnected alert.
    const firstStream = FakeEventSource.instances[0]!;
    await act(async () => {
      firstStream.emit("rotate");
      firstStream.readyState = FakeEventSource.CONNECTING;
      firstStream.onerror?.(new Event("error"));
      vi.advanceTimersByTime(500);
      firstStream.readyState = FakeEventSource.OPEN;
      firstStream.onopen?.(new Event("open"));
    });
    expect(container.textContent).not.toContain("projects.remote.disconnected");

    // Fatal CLOSED error shows disconnect banner and Reconnect creates a new EventSource.
    await act(async () => {
      firstStream.readyState = FakeEventSource.CLOSED;
      firstStream.onerror?.(new Event("error"));
    });
    expect(container.textContent).toContain("projects.remote.disconnected");
    const reconnectBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.reconnect"),
    )!;
    await act(async () => reconnectBtn.click());
    expect(FakeEventSource.instances).toHaveLength(2);

    // Cancel opens ConfirmDialog and sends DELETE without Content-Type header.
    const cancelBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.cancel"),
    )!;
    await act(async () => cancelBtn.click());
    const dialog = document.querySelector(
      '[data-testid="remote-registration-cancel-confirm"]',
    )!;
    const confirmCancel = [...dialog.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.cancel"),
    )!;
    await act(async () => confirmCancel.click());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/registrations/intent-pending",
      expect.objectContaining({ method: "DELETE" }),
    );
    const deleteInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(deleteInit?.headers).toBeUndefined();
    expect(deleteInit?.body).toBeUndefined();
  });

  it("validates non-Latin/overlong slugs in PreviewForm, unblocks import collision via Switch to defaults, and renders committed links", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        { status: 409, reason: "non_run_operation_conflict" },
        { status: 409 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reviewedIntent = {
      intentId: "intent-reviewed",
      hostId: "host-shared",
      state: "reviewed",
      previewRevision: 2,
      expiresAt: "2026-12-20T00:00:00.000Z",
      manifestName: "Existing Project",
      preview: {
        ref: "refs/heads/main",
        commit: "a".repeat(40),
        previewDigest: "b".repeat(64),
      },
    };

    await act(async () => {
      root.render(
        createElement(RemoteRegistration, {
          hosts,
          intent: reviewedIntent as never,
        }),
      );
    });

    // Pick import mode and trigger 409 collision -> shows switchToDefaults button.
    await selectOption(container, "projects.remote.import");
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(container.textContent).toContain("projects.remote.collision");
    const switchBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("projects.remote.switchToDefaults"),
    );
    expect(switchBtn).toBeDefined();

    // Switching to defaults reveals editable name input and validates non-Latin names.
    await act(async () => switchBtn!.click());
    const nameInput = container.querySelectorAll<HTMLInputElement>("input")[0]!;
    await act(async () => {
      setInputValue(nameInput, "Мой проект");
    });
    expect(container.textContent).toContain("projects.remote.invalidSlugChars");

    // Overlong Latin name shows invalidSlugLength.
    await act(async () => {
      setInputValue(nameInput, "a".repeat(70));
    });
    expect(container.textContent).toContain("projects.remote.invalidSlugLength");

    // Committed state renders explicit openProject label.
    await act(async () => {
      root.render(
        createElement(RemoteRegistration, {
          hosts,
          intent: {
            intentId: "intent-done",
            hostId: "host-shared",
            state: "committed",
            previewRevision: 2,
            expiresAt: "2026-12-20T00:00:00.000Z",
            projectSlug: "demo-app",
            binding: "applied",
            consentRequired: false,
          } as never,
        }),
      );
    });
    const projectLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/projects/demo-app"]',
    );
    expect(projectLink?.textContent).toContain("projects.remote.openProject");
    expect(projectLink?.textContent).toContain("demo-app");
  });
});
