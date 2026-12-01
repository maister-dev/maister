import path from "node:path";

import { expect, test } from "@playwright/test";

import { resolvePostgresDbUrl } from "../lib/db/postgres-url";
import { freePort } from "../test-support/real-supervisor";
import { startRealWeb, type RealWeb } from "../test-support/real-web";
import { resolveTestWorktreesRoot } from "../test-support/worktree-test-root";

import {
  startMockOidcIdp,
  type MockOidcPersona,
  type StartedMockOidcIdp,
} from "./_fixtures/mock-oidc-idp";
import { STUB_SUPERVISOR_URL } from "./_seed/stub-supervisor";

const ADMIN_PERSONA: MockOidcPersona = {
  sub: "e2e-kc-admin-sub",
  email: "e2e-kc-admin@maister.local",
  name: "Keycloak E2E Admin",
  roles: ["maister-admin"],
  groups: [],
};

const MEMBER_PERSONA: MockOidcPersona = {
  sub: "e2e-kc-member-sub",
  email: "e2e-kc-member@maister.local",
  name: "Keycloak E2E Member",
  roles: ["maister-member"],
  groups: [],
};

let idp: StartedMockOidcIdp;
let oidcWeb: RealWeb;

test.describe.serial("OIDC / Keycloak SSO end-to-end (E2E-OIDC-12)", () => {
  test.beforeAll(async () => {
    test.setTimeout(90_000);
    idp = await startMockOidcIdp(ADMIN_PERSONA);
    const webPort = await freePort();
    const webOrigin = `http://127.0.0.1:${webPort}`;

    oidcWeb = await startRealWeb({
      port: webPort,
      databaseUrl: resolvePostgresDbUrl(),
      runtimeRoot: path.resolve("e2e/.runtime"),
      worktreesRoot: resolveTestWorktreesRoot("e2e", process.env),
      supervisorUrl: STUB_SUPERVISOR_URL,
      authSecret:
        process.env.AUTH_SECRET ?? "e2e-insecure-test-secret-change-me",
      env: {
        AUTH_URL: webOrigin,
        LOG_LEVEL: "debug",
        MAISTER_SCHEDULER_TIMER_ENABLED: "false",
        MAISTER_AUTH_LOCAL_ENABLED: "true",
        MAISTER_AUTH_PROVIDERS: JSON.stringify([
          {
            id: "keycloak",
            kind: "oidc",
            name: "Keycloak",
            issuer: idp.issuer,
            clientId: idp.clientId,
            clientSecret: idp.clientSecret,
            allowInsecureHttp: true,
            provisioningMode: "auto_active",
            linkByEmail: "verified_only",
            roleSyncMode: "sync_on_login",
            roleClaims: ["realm_access.roles"],
            roleMap: {
              admin: ["maister-admin"],
              member: ["maister-member"],
              viewer: ["maister-viewer"],
            },
            defaultRole: "viewer",
            federatedLogout: true,
            backchannelLogout: true,
          },
        ]),
      },
    });
  });

  test.afterAll(async () => {
    await oidcWeb?.stop();
    await idp?.stop();
  });

  test("E2E-OIDC-12: hybrid login, PKCE admin/member role sync, account/admin guards, Back-Channel Logout, and RP-Initiated Logout", async ({
    browser,
  }) => {
    // 1. Hybrid /login renders SSO button + local form while hiding Create Account tab
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();

    await adminPage.goto(`${oidcWeb.url}/login`);
    await expect(
      adminPage.locator('button[data-provider-id="keycloak"]'),
    ).toBeVisible();
    await expect(adminPage.locator('input[name="email"]')).toBeVisible();
    await expect(
      adminPage.getByRole("tab", { name: /create account/i }),
    ).toHaveCount(0);

    // 2. Admin OIDC PKCE round-trip -> auto_active -> NAV-02 lands on Desk (/)
    idp.setPersona(ADMIN_PERSONA);
    await adminPage.locator('button[data-provider-id="keycloak"]').click();
    await adminPage.waitForURL(`${oidcWeb.url}/`, { timeout: 30_000 });

    // /admin/users displays provider chip & UserEditModal locks IdP-managed role + OIDC-only password
    await adminPage.goto(`${oidcWeb.url}/admin/users`);
    const adminRow = adminPage.locator("tr", {
      hasText: ADMIN_PERSONA.email,
    });

    await expect(adminRow).toBeVisible();
    await expect(adminRow).toContainText("keycloak");
    await adminRow.getByRole("button", { name: /edit/i }).click();
    await expect(
      adminPage.getByTestId("role-idp-managed-hint"),
    ).toBeVisible();
    await expect(
      adminPage.getByTestId("password-idp-managed-hint"),
    ).toBeVisible();
    await adminCtx.close();

    // 3. Non-admin member OIDC login -> NAV-02 lands on /work (NOT /)
    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();

    idp.setPersona(MEMBER_PERSONA);
    await memberPage.goto(`${oidcWeb.url}/login`);
    await memberPage.locator('button[data-provider-id="keycloak"]').click();
    await memberPage.waitForURL(`${oidcWeb.url}/work`, { timeout: 30_000 });

    const memberSid = idp.getLastSid();

    expect(memberSid).toBeTruthy();

    // /account displays Connected Identity Providers card and hides Change Password action
    await memberPage.goto(`${oidcWeb.url}/account`);
    const connectedCard = memberPage.getByTestId(
      "connected-identity-providers",
    );

    await expect(connectedCard).toBeVisible();
    await expect(connectedCard).toContainText("Keycloak");
    await expect(connectedCard).toContainText(MEMBER_PERSONA.email);
    await expect(
      memberPage.locator('a[href="/account/password"]'),
    ).toHaveCount(0);

    // /account/password shows provider-managed notice instead of password form
    await memberPage.goto(`${oidcWeb.url}/account/password`);
    await expect(
      memberPage.getByTestId("password-provider-managed-notice"),
    ).toBeVisible();
    await expect(memberPage.locator('input[name="password"]')).toHaveCount(0);

    // 4. Back-Channel Logout 1.0 revokes active session -> next navigation clears cookie & shows error without loop
    const bclRes = await idp.sendBackchannelLogout(
      `${oidcWeb.url}/api/auth/oidc/backchannel-logout/keycloak`,
      { sub: MEMBER_PERSONA.sub, sid: memberSid! },
    );

    expect(bclRes.status).toBe(200);
    expect(bclRes.cacheControl).toContain("no-store");

    await memberPage.goto(`${oidcWeb.url}/work`);
    await memberPage.waitForURL(/\/login\?error=session_revoked/, {
      timeout: 30_000,
    });
    await expect(memberPage.locator('p[role="alert"]')).toContainText(
      /session was ended by your identity provider/i,
    );

    // 5. Sign in again and exercise RP-Initiated Federated Logout
    idp.clearLogoutRequests();
    await memberPage.locator('button[data-provider-id="keycloak"]').click();
    await memberPage.waitForURL(`${oidcWeb.url}/work`, { timeout: 30_000 });

    // Open user menu, confirm Change Password is hidden for OIDC-only user, and submit Sign out
    await memberPage
      .getByRole("button", { name: new RegExp(MEMBER_PERSONA.name) })
      .click();
    await expect(
      memberPage.locator('a[href="/account/password"]'),
    ).toHaveCount(0);
    await memberPage.getByRole("button", { name: /sign out/i }).click();

    await memberPage.waitForURL(/\/login/, { timeout: 30_000 });

    const logouts = idp.getLogoutRequests();

    expect(logouts).toHaveLength(1);
    expect(logouts[0].clientId).toBe(idp.clientId);
    expect(logouts[0].idTokenHint).toBeTruthy();
    expect(logouts[0].postLogoutRedirectUri).toBe(`${oidcWeb.url}/login`);

    // Verify zero secret leakage in web server logs
    const logs = await oidcWeb.logTail(64 * 1024);

    expect(logs).not.toContain(idp.clientSecret);
    expect(logs).not.toContain(logouts[0].idTokenHint!);

    await memberCtx.close();
  });
});
