import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { redirect } from "next/navigation";

import { signOutUser } from "@/app/(app)/account/actions";
import { ConnectComputerForm } from "@/components/settings/connect-computer-form";
import {
  CONNECT_COMPUTER_PATH,
  POST_LOGIN_PATH,
  parseConfiguredAuthOrigin,
  parseConnectComputerReturnPath,
} from "@/lib/auth/safe-redirect";
import { getSessionUser, isPasswordChangeEnforced } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  hostReviewSessionTag,
  requireHostReviewActor,
} from "@/lib/execution-host/enrollment/browser-review";
import { readPersonalRegistrationPolicy } from "@/lib/execution-host/enrollment/personal-registration-policy";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("connectComputer");

  return { title: t("title") };
}

export default async function ConnectComputerPage({
  searchParams,
}: {
  searchParams: Promise<{ flow?: string | string[] }>;
}): Promise<ReactElement> {
  const [{ flow }, viewer, t] = await Promise.all([
    searchParams,
    getSessionUser(),
    getTranslations("connectComputer"),
  ]);
  const continuation =
    typeof flow === "string"
      ? parseConnectComputerReturnPath(`${CONNECT_COMPUTER_PATH}?flow=${flow}`)
      : null;

  if (
    !viewer ||
    viewer.accountStatus !== "active" ||
    isPasswordChangeEnforced(viewer)
  ) {
    redirect(
      `${POST_LOGIN_PATH}?next=${encodeURIComponent(continuation ?? CONNECT_COMPUTER_PATH)}`,
    );
  }
  const token = continuation && typeof flow === "string" ? flow : null;
  const origin = parseConfiguredAuthOrigin();
  const policy = await readPersonalRegistrationPolicy(getDb());
  const eligible = viewer.role === "member" || viewer.role === "admin";

  const sessionTag =
    policy.enabled && eligible && origin === policy.instanceOrigin
      ? hostReviewSessionTag(await requireHostReviewActor())
      : null;

  return (
    <section className="mx-auto w-full max-w-lg px-5 py-8">
      <h1 className="mb-3 text-xl font-semibold">{t("title")}</h1>
      <p className="text-sm text-mute">
        {t("account", { email: viewer.email ?? viewer.name ?? viewer.id })}
      </p>
      {origin && <p className="mb-3 break-all text-sm text-mute">{origin}</p>}
      {sessionTag ? (
        <ConnectComputerForm
          key={sessionTag + (token ?? "manual")}
          flow={token}
          sessionTag={sessionTag}
          signOutAction={signOutUser}
        />
      ) : (
        <p className="mt-4 text-sm" role="status">
          {t(eligible ? "policyUnavailable" : "ineligible")}
        </p>
      )}
    </section>
  );
}
