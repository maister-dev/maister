import { expect, test } from "@playwright/test";
import { decodeJwt } from "jose";
import { Pool } from "pg";

import { resolvePostgresDbUrl } from "../lib/db/postgres-url";
import { freePort } from "../test-support/real-supervisor";
import { startRealWeb, type RealWeb } from "../test-support/real-web";
import { resolveTestWorktreesRoot } from "../test-support/worktree-test-root";

import { browserStatePath } from "./_seed/state";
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

async function cleanupOidcE2eRows(): Promise<void> {
  const pool = new Pool({ connectionString: resolvePostgresDbUrl() });

  try {
    await pool.query("DELETE FROM users WHERE email = ANY($1::text[])", [
      [ADMIN_PERSONA.email, MEMBER_PERSONA.email],
    ]);
    await pool.query(
      "DELETE FROM oidc_logout_revocations WHERE provider = $1",
      ["keycloak"],
    );
    await pool.query("DELETE FROM oidc_logout_jti_cache WHERE provider = $1", [
      "keycloak",
    ]);
  } finally {
    await pool.end();
  }
}

test.describe.serial("OIDC / Keycloak SSO end-to-end (E2E-OIDC-12)", () => {
  test.beforeAll(async () => {
    test.setTimeout(90_000);
    await cleanupOidcE2eRows();
    idp = await startMockOidcIdp(ADMIN_PERSONA);
    const webPort = await freePort();
    const webOrigin = `http://127.0.0.1:${webPort}`;

    oidcWeb = await startRealWeb({
      port: webPort,
      databaseUrl: resolvePostgresDbUrl(),
      runtimeRoot: browserStatePath("runtime"),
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
            requireMappedRole: true,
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
    await cleanupOidcE2eRows();
  });

  test("E2E-OIDC-12: hybrid login, PKCE admin/member role sync, account/admin guards, Back-Channel Logout, and RP-Initiated Logout", async ({
    browser,
  }) => {
    // 1. Hybrid /login renders SSO button + local form while hiding Create Account tab
    const adminCtx = await browser.newContext();

    try {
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

      // /admin/users displays human-friendly provider chip & UserEditModal locks IdP-managed role + OIDC-only password
      await adminPage.goto(`${oidcWeb.url}/admin/users`);
      const adminRow = adminPage.getByRole("row").filter({
        has: adminPage.getByText(ADMIN_PERSONA.email, { exact: true }),
      });

      await expect(adminRow).toBeVisible();
      await expect(adminRow).toContainText("Keycloak");
      await adminRow.getByRole("button", { name: /edit/i }).click();
      await expect(
        adminPage.getByTestId("role-idp-managed-hint"),
      ).toBeVisible();
      await expect(
        adminPage
          .getByRole("dialog")
          .locator('button[aria-haspopup="listbox"]')
          .first(),
      ).toBeDisabled();
      await expect(
        adminPage.getByTestId("password-idp-managed-hint"),
      ).toBeVisible();
    } finally {
      await adminCtx.close();
    }

    // 3. Non-admin member OIDC login -> NAV-02 lands on /work (NOT /)
    const memberCtx = await browser.newContext();
    const parallelCtx = await browser.newContext();

    try {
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

      const logoutSid = idp.getLastSid();
      const parallelPage = await parallelCtx.newPage();

      await parallelPage.goto(`${oidcWeb.url}/login`);
      await parallelPage.locator('button[data-provider-id="keycloak"]').click();
      await parallelPage.waitForURL(`${oidcWeb.url}/work`, { timeout: 30_000 });
      expect(idp.getLastSid()).not.toBe(logoutSid);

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
      expect(decodeJwt(logouts[0].idTokenHint!).sid).toBe(logoutSid);
      expect(logouts[0].postLogoutRedirectUri).toBe(`${oidcWeb.url}/login`);

      await parallelPage.goto(`${oidcWeb.url}/work`);
      await expect(parallelPage).toHaveURL(`${oidcWeb.url}/work`);

      // Confirm local Auth.js session cookie was actually cleared (revisiting /work redirects to /login)
      await memberPage.goto(`${oidcWeb.url}/work`);
      await memberPage.waitForURL(/\/login/, { timeout: 30_000 });

      // Verify zero secret leakage in web server logs
      const logs = await oidcWeb.logTail(64 * 1024);

      expect(logs).not.toContain(idp.clientSecret);
      expect(logs).not.toContain(logouts[0].idTokenHint!);
    } finally {
      await Promise.all([memberCtx.close(), parallelCtx.close()]);
    }
  });

  test("an OIDC refusal preserves the protected destination for retry", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const destination = "/account?view=identities";

    try {
      const page = await context.newPage();
      const signIn = page.locator('button[data-provider-id="keycloak"]');

      idp.setPersona({ ...MEMBER_PERSONA, roles: [] });
      await page.goto(`${oidcWeb.url}${destination}`);
      await signIn.click();

      await expect(
        page.getByRole("alert").filter({
          hasText: "does not map to an allowed MAIster role",
        }),
      ).toBeVisible();
      const refusal = new URL(page.url());

      expect(refusal.pathname).toBe("/login");
      expect(refusal.searchParams.get("callbackUrl")).toBe(destination);

      idp.setPersona(MEMBER_PERSONA);
      await signIn.click();
      await expect(page).toHaveURL(`${oidcWeb.url}${destination}`);
    } finally {
      await context.close();
    }
  });
});
