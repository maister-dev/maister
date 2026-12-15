// @vitest-environment jsdom

import type { PersonalHostInventory } from "@/lib/execution-host/personal-inventory";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { PersonalExecutionHosts } from "@/components/settings/personal-execution-hosts";
import messages from "@/messages/en.json";

const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

it("IT-ONB-08 IT-EDGE-HBA-08 keeps project offers explicit and focuses the requested owned host", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const withdrawal = Promise.withResolvers<Response>();
  const fetcher = vi
    .fn(async () => new Response(null, { status: 204 }))
    .mockReturnValueOnce(withdrawal.promise);

  vi.stubGlobal("fetch", fetcher);
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);
  const copy = messages.settings.personalExecutionHosts;
  const projects = [{ id: "first", name: "First" }];
  const laptop = { id: "laptop", label: "Laptop", connected: false };
  const desktop = { id: "desktop", label: "Desktop", connected: true };
  const render = (
    inventory: PersonalHostInventory,
    initialHostId: string | null = null,
    requestedHostMissing = false,
  ) =>
    act(async () => {
      const provider = {
        locale: "en",
        messages,
        timeZone: "UTC",
        children: createElement(PersonalExecutionHosts, {
          key:
            initialHostId ?? (requestedHostMissing ? "missing" : "inventory"),
          inventory,
          canSelfRegister: true,
          origin: "https://example.test",
          initialHostId,
          requestedHostMissing,
        }),
      };

      root.render(createElement(NextIntlClientProvider, provider));
    });
  const button = (label: string) =>
    [...document.querySelectorAll("button")].findLast(
      (item) => item.textContent === label,
    )!;
  const chooseProject = () =>
    act(async () => {
      const select = container.querySelectorAll("select")[1];

      select.value = [...select.options].find(
        (option) => option.textContent === "First",
      )!.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

  try {
    await render({ hosts: [], projects, offers: [] });
    expect(container.textContent).toContain(copy.selfRegistration);
    expect(container.textContent).toContain(
      "maister-supervisor start --web https://example.test",
    );
    expect(container.textContent).not.toContain(copy.empty);
    await render({
      projects,
      hosts: [laptop, desktop],
      offers: [
        {
          hostId: laptop.id,
          projectId: "first",
          approval: "approved",
          revision: "7",
          withdrawn: false,
        },
      ],
    });
    expect(container.textContent).toContain(
      "maister-supervisor start --web https://example.test",
    );
    expect(container.textContent).toContain(copy.approved);
    await chooseProject();
    await act(async () => button(copy.withdraw).click());
    expect(fetcher).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      laptop.label,
    );
    await act(async () => button(copy.withdraw).click());
    expect(fetcher).toHaveBeenCalledWith(
      "/api/me/execution-hosts/laptop/offers/first",
      {
        method: "DELETE",
        headers: { "If-Match": '"7"' },
      },
    );
    const pendingDialog = document.querySelector('[role="dialog"]');

    expect(pendingDialog).not.toBeNull();
    expect(
      [...pendingDialog!.querySelectorAll("button")].every(
        (item) => item.disabled,
      ),
    ).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    await act(async () =>
      withdrawal.resolve(new Response(null, { status: 204 })),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
    await render({ projects, hosts: [desktop], offers: [] });
    expect(container.textContent).not.toContain(laptop.label);
    expect(button(copy.offer).disabled).toBe(true);
    await chooseProject();
    await act(async () => button(copy.offer).click());
    expect(fetcher).toHaveBeenLastCalledWith(
      "/api/me/execution-hosts/desktop/offers/first",
      {
        method: "PUT",
        headers: { "If-Match": '"0"' },
      },
    );
    fetcher.mockClear();
    await render(
      { projects, hosts: [laptop, desktop], offers: [] },
      desktop.id,
    );
    expect(button(desktop.label)).toBeDefined();
    expect(
      document.activeElement?.closest("[data-slot='select']")?.textContent,
    ).toContain(copy.project);
    expect(fetcher).not.toHaveBeenCalled();
    await render({ projects, hosts: [laptop], offers: [] }, null, true);
    expect(document.activeElement).toBe(container.querySelector("h2"));
    expect(container.querySelectorAll("select")).toHaveLength(1);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
