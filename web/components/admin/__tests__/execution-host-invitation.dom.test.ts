// @vitest-environment jsdom

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ExecutionHostInvitation } from "@/components/admin/execution-host-invitation";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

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
          "maister-supervisor start --web https://example.test",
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
