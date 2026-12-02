import "server-only";

import type { AuthConfig, ExternalProviderConfig } from "@/lib/auth/config";
import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { and, eq, exists, isNotNull, ne, notExists, or, sql } from "drizzle-orm";

import * as schema from "@/lib/db/schema";

const { accounts, users } = schema;

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

interface ProviderAccountBinding {
  type: "oauth" | "oidc";
  issuer: string | null;
}

export function providerAccountBinding(
  provider: ExternalProviderConfig,
): ProviderAccountBinding {
  return provider.kind === "oidc"
    ? { type: "oidc", issuer: provider.issuer }
    : { type: "oauth", issuer: null };
}

export function conflictingProviderBinding(
  provider: ExternalProviderConfig,
): SQL {
  const binding = providerAccountBinding(provider);

  return sql`${accounts.provider} = ${provider.id}
    AND (${accounts.issuer} IS DISTINCT FROM ${binding.issuer} OR ${accounts.type} <> ${binding.type})`;
}

export async function hasOtherUsableAdmin(
  tx: Tx,
  targetUserId: string,
  config: AuthConfig,
): Promise<boolean> {
  const providerFilters = config.providers.map((provider) =>
    and(
      eq(accounts.provider, provider.id),
      notExists(
        tx
          .select({ provider: accounts.provider })
          .from(accounts)
          .where(conflictingProviderBinding(provider)),
      ),
    ),
  );
  const localSignIn = config.localLoginEnabled
    ? and(isNotNull(users.passwordHash), ne(users.passwordHash, ""))
    : undefined;
  const externalSignIn =
    providerFilters.length > 0
      ? exists(
          tx
            .select({ userId: accounts.userId })
            .from(accounts)
            .where(and(eq(accounts.userId, users.id), or(...providerFilters))),
        )
      : undefined;

  if (!localSignIn && !externalSignIn) return false;

  const alternatives = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        ne(users.id, targetUserId),
        eq(users.role, "admin"),
        eq(users.accountStatus, "active"),
        or(localSignIn, externalSignIn),
      ),
    )
    .limit(1);

  return alternatives.length > 0;
}
