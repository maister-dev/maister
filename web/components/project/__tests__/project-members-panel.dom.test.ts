// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ProjectMembersPanel } from "@/components/project/project-members-panel";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
const translate = (key: string): string => key;

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("next-intl", () => ({ useTranslations: () => translate }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  refresh.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      createElement(ProjectMembersPanel, {
        slug: "fixture",
        canManage: true,
        selfUserId: "admin-1",
        members: [
          {
            addedBy: "admin-1",
            createdAt: "2026-01-01T00:00:00Z",
            email: "reader@example.test",
            memberId: "member-1",
            name: "Reader",
            role: "member",
            userId: "user-1",
          },
        ],
      }),
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function findButton(scope: ParentNode, label: string): HTMLButtonElement {
  const control = [...scope.querySelectorAll("button")].find(
    (button) =>
      (button.getAttribute("aria-label") ?? button.textContent) === label,
  );

  if (!control) throw new Error(`Missing button ${label}`);

  return control;
}

async function open(
  label: string,
): Promise<{ opener: HTMLButtonElement; dialog: HTMLElement }> {
  const opener = findButton(host, label);

  await act(async () => {
    opener.focus();
    opener.click();
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));
  });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');

  if (!dialog) throw new Error("Member dialog failed to open.");

  return { opener, dialog };
}

it.each(["addMember", "changeRole · Reader", "remove · Reader"])(
  "contains focus and restores the trigger for %s",
  async (label) => {
    const { opener, dialog } = await open(label);

    expect(dialog.getAttribute("data-slot")).toBe("modal-dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
    const close = findButton(dialog, "cancel");

    act(() => close.focus());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => {
      close.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  },
);

it("UT-UIB-13 submits the selected role through the existing member mutation", async () => {
  const request = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 204 }));

  vi.stubGlobal("fetch", request);
  const { dialog } = await open("changeRole · Reader");
  const select = dialog.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  )!;

  await act(async () => select.click());
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((element) => element.textContent?.trim() === "roleAdmin");

  expect(option).toBeDefined();
  await act(async () => option?.click());
  await act(async () => findButton(dialog, "save").click());

  expect(request).toHaveBeenCalledExactlyOnceWith(
    "/api/projects/fixture/members/member-1",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ role: "admin", expectedRole: "member" }),
    }),
  );
  expect(refresh).toHaveBeenCalledOnce();
});

it("shows synced provider badge and disables role/remove buttons only when isIdpManaged is true, and uses localized API errors", async () => {
  act(() =>
    root.render(
      createElement(ProjectMembersPanel, {
        slug: "fixture",
        canManage: true,
        selfUserId: "admin-1",
        members: [
          {
            addedBy: "oidc:keycloak",
            createdAt: "2026-01-01T00:00:00Z",
            email: "synced@example.test",
            memberId: "member-idp",
            name: "Synced User",
            role: "member",
            userId: "user-idp",
            managedByProvider: "keycloak",
            managedByProviderName: "Corporate Keycloak",
            isIdpManaged: true,
          },
          {
            addedBy: "oidc:legacy",
            createdAt: "2026-01-01T00:00:00Z",
            email: "stale@example.test",
            memberId: "member-stale",
            name: "Stale Provider User",
            role: "member",
            userId: "user-stale",
            managedByProvider: "removed-idp",
            isIdpManaged: false,
          },
        ],
      }),
    ),
  );

  // Active IdP-managed row shows badge with human-friendly name and disables buttons with full sr-only hint
  const badges = host.querySelectorAll('[data-testid="idp-managed-badge"]');

  expect(badges).toHaveLength(1);
  const changeBtn = findButton(host, "changeRole · Synced User");
  const removeBtn = findButton(host, "remove · Synced User");

  expect(changeBtn.disabled).toBe(true);
  expect(removeBtn.disabled).toBe(true);
  const hintId = changeBtn.getAttribute("aria-describedby");

  expect(hintId).toBe("idp-hint-member-idp");
  expect(removeBtn.getAttribute("aria-describedby")).toBe(hintId);
  const srHint = host.querySelector(`#${hintId}`);

  expect(srHint).not.toBeNull();
  expect(srHint?.className).toContain("sr-only");

  // Stale managedByProvider with isIdpManaged=false does NOT show badge or disable buttons
  const staleChangeBtn = findButton(host, "changeRole · Stale Provider User");
  const staleRemoveBtn = findButton(host, "remove · Stale Provider User");

  expect(staleChangeBtn.disabled).toBe(false);
  expect(staleRemoveBtn.disabled).toBe(false);

  // Unknown server error never leaks raw body.message into the dialog alert
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            code: "UNKNOWN_ERROR",
            message: "raw internal secret",
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
    ),
  );

  const { dialog } = await open("remove · Stale Provider User");

  await act(async () => findButton(dialog, "remove").click());
  const alert = dialog.querySelector('[role="alert"]');

  expect(alert?.textContent).not.toContain("raw internal secret");
  expect(alert?.textContent).toBe("requestFailed");
});
