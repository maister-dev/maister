// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { AdminUsersTable } from "@/components/admin/users-table";
import messages from "@/messages/en.json";

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
let searchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/users",
  useRouter: () => ({ refresh: vi.fn(), replace }),
  useSearchParams: () => searchParams,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  replace.mockClear();
  searchParams = new URLSearchParams();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  const providerProps = {
    children: element,
    locale: "en",
    messages,
    timeZone: "UTC",
  };

  act(() => root.render(createElement(NextIntlClientProvider, providerProps)));
}

async function filter(label: string, option: string): Promise<void> {
  const trigger = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  )!;

  expect(trigger).not.toBeNull();
  act(() => trigger.focus());
  await act(async () => trigger.click());
  const entry = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((element) => element.textContent === option);

  expect(entry).toBeDefined();
  await act(async () => entry!.click());
}

it("UT-UIB-05 retains search and existing filters when applying role, status, and project selection", async () => {
  const text = messages.adminUsers;

  searchParams = new URLSearchParams("q=alex&page=2&perPage=10");

  render(
    createElement(AdminUsersTable, {
      filters: { projectId: "all", q: "alex", role: "all", status: "all" },
      page: 2,
      perPage: 10,
      projectOptions: [{ id: "project-1", name: "Pilot" }],
      total: 40,
      users: [],
    }),
  );

  await filter(text.filterRoleAll, text.role.admin);
  expectFilterQuery({ perPage: "10", q: "alex", role: "admin" });
  await filter(text.filterAll, text.status.pending);
  expectFilterQuery({
    perPage: "10",
    q: "alex",
    role: "admin",
    status: "pending",
  });
  await filter(text.filterProjectAll, "Pilot");
  expectFilterQuery({
    perPage: "10",
    projectId: "project-1",
    q: "alex",
    role: "admin",
    status: "pending",
  });
  await filter(text.filterRoleAll, text.filterRoleAll);
  expectFilterQuery({
    perPage: "10",
    projectId: "project-1",
    q: "alex",
    status: "pending",
  });
});

function expectFilterQuery(expected: Record<string, string>): void {
  const [href, options] = replace.mock.lastCall ?? [];

  expect(href).toEqual(expect.stringMatching(/^\/admin\/users\?/));
  expect(
    Object.fromEntries(new URL(String(href), "http://localhost").searchParams),
  ).toEqual(expected);
  expect(options).toEqual({ scroll: false });
}

it("renders IdP provider badges and locks IdP-managed role and OIDC-only password controls in UserEditModal", async () => {
  render(
    createElement(AdminUsersTable, {
      filters: { projectId: "all", q: "", role: "all", status: "all" },
      page: 1,
      perPage: 25,
      projectOptions: [],
      total: 1,
      users: [
        {
          id: "u-oidc-1",
          name: "Keycloak Member",
          email: "kc.member@example.com",
          role: "member",
          status: "active",
          mustChangePassword: false,
          lastLoginAt: "2026-01-01T00:00:00Z",
          createdAt: "2026-01-01T00:00:00Z",
          statusUpdatedAt: null,
          statusUpdatedBy: null,
          projects: [],
          hasLocalPassword: false,
          providers: ["keycloak"],
          providerItems: [{ id: "keycloak", name: "Corporate Keycloak" }],
          roleManagedByProvider: "keycloak",
          roleManagedByProviderName: "Corporate Keycloak",
          isRoleIdpManaged: true,
        },
      ],
    }),
  );

  expect(document.body.textContent).toContain("Corporate Keycloak");

  const editBtn = document.querySelector<HTMLButtonElement>(
    'button[aria-label*="Keycloak Member"]',
  )!;

  await act(async () => editBtn.click());

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

  expect(dialog).not.toBeNull();
  expect(dialog.querySelector('input[name="new-password"]')).toBeNull();
  const roleHint = dialog.querySelector<HTMLElement>(
    '[data-testid="role-idp-managed-hint"]',
  );
  const passwordHint = dialog.querySelector<HTMLElement>(
    '[data-testid="password-idp-managed-hint"]',
  );

  expect(roleHint).not.toBeNull();
  expect(roleHint?.textContent).toContain("Corporate Keycloak");
  expect(passwordHint).not.toBeNull();

  const roleSelectTrigger = dialog.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  )!;

  expect(roleSelectTrigger).not.toBeNull();
  expect(roleSelectTrigger.disabled).toBe(true);
  expect(roleSelectTrigger.getAttribute("aria-describedby")).toBe(roleHint?.id);
});
