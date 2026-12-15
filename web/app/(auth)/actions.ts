"use server";

import pino from "pino";
import { z } from "zod";

import { signIn } from "@/auth";
import {
  getConfiguredProvider,
  isLocalLoginEnabled,
  isLocalRegistrationEnabled,
} from "@/lib/auth/config";
import {
  POST_LOGIN_PATH,
  parseConnectComputerReturnPath,
  sanitizeRelativeRedirect,
} from "@/lib/auth/safe-redirect";
import { isMaisterError } from "@/lib/errors";
import { resolveLandingRoute } from "@/lib/navigation/landing";
import { registerPendingUser, verifyCredentialAccount } from "@/lib/users";

const log = pino({
  name: "action-auth",
  level: process.env.LOG_LEVEL ?? "info",
});

const registerSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(12),
});

export type RegisterError =
  "duplicate" | "weak" | "invalid" | "registration_disabled" | "generic";
export type RegisterResult =
  { ok: true; status: "pending" } | { ok: false; error: RegisterError };

export async function register(input: {
  name: string;
  email: string;
  password: string;
}): Promise<RegisterResult> {
  if (!isLocalLoginEnabled() || !isLocalRegistrationEnabled()) {
    log.warn("register rejected: local registration disabled");

    return { ok: false, error: "registration_disabled" };
  }

  const parsed = registerSchema.safeParse(input);

  if (!parsed.success) {
    const weak = parsed.error.issues.some((i) => i.path[0] === "password");

    log.warn({ weak }, "register validation failed");

    return { ok: false, error: weak ? "weak" : "invalid" };
  }

  const email = parsed.data.email.toLowerCase();

  try {
    await registerPendingUser({
      name: parsed.data.name,
      email,
      password: parsed.data.password,
    });

    return { ok: true, status: "pending" };
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFLICT") {
      log.warn({ email }, "register rejected: duplicate email");

      return { ok: false, error: "duplicate" };
    }

    log.error(
      { email, err: error instanceof Error ? error.message : String(error) },
      "register failed",
    );

    return { ok: false, error: "generic" };
  }
}

export type AuthState =
  { error: RegisterError | "pending" | "disabled" } | undefined;

function authErrorType(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;

  const candidate = error as Error & { type?: unknown };

  return typeof candidate.type === "string" ? candidate.type : undefined;
}

export async function authenticate(
  _prev: AuthState,
  formData: FormData,
): Promise<AuthState> {
  const requestedRedirect = sanitizeRelativeRedirect(
    formData.get("redirectTo"),
  );
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");

  try {
    const credentialResult = await verifyCredentialAccount({ email, password });

    if (!credentialResult.ok) {
      return { error: credentialResult.reason };
    }

    // `NAV-02` (ADR-172 D5): a non-admin lands on `/work`, an admin on the Desk.
    // Resolved HERE, from the verified row, because this is the one moment the
    // role is known and no destination has been chosen yet.
    const connect = parseConnectComputerReturnPath(requestedRedirect);
    const redirectTo = connect
      ? `${POST_LOGIN_PATH}?next=${encodeURIComponent(connect)}`
      : resolveLandingRoute(requestedRedirect, credentialResult.user.role);

    await signIn("credentials", {
      email,
      password,
      redirectTo,
    });

    return undefined;
  } catch (error) {
    const type = authErrorType(error);

    if (type) {
      log.warn({ type }, "authenticate failed");

      return {
        error: type === "CredentialsSignin" ? "invalid" : "generic",
      };
    }

    throw error;
  }
}

export async function authenticateWithProvider(
  providerId: string,
  redirectTo = "/",
): Promise<void> {
  const provider = getConfiguredProvider(providerId);

  if (!provider) {
    log.warn(
      { providerId },
      "[action-auth.authenticateWithProvider] unknown provider requested",
    );

    return;
  }

  const safeNext = sanitizeRelativeRedirect(redirectTo);

  log.info(
    { providerId: provider.id, hasDeepLink: safeNext !== "/" },
    "[action-auth.authenticateWithProvider] starting external provider sign-in",
  );

  await signIn(provider.id, {
    redirectTo: `${POST_LOGIN_PATH}?next=${encodeURIComponent(safeNext)}`,
  });
}
