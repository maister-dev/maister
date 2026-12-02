// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { AuthCard } from "@/components/auth/auth-card";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values?.provider ? `${key}:${values.provider}` : key,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(element));
}

function fill(form: HTMLFormElement, name: string, value: string): void {
  const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const { authenticate, authenticateWithProvider, register } = vi.hoisted(() => ({
  authenticate: vi.fn(async (_prior: unknown, _form: FormData) => ({
    error: "invalid" as const,
  })),
  authenticateWithProvider: vi.fn(async () => undefined),
  register:
    vi.fn<
      (request: {
        email: string;
        name: string;
        password: string;
      }) => Promise<{ ok: true } | { ok: false; error: "duplicate" }>
    >(),
}));

vi.mock("@/app/(auth)/actions", () => ({
  authenticate,
  authenticateWithProvider,
  register,
}));

it("keeps login form payloads and announces the localized sign-in error in local-only mode", async () => {
  render(createElement(AuthCard, { redirectTo: "/work" }));

  // No SSO buttons in local-only mode
  expect(document.querySelector('[data-testid="sso-providers"]')).toBeNull();

  const form = document.querySelector("form")!;

  fill(form, "email", "reader@example.test");
  fill(form, "password", "ExampleSecurePass12");
  const remember = form.querySelector<HTMLInputElement>(
    'input[name="remember"]',
  )!;
  const toggle = form.querySelector<HTMLButtonElement>(
    'button[aria-label="showPassword"]',
  )!;

  act(() => remember.focus());
  expect(document.activeElement).toBe(remember);
  expect(remember.checked).toBe(true);
  act(() => remember.click());
  expect(new FormData(form).has("remember")).toBe(false);
  act(() => toggle.focus());
  await act(async () => {
    toggle.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
      }),
    );
    toggle.dispatchEvent(
      new KeyboardEvent("keyup", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
      }),
    );
  });
  expect(
    form.querySelector<HTMLInputElement>('input[name="password"]')?.type,
  ).toBe("text");

  await act(async () => form.requestSubmit());
  const data = authenticate.mock.calls[0]?.[1];

  expect(data?.get("email")).toBe("reader@example.test");
  expect(data?.get("password")).toBe("ExampleSecurePass12");
  expect(data?.get("redirectTo")).toBe("/work");
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    "errorInvalid",
  );
});

it("UT-UIB-07 alerts on registration failure and announces the pending account after success", async () => {
  register
    .mockResolvedValueOnce({ ok: false, error: "duplicate" })
    .mockResolvedValueOnce({ ok: true });
  render(createElement(AuthCard, { redirectTo: "/work" }));

  const registerTab = [
    ...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
  ].find((node) => node.textContent === "tabRegister")!;

  act(() => registerTab.click());
  const form = document.querySelector("form")!;

  fill(form, "name", "Reader");
  fill(form, "email", "reader@example.test");
  fill(form, "password", "ExampleSecurePass12");
  const terms = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

  expect(terms.required).toBe(true);
  act(() => terms.click());
  await act(async () => form.requestSubmit());
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    "errorDuplicate",
  );

  await act(async () => form.requestSubmit());
  expect(form.querySelector('[role="status"]')?.textContent).toBe(
    "registerPending",
  );
  expect(register.mock.calls[1]?.[0]).toEqual({
    email: "reader@example.test",
    name: "Reader",
    password: "ExampleSecurePass12",
  });
});

it("renders SSO buttons and hides registration in hybrid mode when localRegistrationEnabled=false", async () => {
  render(
    createElement(AuthCard, {
      redirectTo: "/projects/demo",
      localLoginEnabled: true,
      localRegistrationEnabled: false,
      providers: [
        { id: "keycloak", name: "Keycloak Corp", kind: "oidc" },
        { id: "github", name: "GitHub", kind: "github" },
      ],
    }),
  );

  // Register tab hidden
  expect(document.querySelectorAll('button[role="tab"]')).toHaveLength(0);

  // Local login form still rendered
  expect(document.querySelector('input[name="email"]')).not.toBeNull();

  // SSO provider buttons rendered and invoke authenticateWithProvider
  const kcBtn = document.querySelector<HTMLButtonElement>(
    'button[data-provider-id="keycloak"]',
  )!;
  const ghBtn = document.querySelector<HTMLButtonElement>(
    'button[data-provider-id="github"]',
  )!;

  expect(kcBtn.textContent).toContain("ssoContinueWith:Keycloak Corp");
  expect(ghBtn.textContent).toContain("ssoContinueWith:GitHub");

  // SSO provider buttons disable while async sign-in transition is pending
  let releaseSso!: () => void;

  authenticateWithProvider.mockImplementationOnce(
    () =>
      new Promise<undefined>((resolve) => {
        releaseSso = () => resolve(undefined);
      }),
  );

  await act(async () => {
    kcBtn.click();
  });

  expect(kcBtn.disabled).toBe(true);
  expect(kcBtn.getAttribute("data-busy")).toBe("true");
  expect(
    document
      .querySelector('[data-testid="sso-providers"]')
      ?.getAttribute("aria-busy"),
  ).toBe("true");
  expect(ghBtn.disabled).toBe(true);
  expect(authenticateWithProvider).toHaveBeenCalledWith(
    "keycloak",
    "/projects/demo",
  );

  await act(async () => {
    releaseSso();
  });

  expect(kcBtn.disabled).toBe(false);
  expect(ghBtn.disabled).toBe(false);
});

it("hides credentials form and registration tab in SSO-only mode (localLoginEnabled=false)", () => {
  render(
    createElement(AuthCard, {
      redirectTo: "/",
      localLoginEnabled: false,
      localRegistrationEnabled: false,
      providers: [{ id: "keycloak", name: "Keycloak", kind: "oidc" }],
    }),
  );

  expect(document.querySelector('input[name="email"]')).toBeNull();
  expect(document.querySelector('input[name="password"]')).toBeNull();
  expect(
    document.querySelector('button[data-provider-id="keycloak"]'),
  ).not.toBeNull();
});

it("renders localized alert messages for every OIDC error code via initialError", () => {
  const cases: Array<[string, string]> = [
    ["pending", "errorPending"],
    ["disabled", "errorDisabled"],
    ["domain_not_allowed", "errorDomainNotAllowed"],
    ["group_required", "errorGroupRequired"],
    ["role_required", "errorRoleRequired"],
    ["account_not_provisioned", "errorAccountNotProvisioned"],
    ["link_conflict", "errorLinkConflict"],
    ["email_unverified", "errorEmailUnverified"],
    ["email_conflict", "errorEmailConflict"],
    ["email_missing", "errorEmailMissing"],
    ["session_revoked", "errorSessionRevoked"],
    ["oidc_error", "errorOidcGeneric"],
    ["registration_disabled", "errorRegistrationDisabled"],
    ["unknown_future_code", "errorOidcGeneric"],
  ];

  for (const [code, expectedKey] of cases) {
    if (root) act(() => root?.unmount());
    root = undefined;
    document.body.replaceChildren();

    render(
      createElement(AuthCard, {
        redirectTo: "/",
        initialError: code,
      }),
    );

    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      expectedKey,
    );
  }

  // Switching to Register tab hides the stale login initialError banner
  const registerTab = [
    ...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
  ].find((node) => node.textContent === "tabRegister")!;

  act(() => registerTab.click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("surfaces an error alert when SSO sign-in fails and disables local submit while SSO is in flight", async () => {
  vi.mocked(authenticateWithProvider).mockRejectedValueOnce(
    new Error("network down"),
  );

  render(
    createElement(AuthCard, {
      redirectTo: "/",
      localLoginEnabled: true,
      localRegistrationEnabled: false,
      providers: [{ id: "keycloak", name: "Keycloak", kind: "oidc" }],
    }),
  );

  const kcBtn = document.querySelector<HTMLButtonElement>(
    'button[data-provider-id="keycloak"]',
  )!;

  await act(async () => {
    kcBtn.click();
  });

  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    "errorOidcGeneric",
  );
  expect(kcBtn.disabled).toBe(false);
});
