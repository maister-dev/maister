import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  decryptAccountToken,
  encryptAccountToken,
  isEncryptedAccountToken,
  validateTokenEncryptionKey,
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

    // Tampered ciphertext byte (XOR first decoded byte so base64url padding bits never mask the mutation)
    const parts = encrypted.split(":");
    const rawCipher = Buffer.from(parts[4], "base64url");

    rawCipher[0] ^= 0xff;
    const tampered = [
      ...parts.slice(0, 4),
      rawCipher.toString("base64url"),
    ].join(":");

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

    // Tampered auth tag and IV fail closed
    const rawTag = Buffer.from(parts[3], "base64url");

    rawTag[0] ^= 0xff;
    expect(() =>
      decryptAccountToken(
        [
          parts[0],
          parts[1],
          parts[2],
          rawTag.toString("base64url"),
          parts[4],
        ].join(":"),
        ctx,
        baseEnv,
      ),
    ).toThrow();

    const rawIv = Buffer.from(parts[2], "base64url");

    rawIv[0] ^= 0xff;
    expect(() =>
      decryptAccountToken(
        [
          parts[0],
          parts[1],
          rawIv.toString("base64url"),
          parts[3],
          parts[4],
        ].join(":"),
        ctx,
        baseEnv,
      ),
    ).toThrow();

    // Plaintext value without enc:v1: prefix fails closed
    expect(() => decryptAccountToken(token, ctx, baseEnv)).toThrow();

    // Missing or too-short keys fail closed at startup validation and encrypt
    expect(() => encryptAccountToken(token, ctx, {})).toThrow();
    expect(() =>
      validateTokenEncryptionKey({
        MAISTER_OIDC_TOKEN_ENCRYPTION_KEY: "too-short",
      }),
    ).toThrow(/at least 32 bytes/);
    expect(() => validateTokenEncryptionKey(baseEnv)).not.toThrow();
  });
});
