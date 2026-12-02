import "server-only";

import { randomUUID } from "node:crypto";

import { and, eq, gt } from "drizzle-orm";
import pino from "pino";

import {
  decryptAccountToken,
  encryptAccountToken,
  type LogoutHintCryptoContext,
} from "@/lib/auth/token-crypto";
import { getDb } from "@/lib/db/client";
import { oidcLogoutHints } from "@/lib/db/schema";

const log = pino({
  name: "auth-oidc-logout-hints",
  level: process.env.LOG_LEVEL ?? "info",
});

const HINT_TTL_MS = 31 * 24 * 60 * 60 * 1000;

interface LogoutHintOwner {
  userId: string;
  providerId: string;
  providerAccountId: string;
  issuer: string;
}

function hintCryptoContext(
  owner: LogoutHintOwner,
  hintId: string,
): LogoutHintCryptoContext {
  return {
    field: "logout_hint",
    userId: owner.userId,
    provider: owner.providerId,
    providerAccountId: owner.providerAccountId,
    issuer: owner.issuer,
    hintId,
  };
}

export async function saveOidcLogoutHint(
  input: LogoutHintOwner & { idToken: string },
): Promise<string> {
  const hintId = randomUUID();
  const encryptedIdToken = encryptAccountToken(
    input.idToken,
    hintCryptoContext(input, hintId),
  );

  await getDb()
    .insert(oidcLogoutHints)
    .values({
      id: hintId,
      userId: input.userId,
      provider: input.providerId,
      providerAccountId: input.providerAccountId,
      issuer: input.issuer,
      encryptedIdToken,
      expiresAt: new Date(Date.now() + HINT_TTL_MS),
    });

  log.debug(
    { providerId: input.providerId },
    "[FIX:oidc-logout-hint] stored encrypted session logout hint",
  );

  return hintId;
}

export async function consumeOidcLogoutHint(
  input: LogoutHintOwner & { hintId: string },
): Promise<string | null> {
  const [claimed] = await getDb()
    .delete(oidcLogoutHints)
    .where(
      and(
        eq(oidcLogoutHints.id, input.hintId),
        eq(oidcLogoutHints.userId, input.userId),
        eq(oidcLogoutHints.provider, input.providerId),
        eq(oidcLogoutHints.providerAccountId, input.providerAccountId),
        eq(oidcLogoutHints.issuer, input.issuer),
        gt(oidcLogoutHints.expiresAt, new Date()),
      ),
    )
    .returning({ encryptedIdToken: oidcLogoutHints.encryptedIdToken });

  log.debug(
    { providerId: input.providerId, found: Boolean(claimed) },
    "[FIX:oidc-logout-hint] claimed session logout hint",
  );

  return claimed
    ? decryptAccountToken(
        claimed.encryptedIdToken,
        hintCryptoContext(input, input.hintId),
      )
    : null;
}
