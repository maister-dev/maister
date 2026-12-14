// @vitest-environment jsdom

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ExecutionHostInvitation } from "@/components/admin/execution-host-invitation";
import { PersonalRegistrationPolicy } from "@/components/admin/personal-registration-policy";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

const { refresh, success } = vi.hoisted(() => ({
  refresh: vi.fn(),
  success: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success }),
}));

it("requires reloading stale personal registration policy before a repeat change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ enabled: false, policyRevision: "2" }),
    )
    .mockResolvedValueOnce(
      Response.json({ enabled: true, policyRevision: "3" }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 401 }));

  vi.stubGlobal("fetch", fetcher);
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);
  const copy = en.adminExecutionHost.personalRegistration;
  const click = async (label: string): Promise<void> => {
    const button = [...container.querySelectorAll("button")].find(
      (entry) => entry.textContent === label,
    );

    if (!button) throw new Error("Expected policy action was unavailable");
    await act(async () => button.click());
  };

  const providerProps = {
    locale: "en",
    messages: en,
    timeZone: "UTC",
    children: createElement(PersonalRegistrationPolicy, {
      initial: { enabled: false, policyRevision: "1" },
    }),
  };

  try {
    await act(async () =>
      root.render(createElement(NextIntlClientProvider, providerProps)),
    );
    expect(container.textContent).toContain(copy.policyDisabled);
    await click(copy.enablePolicy);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      copy.policyConflict,
    );
    expect(fetcher).toHaveBeenCalledOnce();
    await click(copy.reloadPolicy);
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "/api/admin/execution-hosts/personal-registration",
      { cache: "no-store" },
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      copy.policyReloadFailed,
    );
    await click(copy.reloadPolicy);
    await click(copy.enablePolicy);
    expect(fetcher).toHaveBeenNthCalledWith(
      4,
      "/api/admin/execution-hosts/personal-registration",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ "If-Match": '"2"' }),
      }),
    );
    expect(container.textContent).toContain(copy.policyEnabled);
    expect(success).toHaveBeenCalledWith({
      message: copy.policySaved,
      mutationId: "personal-host-registration:3",
    });
    await click(copy.disablePolicy);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      copy.policyRefused,
    );
    expect(refresh).toHaveBeenCalledOnce();
    expect(container.querySelector("button")?.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    success.mockClear();
    refresh.mockClear();
  }
});

it("IT-ONB-07 IT-ONB-04 requires an owner and separates the issued token from the localized command", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requests: unknown[] = [];
  const token = "one-time-private-invitation";

  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    requests.push(JSON.parse(String(init.body)));

    return Response.json(
      {
        invitation: token,
        inviteId: "one",
        instanceOrigin: "https://example.test",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { headers: { etag: '"one"' } },
    );
  });
  try {
    for (const [locale, messages] of [
      ["en", en],
      ["ru", ru],
    ] as const) {
      const container = document.createElement("div");

      document.body.append(container);
      const root = createRoot(container);

      try {
        const copy = messages.adminExecutionHost.invitation;
        const provider = {
          locale,
          messages,
          timeZone: "UTC",
          children: createElement(ExecutionHostInvitation, {
            copy,
            owners: [{ value: "alice", label: "alice@example.test" }],
          }),
        };

        await act(async () =>
          root.render(createElement(NextIntlClientProvider, provider)),
        );
        const guide =
          locale === "ru"
            ? "/ru/operations/execution-hosts"
            : "/operations/execution-hosts";

        expect(
          Array.from(container.querySelectorAll("a"), (link) =>
            decodeURI(link.href),
          ),
        ).toEqual(
          [
            locale === "ru"
              ? "установка-проверенного-cli"
              : "install-the-verified-cli",
            "macos",
            "linux",
            "windows",
          ].map((os) => "https://docs.imaister.dev" + guide + "#" + os),
        );
        for (const link of container.querySelectorAll("a")) {
          expect(link.target).toBe("_blank");
          expect(link.rel).toBe("noopener noreferrer");
        }
        const name = container.querySelector("input")!;
        const submit = container.querySelector<HTMLButtonElement>(
          'button[type="submit"]',
        )!;

        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(name, "Laptop");
          name.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(submit.disabled).toBe(true);
        const select = container.querySelector("select")!;

        await act(async () => {
          select.value = Array.from(select.options).find(
            (option) => option.textContent === "alice@example.test",
          )!.value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(submit.disabled).toBe(false);
        await act(async () => submit.click());
        expect(requests.at(-1)).toEqual({
          label: "Laptop",
          owner: { kind: "personal", userId: "alice" },
        });
        expect(container.querySelector("pre")?.textContent).toBe(
          "maister-supervisor start --web https://example.test --invitation",
        );
        expect(container.textContent).not.toContain(token);
        expect(container.querySelector("input")?.value).toBe(token);
        expect(document.activeElement).toBe(container.querySelector("input"));
        const cancel = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === copy.cancel,
        )!;

        await act(async () => cancel.click());
        expect(document.activeElement).toBe(container.querySelector("input"));
        expect(container.querySelector("input")?.value).toBe("Laptop");
      } finally {
        act(() => root.unmount());
        container.remove();
      }
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
