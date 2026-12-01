import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { AccountPasswordForm } from "@/components/account/password-form";
import { PageHeader } from "@/components/ui/page-header";
import { buttonRecipe } from "@/components/ui/primitives";
import { isLocalLoginEnabled } from "@/lib/auth/config";
import { requireActiveSession } from "@/lib/authz";
import { getUserAuthSummary } from "@/lib/users";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account");

  return { title: t("passwordTitle") };
}

export default async function AccountPasswordPage(): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [t, authSummary] = await Promise.all([
    getTranslations("account"),
    getUserAuthSummary(user.id),
  ]);
  const canChangePassword =
    authSummary.hasLocalPassword && isLocalLoginEnabled();

  return (
    <div className="mx-auto flex w-full max-w-[560px] flex-col gap-6">
      <Link
        className={buttonRecipe({
          className: "w-max",
          size: "sm",
          variant: "ghost",
        })}
        href="/account"
      >
        {t("backToAccount")}
      </Link>
      <PageHeader
        eyebrow={t("securityEyebrow")}
        subtitle={t("passwordSub")}
        title={t("passwordTitle")}
      />

      <section className="rounded-[14px] border border-line bg-paper p-6 shadow-[var(--shadow-sm)]">
        {canChangePassword ? (
          <AccountPasswordForm />
        ) : (
          <p
            className="m-0 text-[13px] leading-[1.6] text-mute"
            data-testid="password-provider-managed-notice"
          >
            {t("passwordProviderManaged")}
          </p>
        )}
      </section>
    </div>
  );
}
