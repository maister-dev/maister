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

it("H-7 offers and withdraws a personal execution host to a company with confirmation dialog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  refresh.mockClear();
  const fetcher = vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );

  vi.stubGlobal("fetch", fetcher);
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);
  const copy = messages.settings.personalExecutionHosts;
  const desktop = { id: "desktop", label: "Desktop", connected: true };
  const IntlProvider = NextIntlClientProvider as React.ComponentType<
    Omit<React.ComponentProps<typeof NextIntlClientProvider>, "children"> & {
      children?: React.ReactNode;
    }
  >;
  const render = (inventory: PersonalHostInventory) =>
    act(async () => {
      root.render(
        createElement(
          IntlProvider,
          {
            locale: "en",
            messages,
            timeZone: "UTC",
          },
          createElement(PersonalExecutionHosts, {
            inventory,
            origin: "https://example.test",
          }),
        ),
      );
    });
  const chooseCompany = () =>
    act(async () => {
      const select = container.querySelector<HTMLSelectElement>(
        '[data-testid="personal-company-offer-select"] select',
      )!;
      const option = [...select.options].find((item) =>
        item.textContent?.includes("co-1"),
      )!;
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

  try {
    await render({
      hosts: [desktop],
      projects: [],
      offers: [],
      companies: [{ id: "co-1" }],
      companyOffers: [],
    });
    const actionBtn = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="personal-company-offer-action"]',
      )!;
    expect(actionBtn().disabled).toBe(true);
    await chooseCompany();
    expect(actionBtn().disabled).toBe(false);
    expect(actionBtn().textContent).toBe(copy.offerCompany);
    await act(async () => actionBtn().click());
    expect(fetcher).toHaveBeenLastCalledWith(
      "/api/execution-hosts/desktop/company-offers/co-1",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: 0 }),
      },
    );

    // Re-render with active company offer -> clicking action opens ConfirmDeleteDialog before DELETE
    fetcher.mockClear();
    await render({
      hosts: [desktop],
      projects: [],
      offers: [],
      companies: [{ id: "co-1" }],
      companyOffers: [
        {
          hostId: "desktop",
          companyId: "co-1",
          revision: "1",
          withdrawn: false,
          granted: true,
        },
      ],
    });
    expect(
      container.querySelector('[data-testid="personal-company-offer-row-desktop-co-1"]')
        ?.textContent,
    ).toContain(copy.companyApproved);
    await chooseCompany();
    expect(actionBtn().textContent).toBe(copy.withdrawCompany);
    await act(async () => actionBtn().click());
    expect(fetcher).not.toHaveBeenCalled();
    const dialog = document.querySelector(
      '[data-testid="withdraw-company-execution-host"]',
    );
    expect(dialog).not.toBeNull();
    const confirmBtn = [...dialog!.querySelectorAll("button")].find(
      (b) => b.textContent === copy.withdrawCompany,
    )!;
    await act(async () => confirmBtn.click());
    expect(fetcher).toHaveBeenLastCalledWith(
      "/api/execution-hosts/desktop/company-offers/co-1",
      {
        method: "DELETE",
        headers: { "If-Match": '"1"' },
      },
    );
    expect(
      document.querySelector('[data-testid="withdraw-company-execution-host"]'),
    ).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
