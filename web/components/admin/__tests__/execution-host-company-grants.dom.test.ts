// @vitest-environment jsdom

import type { AdminCompanyHostGrantsSnapshot } from "@/lib/execution-host/admin-company-grants";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ExecutionHostCompanyGrants } from "@/components/admin/execution-host-company-grants";
import messages from "@/messages/en.json";

const refresh = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh, replace }),
  usePathname: () => "/admin/execution-host",
  useSearchParams: () => new URLSearchParams(),
}));

it("H-7 confirms company grant revocation via ConfirmDialog, enforces mutual exclusion on preferences, handles 403/409 errors, and switches managed companies via URL", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  refresh.mockClear();
  replace.mockClear();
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

  const snapshot: AdminCompanyHostGrantsSnapshot = {
    companyId: "co-1",
    hosts: [
      {
        hostId: "host-a",
        displayName: "Host Alpha",
        isPersonal: false,
        ownerOfferActive: false,
        grantState: "active",
        grantRevision: 2,
      },
    ],
    companies: [
      {
        companyId: "co-1",
        preferences: {
          defaultExecutionHostId: "host-a",
          executionHostPreferenceRevision: 3,
          executionHostAutoPlacement: false,
        },
        hosts: [
          {
            hostId: "host-a",
            displayName: "Host Alpha",
            isPersonal: false,
            ownerOfferActive: false,
            grantState: "active",
            grantRevision: 2,
          },
          {
            hostId: "host-personal",
            displayName: "Personal Unoffered",
            isPersonal: true,
            ownerOfferActive: false,
            grantState: "none",
            grantRevision: 0,
          },
        ],
      },
      {
        companyId: "co-2",
        preferences: {
          defaultExecutionHostId: null,
          executionHostPreferenceRevision: 1,
          executionHostAutoPlacement: true,
        },
        hosts: [
          {
            hostId: "host-a",
            displayName: "Host Alpha",
            isPersonal: false,
            ownerOfferActive: false,
            grantState: "none",
            grantRevision: 0,
          },
        ],
      },
    ],
  };

  try {
    const IntlProvider = NextIntlClientProvider as React.ComponentType<
      Omit<React.ComponentProps<typeof NextIntlClientProvider>, "children"> & {
        children?: React.ReactNode;
      }
    >;
    await act(async () => {
      root.render(
        createElement(
          IntlProvider,
          {
            locale: "en",
            messages,
            timeZone: "UTC",
          },
          createElement(ExecutionHostCompanyGrants, { snapshot }),
        ),
      );
    });

    // 0. Unoffered personal host Authorize button is disabled and table headers carry scope="col" + sr-only Actions
    const unofferedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="company-grant-authorize-host-personal"]',
    )!;
    expect(unofferedBtn.disabled).toBe(true);
    expect(container.querySelectorAll('thead th[scope="col"]')).toHaveLength(4);
    expect(container.querySelector("thead th .sr-only")?.textContent).toBe(
      messages.adminExecutionHost.companyGrants.actions,
    );

    // 1. Clicking Revoke opens ConfirmDialog with visible Cancel button without firing DELETE immediately
    const revokeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="company-grant-revoke-host-a"]',
    )!;
    await act(async () => revokeBtn.click());
    expect(fetcher).not.toHaveBeenCalled();
    const dialog = document.querySelector(
      '[data-testid="company-grant-revoke-dialog-host-a"]',
    );
    expect(dialog).not.toBeNull();
    const cancelBtn = dialog!.querySelector<HTMLButtonElement>(
      '[data-testid="company-grant-revoke-cancel"]',
    )!;
    expect(cancelBtn).not.toBeNull();
    await act(async () => cancelBtn.click());
    expect(
      document.querySelector('[data-testid="company-grant-revoke-dialog-host-a"]'),
    ).toBeNull();

    // 2. Re-open and confirm sends DELETE with If-Match: "2"
    await act(async () => revokeBtn.click());
    const dialog2 = document.querySelector(
      '[data-testid="company-grant-revoke-dialog-host-a"]',
    )!;
    const confirmBtn = dialog2.querySelector<HTMLButtonElement>(
      '[data-testid="company-grant-revoke-confirm"]',
    )!;
    await act(async () => confirmBtn.click());
    expect(fetcher).toHaveBeenCalledWith(
      "/api/admin/execution-hosts/host-a/company-grants/co-1",
      {
        method: "DELETE",
        headers: { "If-Match": '"2"' },
      },
    );
    expect(
      document.querySelector('[data-testid="company-grant-revoke-dialog-host-a"]'),
    ).toBeNull();
    expect(refresh).toHaveBeenCalled();

    // 3. Company placement preferences toggle clears defaultExecutionHostId (mutual exclusion) + saves PATCH
    fetcher.mockClear();
    const autoToggleInput = container.querySelector<HTMLInputElement>(
      '[data-testid="company-auto-placement-toggle"] input[type="checkbox"]',
    )!;
    expect(autoToggleInput.checked).toBe(false);
    await act(async () => {
      autoToggleInput.click();
    });
    expect(autoToggleInput.checked).toBe(true);

    const savePrefsBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="company-preferences-save"]',
    )!;
    await act(async () => savePrefsBtn.click());
    expect(fetcher).toHaveBeenCalledWith(
      "/api/companies/co-1/execution-host-preferences",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 3,
          defaultExecutionHostId: null,
          executionHostAutoPlacement: true,
        }),
      },
    );

    // 3b. Preferences 403 company_host_grant_required maps to specific message (not generic refused)
    fetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: "UNAUTHORIZED",
          details: { reason: "company_host_grant_required" },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );
    await act(async () => savePrefsBtn.click());
    expect(
      container.querySelector('[data-testid="company-preferences-error"]')
        ?.textContent,
    ).toBe(
      messages.adminExecutionHost.companyGrants.preferencesHostGrantRequired,
    );

    // 3c. Preferences 409 conflict displays conflict error and triggers refresh
    refresh.mockClear();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "CONFLICT" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await act(async () => savePrefsBtn.click());
    expect(
      container.querySelector('[data-testid="company-preferences-error"]')
        ?.textContent,
    ).toBe(messages.adminExecutionHost.companyGrants.preferencesConflict);
    expect(refresh).toHaveBeenCalled();

    // 4. Multi-company selector formats company labels, syncs URL query param, and displays co-2 state
    const companySelect = container.querySelector<HTMLSelectElement>("header select")!;
    const co2Option = [...companySelect.options].find((option) =>
      option.textContent?.includes("co-2"),
    )!;
    expect(co2Option).toBeDefined();
    expect(co2Option.textContent).toBe("Company (co-2)");
    await act(async () => {
      companySelect.value = co2Option.value;
      companySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(replace).toHaveBeenCalledWith("/admin/execution-host?company=co-2", {
      scroll: false,
    });
    expect(
      container.querySelector('[data-testid="company-grant-authorize-host-a"]'),
    ).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
