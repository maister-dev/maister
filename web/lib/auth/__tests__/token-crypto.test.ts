import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  decryptAccountToken,
  encryptAccountToken,
  isEncryptedAccountToken,
} from "@/lib/auth/token-crypto";
import { isMaisterError } from "@/lib/errors";

describe("OIDC account token AES-256-GCM encryption (OIDC-R04)", () => {
  const baseEnv = {
    AUTH_SECRET: "test-auth-secret-material-at-least-32-chars!!",
  };
  const ctx = {
    provider: "keycloak",
    providerAccountId: "sub-user-123",
    field: "id_token" as const,
  };

  it("UT-OIDC-03 round-trips AES-256-GCM ciphertext with random IV and supports dedicated encryption key", () => {
    const token = "eyJhbGciOiJSUzI1NiJ9.payload.signature-secret";
    const c1 = encryptAccountToken(token, ctx, baseEnv);
    const c2 = encryptAccountToken(token, ctx, baseEnv);

    expect(isEncryptedAccountToken(c1)).toBe(true);
    expect(c1.startsWith("enc:v1:")).toBe(true);
    expect(c1).not.toContain(token);
    expect(c1).not.toBe(c2);
    expect(decryptAccountToken(c1, ctx, baseEnv)).toBe(token);
    expect(decryptAccountToken(c2, ctx, baseEnv)).toBe(token);

    const dedicatedEnv = {
      MAISTER_OIDC_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      AUTH_SECRET: baseEnv.AUTH_SECRET,
    };
    const c3 = encryptAccountToken(token, ctx, dedicatedEnv);

    expect(decryptAccountToken(c3, ctx, dedicatedEnv)).toBe(token);
    // Dedicated key must not decrypt under AUTH_SECRET-only fallback
    expect(() => decryptAccountToken(c3, ctx, baseEnv)).toThrow();
  });

  it("UT-EDGE-OIDC-03 rejects tampered ciphertext, cross-row/field AAD substitution, and missing keys without leaking token bytes", () => {
    const token = "super-sensitive-refresh-token-value";
    const encrypted = encryptAccountToken(token, ctx, baseEnv);

    // Cross-row substitution
    expect(() =>
      decryptAccountToken(
        encrypted,
        { ...ctx, providerAccountId: "other-sub" },
        baseEnv,
      ),
    ).toThrow();

    // Cross-field substitution
    expect(() =>
      decryptAccountToken(
        encrypted,
        { ...ctx, field: "refresh_token" },
        baseEnv,
      ),
    ).toThrow();

    // Tampered ciphertext byte
    const parts = encrypted.split(":");
    const flipped =
      parts[4].slice(0, -1) + (parts[4].endsWith("A") ? "B" : "A");
    const tampered = [...parts.slice(0, 4), flipped].join(":");

    try {
      decryptAccountToken(tampered, ctx, baseEnv);
      expect.unreachable("expected decrypt failure");
    } catch (err) {
      expect(isMaisterError(err)).toBe(true);
      if (isMaisterError(err)) {
        expect(err.code).toBe("CONFIG");
        expect(err.message).not.toContain(token);
        expect(err.message).not.toContain(parts[4]);
      }
    }

    // Missing keys
    expect(() => encryptAccountToken(token, ctx, {})).toThrow();
  });
});
