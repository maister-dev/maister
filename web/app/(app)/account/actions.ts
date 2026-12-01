"use server";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import pino from "pino";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { auth, signOut } from "@/auth";
import { resolveFederatedLogoutUrl } from "@/lib/auth/federated-logout";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { changeOwnLocalPassword } from "@/lib/users";

const log = pino({
  name: "action-account",
  level: process.env.LOG_LEVEL ?? "info",
});

const { users } = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

const profileSchema = z.object({
  name: z.string().trim().min(1).max(120),
});

const passwordSchema = z.object({
  password: z.string().min(12),
  confirm: z.string().min(12),
});

export type AccountProfileState =
  | { status: "saved" }
  | { status: "error"; error: "invalid" | "generic" }
  | undefined;

export type AccountPasswordState =
  | { status: "saved" }
  | {
      status: "error";
      error: "weak" | "mismatch" | "provider_managed" | "generic";
    }
  | undefined;

export async function updateProfile(
  _prev: AccountProfileState,
  formData: FormData,
): Promise<AccountProfileState> {
  const user = await requireActiveSession();
  const parsed = profileSchema.safeParse({
    name: formData.get("name"),
  });

  if (!parsed.success) {
    return { status: "error", error: "invalid" };
  }

  await db()
    .update(users)
    .set({ name: parsed.data.name })
    .where(eq(users.id, user.id));

  log.info({ userId: user.id }, "profile updated");
  revalidatePath("/account");
  revalidatePath("/");

  return { status: "saved" };
}

export async function updateAccountPassword(
  _prev: AccountPasswordState,
  formData: FormData,
): Promise<AccountPasswordState> {
  const user = await requireActiveSession();
  const parsed = passwordSchema.safeParse({
    password: formData.get("password"),
    confirm: formData.get("confirm"),
  });

  if (!parsed.success) {
    return { status: "error", error: "weak" };
  }

  if (parsed.data.password !== parsed.data.confirm) {
    return { status: "error", error: "mismatch" };
  }

  try {
    await changeOwnLocalPassword(user.id, parsed.data.password);
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      log.warn(
        { userId: user.id, reason: err.details?.reason },
        "[action-account.updateAccountPassword] refused password change",
      );

      return { status: "error", error: "provider_managed" };
    }
    throw err;
  }

  log.info({ userId: user.id }, "account password updated");

  return { status: "saved" };
}

async function resolveRequestOrigin(): Promise<string | null> {
  if (process.env.AUTH_URL?.trim()) {
    return process.env.AUTH_URL.trim();
  }

  try {
    const hdrs = await headers();
    const host = hdrs.get("x-forwarded-host") ?? hdrs.get("host");
    const proto = hdrs.get("x-forwarded-proto") ?? "http";

    if (host) {
      return `${proto}://${host}`;
    }
  } catch {
    // Non-request context fallback
  }

  return null;
}

export async function signOutUser(): Promise<void> {
  const session = await auth();
  const userId = session?.user?.id;
  const authProvider = session?.user?.authProvider;
  const oidcSub = session?.user?.oidcSub;

  // Fail-closed: always terminate the local Auth.js session BEFORE redirecting
  // to an external IdP end_session_endpoint (ADR-231 / OIDC-T06).
  await signOut({ redirect: false });

  let destination = "/login";

  if (userId && authProvider && authProvider !== "credentials") {
    const origin = await resolveRequestOrigin();
    const federatedUrl = await resolveFederatedLogoutUrl({
      userId,
      authProvider,
      oidcSub,
      origin,
    });

    if (federatedUrl) {
      destination = federatedUrl;
    }
  }

  redirect(destination);
}
