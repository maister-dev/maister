"use server";

import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import pino from "pino";
import { z } from "zod";

import { getSessionUser, isPasswordChangeEnforced } from "@/lib/authz";
import {
  HOST_AUTH_CONTINUATION_COOKIE,
  HOST_AUTH_CONTINUATION_OPTIONS,
  parseConnectComputerReturnPath,
} from "@/lib/auth/safe-redirect";
import { isMaisterError } from "@/lib/errors";
import { changeOwnLocalPassword } from "@/lib/users";

const log = pino({
  name: "action-change-password",
  level: process.env.LOG_LEVEL ?? "info",
});

const passwordSchema = z.string().min(12);

export type ChangePasswordState =
  { error: "weak" | "mismatch" | "unauthenticated" | "generic" } | undefined;

export async function changePassword(
  _prev: ChangePasswordState,
  formData: FormData,
): Promise<ChangePasswordState> {
  const user = await getSessionUser();

  if (!user || user.accountStatus !== "active") {
    return { error: "unauthenticated" };
  }

  if (!isPasswordChangeEnforced(user)) {
    log.warn(
      { userId: user.id },
      "[FIX:change-password-guard] no local password rotation is currently required",
    );

    return { error: "unauthenticated" };
  }

  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");

  if (password !== confirm) {
    return { error: "mismatch" };
  }

  if (!passwordSchema.safeParse(password).success) {
    return { error: "weak" };
  }

  try {
    await changeOwnLocalPassword(user.id, password);
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      log.warn(
        { userId: user.id, reason: err.details?.reason },
        "[FIX:change-password-guard] refused forced password change for OIDC-only or local-auth-disabled account",
      );

      return { error: "unauthenticated" };
    }
    throw err;
  }

  log.info({ userId: user.id }, "password changed; must_change cleared");

  // (app) layout re-reads must_change_password from the DB (authoritative),
  // so the redirect lands the user in the app without waiting for JWT refresh.
  const store = await cookies();
  const destination = parseConnectComputerReturnPath(
    formData.get("next") ?? store.get(HOST_AUTH_CONTINUATION_COOKIE)?.value,
  );

  if (destination)
    store.set(HOST_AUTH_CONTINUATION_COOKIE, "", {
      ...HOST_AUTH_CONTINUATION_OPTIONS,
      maxAge: 0,
    });
  redirect(destination ?? "/");
}
