// @vitest-environment jsdom

import type {
  DeliveryDto,
  WebhookSubscriptionDto,
} from "@/lib/webhooks/subscriptions";

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const translators = new Map<string, (key: string) => string>();

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => {
    let fn = translators.get(ns);

    if (!fn) {
      fn = (key: string) => `${ns}.${key}`;
      translators.set(ns, fn);
    }

    return fn;
  },
}));

import { WebhooksPanelInner } from "@/components/webhooks/webhooks-panel-inner";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function makeSub(id: string, name: string): WebhookSubscriptionDto {
  return {
    id,
    projectId: "proj-1",
    name,
    url: `https://hooks.example.com/${id}`,
    method: "POST",
    headers: {},
    event_types: ["run.done"],
    signing_secret_ref: "env:HOOK_SECRET",
    secondary_signing_secret_ref: null,
    enabled: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    lastDelivery: null,
  };
}

function makeDelivery(id: string, type: string): DeliveryDto {
  return {
    id,
    eventId: `evt-${id}`,
    type,
    status: "delivered",
    attemptCount: 1,
    lastHttpStatus: 200,
    lastErrorKind: null,
    deliveredAt: null,
    nextAttemptAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    attempts: [],
  };
}

describe("WebhooksPanelInner", () => {
  it("surfaces localized error alert when toggleEnabled encounters a network failure", async () => {
    const sub = makeSub("sub-a", "Hook A");
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === "/api/projects/demo/webhooks" && !init?.method) {
        return new Response(JSON.stringify({ subscriptions: [sub] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("network down");
    });

    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () => {
      root.render(
        createElement(WebhooksPanelInner, {
          apiBase: "/api/projects/demo/webhooks",
          canWrite: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggleBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="webhooks.disable"]',
    )!;

    await act(async () => {
      toggleBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = host.querySelector('[role="alert"]');

    expect(alert).not.toBeNull();
    expect(alert?.textContent).toBe("webhooks.actionFailed");
  });

  it("ignores stale deliveries response from subscription A after switching drawer to subscription B", async () => {
    const subA = makeSub("sub-a", "Hook A");
    const subB = makeSub("sub-b", "Hook B");
    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;

    const fetchMock = vi.fn<typeof fetch>((url) => {
      const s = String(url);

      if (s === "/api/projects/demo/webhooks") {
        return Promise.resolve(
          new Response(JSON.stringify({ subscriptions: [subA, subB] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (s.endsWith("/sub-a/deliveries")) {
        return new Promise<Response>((resolve) => {
          resolveA = resolve;
        });
      }
      if (s.endsWith("/sub-b/deliveries")) {
        return new Promise<Response>((resolve) => {
          resolveB = resolve;
        });
      }

      return Promise.resolve(new Response(null, { status: 404 }));
    });

    vi.stubGlobal("fetch", fetchMock);
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () => {
      root.render(
        createElement(WebhooksPanelInner, {
          apiBase: "/api/projects/demo/webhooks",
          canWrite: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const deliveryButtons = [...host.querySelectorAll("button")].filter(
      (b) => b.textContent === "webhooks.deliveriesAction",
    );

    expect(deliveryButtons).toHaveLength(2);
    // Open A, then immediately switch to B before A resolves.
    await act(async () => deliveryButtons[0]!.click());
    await act(async () => deliveryButtons[1]!.click());

    // B resolves first.
    await act(async () => {
      resolveB(
        new Response(
          JSON.stringify({ deliveries: [makeDelivery("d-b", "run.failed")] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toContain("run.failed");

    // Stale A resolves later — must NOT overwrite B's deliveries.
    await act(async () => {
      resolveA(
        new Response(
          JSON.stringify({ deliveries: [makeDelivery("d-a", "run.started")] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toContain("run.failed");
    expect(host.textContent).not.toContain("run.started");
  });
});
