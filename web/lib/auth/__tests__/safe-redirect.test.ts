import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", () => ({
  customFetch: Symbol("custom-fetch"),
}));

import { createLoopbackAwareOAuthFetch } from "@/lib/auth/providers";
import {
  resolveRequestOriginFromHeaders,
  resolveRequestPublicOrigin,
  sanitizeRelativeRedirect,
} from "@/lib/auth/safe-redirect";

describe("safe relative redirect sanitizer (OIDC-E13)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("preserves safe same-origin relative paths and rejects open-redirect payloads", () => {
    expect(sanitizeRelativeRedirect("/projects/demo?tab=board")).toBe(
      "/projects/demo?tab=board",
    );
    expect(sanitizeRelativeRedirect("/")).toBe("/");
    expect(sanitizeRelativeRedirect(undefined)).toBe("/");
    expect(sanitizeRelativeRedirect("")).toBe("/");
    expect(sanitizeRelativeRedirect("https://evil.test/phish")).toBe("/");
    expect(sanitizeRelativeRedirect("//evil.test/phish")).toBe("/");
    expect(sanitizeRelativeRedirect("/\\evil.test")).toBe("/");
    expect(sanitizeRelativeRedirect("/foo\r\nSet-Cookie: bad=1")).toBe("/");
    expect(sanitizeRelativeRedirect("javascript:alert(1)")).toBe("/");
  });

  it("resolves public origin from AUTH_URL unconditionally and ignores spoofable X-Forwarded-* headers", () => {
    vi.stubEnv("AUTH_URL", "https://maister.corp.example/app");

    const req = {
      headers: new Headers({
        host: "evil-host.test",
        "x-forwarded-host": "attacker.example",
        "x-forwarded-proto": "https",
      }),
      nextUrl: new URL("http://127.0.0.1:3000/api/auth/post-login"),
    };

    expect(resolveRequestPublicOrigin(req)).toBe(
      "https://maister.corp.example",
    );
    expect(resolveRequestOriginFromHeaders(req.headers)).toBe(
      "https://maister.corp.example",
    );
  });

  it("falls back to validated Host header + request protocol when AUTH_URL is unset and rejects malformed Host values", () => {
    vi.stubEnv("AUTH_URL", "");

    const req = {
      headers: new Headers({
        host: "127.0.0.1:60677",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
      }),
      nextUrl: new URL("http://localhost:60677/api/auth/post-login"),
    };

    expect(resolveRequestPublicOrigin(req)).toBe("http://127.0.0.1:60677");
    expect(resolveRequestOriginFromHeaders(req.headers)).toBe(
      "http://127.0.0.1:60677",
    );

    for (const badHost of [
      "a@evil.example",
      "evil.example/path",
      "one.test,two.test",
      "bad host",
      "evil.attacker.example",
    ]) {
      const badHeaders = new Headers({ host: badHost });

      expect(
        resolveRequestPublicOrigin({
          headers: badHeaders,
          nextUrl: new URL("http://localhost:3000/login"),
        }),
      ).toBe("http://localhost:3000");
      expect(resolveRequestOriginFromHeaders(badHeaders)).toBeNull();
    }
  });

  it("restores 127.0.0.1 redirect_uri on OAuth token exchange when NextURL rewrites loopback to localhost", async () => {
    const captured: string[] = [];
    const stubFetch: typeof fetch = async (_input, init) => {
      captured.push((init?.body as URLSearchParams).get("redirect_uri") ?? "");

      return new Response("{}", { status: 200 });
    };

    const loopbackFetch = createLoopbackAwareOAuthFetch("keycloak", stubFetch, {
      AUTH_URL: "http://127.0.0.1:50150",
    });

    await loopbackFetch("http://127.0.0.1:50149/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: "http://localhost:50150/api/auth/callback/keycloak",
      }),
    });

    // Different provider path or non-loopback AUTH_URL stays untouched
    await loopbackFetch("http://127.0.0.1:50149/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: "http://localhost:50150/api/auth/callback/other",
      }),
    });

    const prodFetch = createLoopbackAwareOAuthFetch("keycloak", stubFetch, {
      AUTH_URL: "https://maister.corp.example",
    });

    await prodFetch("https://idp.corp.example/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: "http://localhost:3000/api/auth/callback/keycloak",
      }),
    });

    expect(captured).toEqual([
      "http://127.0.0.1:50150/api/auth/callback/keycloak",
      "http://localhost:50150/api/auth/callback/other",
      "http://localhost:3000/api/auth/callback/keycloak",
    ]);
  });
});
