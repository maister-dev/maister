// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { AdminUsersTable } from "@/components/admin/users-table";
import messages from "@/messages/en.json";

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/users",
  useRouter: () => ({ refresh: vi.fn(), replace }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  replace.mockClear();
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

  render(
    createElement(AdminUsersTable, {
      filters: { projectId: "all", q: "alex", role: "all", status: "all" },
      page: 2,
      perPage: 25,
      projectOptions: [{ id: "project-1", name: "Pilot" }],
      total: 40,
      users: [],
    }),
  );

  await filter(text.filterRoleAll, text.role.admin);
  expect(replace).toHaveBeenLastCalledWith("/admin/users?q=alex&role=admin", {
    scroll: false,
  });
  await filter(text.filterAll, text.status.pending);
  expect(replace).toHaveBeenLastCalledWith(
    "/admin/users?q=alex&role=admin&status=pending",
    { scroll: false },
  );
  await filter(text.filterProjectAll, "Pilot");
  expect(replace).toHaveBeenLastCalledWith(
    "/admin/users?q=alex&role=admin&status=pending&projectId=project-1",
    { scroll: false },
  );
  await filter(text.filterRoleAll, text.filterRoleAll);
  expect(replace).toHaveBeenLastCalledWith(
    "/admin/users?q=alex&status=pending&projectId=project-1",
    { scroll: false },
  );
});
