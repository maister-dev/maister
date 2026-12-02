import "server-only";

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import pino from "pino";

import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "auth-token-crypto",
  level: process.env.LOG_LEVEL ?? "info",
});

const ENVELOPE_PREFIX = "enc:v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HKDF_SALT = Buffer.from("maister-oidc-token-v1", "utf8");
const HKDF_INFO = Buffer.from("accounts-token-encryption", "utf8");

export type AccountTokenField = "access_token" | "refresh_token" | "id_token";

export interface AccountTokenCryptoContext {
  provider: string;
  providerAccountId: string;
  field: AccountTokenField;
}

export interface LogoutHintCryptoContext {
  provider: string;
  providerAccountId: string;
  field: "logout_hint";
  userId: string;
  issuer: string;
  hintId: string;
}

type TokenCryptoContext = AccountTokenCryptoContext | LogoutHintCryptoContext;

function deriveKey(env: Record<string, string | undefined>): Buffer {
  const dedicated = env.MAISTER_OIDC_TOKEN_ENCRYPTION_KEY?.trim();

  if (dedicated) {
    log.debug(
      { source: "dedicated_env" },
      "[auth-token-crypto.deriveKey] deriving key",
    );

    if (/^[0-9a-fA-F]{64}$/.test(dedicated)) {
      return Buffer.from(dedicated, "hex");
    }

    const b64 = Buffer.from(dedicated, "base64");

    if (b64.length === KEY_BYTES && b64.toString("base64") === dedicated) {
      return b64;
    }

    if (Buffer.byteLength(dedicated, "utf8") < KEY_BYTES) {
      throw new MaisterError(
        "CONFIG",
        "MAISTER_OIDC_TOKEN_ENCRYPTION_KEY must be at least 32 bytes",
      );
    }

    return Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(dedicated, "utf8"),
        HKDF_SALT,
        HKDF_INFO,
        KEY_BYTES,
      ),
    );
  }

  const authSecret = env.AUTH_SECRET?.trim();

  if (!authSecret) {
    throw new MaisterError(
      "CONFIG",
      "AUTH_SECRET or MAISTER_OIDC_TOKEN_ENCRYPTION_KEY is required for OIDC token encryption",
    );
  }

  log.debug(
    { source: "hkdf_auth_secret" },
    "[auth-token-crypto.deriveKey] deriving key",
  );

  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(authSecret, "utf8"),
      HKDF_SALT,
      HKDF_INFO,
      KEY_BYTES,
    ),
  );
}

function buildAad(ctx: TokenCryptoContext): Buffer {
  if (ctx.field === "logout_hint") {
    return Buffer.from(
      JSON.stringify([
        ctx.field,
        ctx.provider,
        ctx.providerAccountId,
        ctx.issuer,
        ctx.userId,
        ctx.hintId,
      ]),
      "utf8",
    );
  }

  return Buffer.from(
    `${ctx.provider}:${ctx.providerAccountId}:${ctx.field}`,
    "utf8",
  );
}

export function isEncryptedAccountToken(
  value: string | null | undefined,
): boolean {
  return typeof value === "string" && value.startsWith(ENVELOPE_PREFIX);
}

export function validateTokenEncryptionKey(
  env: Record<string, string | undefined> = process.env,
): void {
  deriveKey(env);
}

export function encryptAccountToken(
  plaintext: string,
  ctx: TokenCryptoContext,
  env: Record<string, string | undefined> = process.env,
): string {
  const key = deriveKey(env);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);

  cipher.setAAD(buildAad(ctx));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return `${ENVELOPE_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptAccountToken(
  envelope: string,
  ctx: TokenCryptoContext,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) {
    log.warn(
      { provider: ctx.provider, field: ctx.field, reason: "invalid_prefix" },
      "[auth-token-crypto.decryptAccountToken] token envelope malformed",
    );
    throw new MaisterError("CONFIG", "Stored OIDC token envelope is invalid");
  }

  const parts = envelope.slice(ENVELOPE_PREFIX.length).split(":");

  if (parts.length !== 3) {
    log.warn(
      { provider: ctx.provider, field: ctx.field, reason: "invalid_segments" },
      "[auth-token-crypto.decryptAccountToken] token envelope malformed",
    );
    throw new MaisterError("CONFIG", "Stored OIDC token envelope is invalid");
  }

  const iv = Buffer.from(parts[0], "base64url");
  const tag = Buffer.from(parts[1], "base64url");
  const ciphertext = Buffer.from(parts[2], "base64url");

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    log.warn(
      { provider: ctx.provider, field: ctx.field, reason: "invalid_length" },
      "[auth-token-crypto.decryptAccountToken] token envelope length invalid",
    );
    throw new MaisterError("CONFIG", "Stored OIDC token envelope is invalid");
  }

  const key = deriveKey(env);

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);

    decipher.setAAD(buildAad(ctx));
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);

    return decrypted.toString("utf8");
  } catch {
    log.error(
      {
        provider: ctx.provider,
        field: ctx.field,
        reason: "auth_tag_or_aad_mismatch",
      },
      "[auth-token-crypto.decryptAccountToken] decryption failed",
    );
    throw new MaisterError(
      "CONFIG",
      "Failed to decrypt stored OIDC token (key mismatch or tampered envelope)",
    );
  }
}
