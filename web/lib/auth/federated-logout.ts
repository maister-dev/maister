import "server-only";

import type { AuthConfig, OidcProviderConfig } from "@/lib/auth/config";
import type { OidcDiscoveryMetadata } from "@/lib/auth/oidc-discovery";

import pino from "pino";

import {
  findProviderById,
  isAllowedProviderUrl,
  loadAuthConfig,
} from "@/lib/auth/config";
import { getOidcDiscoveryMetadata } from "@/lib/auth/oidc-discovery";
import { getDecryptedIdTokenForLogout } from "@/lib/auth/oidc-sync";

const log = pino({
  name: "auth-federated-logout",
  level: process.env.LOG_LEVEL ?? "info",
});

export interface ResolveFederatedLogoutInput {
  userId: string;
  authProvider: string | null | undefined;
  oidcSub?: string | null;
  origin?: string | null;
}

export interface ResolveFederatedLogoutDeps {
  config?: AuthConfig;
  getMetadata?: (
    provider: OidcProviderConfig,
  ) => Promise<OidcDiscoveryMetadata>;
  getIdToken?: (
    userId: string,
    providerId: string,
    providerAccountId?: string | null,
  ) => Promise<string | null>;
}

function normalizeOrigin(origin: string | null | undefined): string | null {
  const raw = origin?.trim() || process.env.AUTH_URL?.trim() || "";

  if (!raw) return null;

  try {
    const parsed = new URL(raw);

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }

    return parsed.origin;
  } catch {
    return null;
  }
}

export async function resolveFederatedLogoutUrl(
  input: ResolveFederatedLogoutInput,
  deps: ResolveFederatedLogoutDeps = {},
): Promise<string | null> {
  const { userId, authProvider, oidcSub } = input;

  if (!authProvider || authProvider === "credentials") {
    return null;
  }

  const config = deps.config ?? loadAuthConfig();
  const provider = findProviderById(config, authProvider);

  if (!provider || provider.kind !== "oidc" || !provider.federatedLogout) {
    return null;
  }

  const getMetadata = deps.getMetadata ?? getOidcDiscoveryMetadata;
  const getIdToken = deps.getIdToken ?? getDecryptedIdTokenForLogout;

  let endSessionEndpoint: string | undefined = provider.endSessionUrl;

  if (!endSessionEndpoint) {
    try {
      const metadata = await getMetadata(provider);

      endSessionEndpoint = metadata.endSessionEndpoint;
    } catch (err) {
      log.warn(
        {
          userId,
          authProvider,
          reason: err instanceof Error ? err.message : "discovery_failed",
        },
        "[auth-federated-logout.resolve] discovery failed — falling back to local sign-out",
      );

      return null;
    }
  }

  if (
    !endSessionEndpoint ||
    !isAllowedProviderUrl(endSessionEndpoint, provider.allowInsecureHttp)
  ) {
    log.debug(
      {
        userId,
        authProvider,
        hasEndSessionEndpoint: false,
        hasIdTokenHint: false,
      },
      "[auth-federated-logout.resolve] no valid end_session_endpoint",
    );

    return null;
  }

  let idTokenHint: string | null = null;

  try {
    idTokenHint = await getIdToken(userId, provider.id, oidcSub);
  } catch (err) {
    log.warn(
      {
        userId,
        authProvider,
        reason: err instanceof Error ? err.message : "token_decrypt_failed",
      },
      "[auth-federated-logout.resolve] id_token decrypt failed — falling back to local sign-out",
    );

    return null;
  }

  const logoutUrl = new URL(endSessionEndpoint);

  logoutUrl.searchParams.set("client_id", provider.clientId);

  if (idTokenHint) {
    logoutUrl.searchParams.set("id_token_hint", idTokenHint);
  }

  const canonicalOrigin = normalizeOrigin(input.origin);

  if (canonicalOrigin) {
    logoutUrl.searchParams.set(
      "post_logout_redirect_uri",
      `${canonicalOrigin}/login`,
    );
  }

  log.debug(
    {
      userId,
      authProvider,
      hasEndSessionEndpoint: true,
      hasIdTokenHint: Boolean(idTokenHint),
    },
    "[auth-federated-logout.resolve] resolved RP-Initiated Logout URL",
  );

  return logoutUrl.toString();
}
