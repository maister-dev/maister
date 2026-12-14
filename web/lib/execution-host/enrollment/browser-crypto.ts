import "server-only";

import { createHmac, hkdfSync } from "node:crypto";

import { canonicalCommandJson } from "../../../../runtime/command-json";

import { MaisterError } from "@/lib/errors";

type BrowserAuthorizationKeys = Readonly<{
  code: Buffer;
  lookup: Buffer;
  binding: Buffer;
  audit: Buffer;
}>;

type CodeContext = Readonly<{
  authorizationId: string;
  requestDigest: string;
  presentationGeneration: number;
}>;

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function deriveBrowserAuthorizationKeys(
  secret: string,
  salt: string,
): BrowserAuthorizationKeys {
  const key = (purpose: string): Buffer =>
    Buffer.from(
      hkdfSync("sha256", secret, salt, `maister:host-auth:${purpose}:v1`, 32),
    );

  return {
    code: key("code-derive"),
    lookup: key("code-lookup"),
    binding: key("session-bind"),
    audit: key("audit"),
  };
}

export function configuredBrowserAuthorizationKeys(): BrowserAuthorizationKeys {
  const secret = process.env.AUTH_SECRET;

  if (!secret)
    throw new MaisterError(
      "CONFIG",
      "Set AUTH_SECRET before enabling personal registration",
    );

  return deriveBrowserAuthorizationKeys(
    secret,
    process.env.MAISTER_HOST_AUTH_KEY_SALT ?? "",
  );
}

export function deriveBrowserAuthorizationCode(
  keys: BrowserAuthorizationKeys,
  context: CodeContext,
): string {
  const digest = createHmac("sha256", keys.code)
    .update(canonicalCommandJson(context))
    .digest();
  const groups = [0, 4, 8].map((offset) =>
    Array.from(
      digest.subarray(offset, offset + 4),
      (byte) => alphabet[byte & 31],
    ).join(""),
  );

  return groups.join("-");
}

export function normalizeBrowserAuthorizationCode(
  value: string,
): string | null {
  if (!/^[a-zA-Z2-9 -]{12,32}$/u.test(value)) return null;
  const result = value.replaceAll(/[- ]/gu, "").toUpperCase();

  return /^[A-HJ-NP-Z2-9]{12}$/u.test(result) ? result : null;
}

export function digestBrowserAuthorizationCode(
  keys: BrowserAuthorizationKeys,
  normalized: string,
): string {
  return createHmac("sha256", keys.lookup)
    .update(normalized, "ascii")
    .digest("hex");
}
