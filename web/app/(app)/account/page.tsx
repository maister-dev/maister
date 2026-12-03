import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";

import { NotificationsPanel } from "@/components/account/notifications-panel";
import { PersonalTokensPanel } from "@/components/account/personal-tokens-panel";
import { ProfileForm } from "@/components/account/profile-form";
import { countPushEndpoints } from "@/lib/notifications/subscriptions";
import { publicVapidKey } from "@/lib/notifications/vapid";
import { PageHeader } from "@/components/ui/page-header";
import { buttonRecipe } from "@/components/ui/primitives";
import { StatusChip } from "@/components/ui/status-chip";
import { canChangeLocalPassword, requireActiveSession } from "@/lib/authz";
import { listOwnerTokens } from "@/lib/tokens/list";
import { getUserAuthSummary } from "@/lib/users";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account");

  return { title: t("title") };
}

export default async function AccountPage(): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [locale, t, tNotifications, tokens, registeredEndpoints, authSummary] =
    await Promise.all([
      getLocale(),
      getTranslations("account"),
      getTranslations("notifications"),
      listOwnerTokens(user.id),
      countPushEndpoints(user.id),
      getUserAuthSummary(user.id),
    ]);
  const syncDateFormatter = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const canChangePassword = canChangeLocalPassword(user);
  const personalTokens = tokens.map((token) => ({
    id: token.id,
    name: token.name,
    kind: "user" as const,
    ownerUserId: token.ownerUserId ?? user.id,
    scopes: token.scopes,
    humanHitl: token.scopes.includes("hitl:respond:human"),
    prefix: token.prefix,
    createdAt: token.createdAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    expiresAt: token.expiresAt?.toISOString() ?? null,
    revokedAt: token.revokedAt?.toISOString() ?? null,
  }));

  return (
    <div className="flex w-full flex-col gap-6">
      <PageHeader
        actions={
          canChangePassword ? (
            <Link
              className={buttonRecipe({ size: "md", variant: "secondary" })}
              href="/account/password"
            >
              {t("passwordLink")}
            </Link>
          ) : undefined
        }
        eyebrow={t("eyebrow")}
        subtitle={t("sub")}
        title={t("title")}
      />

      <NotificationsPanel
        labels={{
          title: tNotifications("title"),
          sub: tNotifications("sub"),
          unavailable: tNotifications("unavailable"),
          unsupported: tNotifications("unsupported"),
          denied: tNotifications("denied"),
          enable: tNotifications("enable"),
          enabling: tNotifications("enabling"),
          disable: tNotifications("disable"),
          enabled: tNotifications("enabled"),
          disabled: tNotifications("disabled"),
          failed: tNotifications("failed"),
          triggersTitle: tNotifications("triggersTitle"),
          triggerDecisions: tNotifications("triggerDecisions"),
          triggerDigest: tNotifications("triggerDigest"),
          triggersNote: tNotifications("triggersNote"),
          otherBrowsers: tNotifications("otherBrowsers"),
        }}
        // The PUBLIC key only. `publicVapidKey` is the only export that returns
        // VAPID material, and it never returns the private half.
        publicKey={publicVapidKey()}
        registeredEndpoints={registeredEndpoints}
      />

      <section className="rounded-[14px] border border-line bg-paper p-6 shadow-[var(--shadow-sm)]">
        <div className="mb-5 flex items-center justify-between gap-4">
          <div>
            <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
              {t("profileTitle")}
            </h2>
            <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
              {t("profileSub")}
            </p>
          </div>
          <span className="rounded-full border border-amber-line bg-amber-soft px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-amber">
            {t(`role.${user.role}`)}
          </span>
        </div>
        <ProfileForm
          email={user.email ?? ""}
          name={user.name ?? user.email ?? ""}
        />
      </section>

      {authSummary.linkedProviders.length > 0 ? (
        <section
          className="rounded-[14px] border border-line bg-paper p-6 shadow-[var(--shadow-sm)]"
          data-testid="connected-identity-providers"
        >
          <div className="mb-4 flex items-center justify-between gap-4">
            <div>
              <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
                {t("connectedProvidersTitle")}
              </h2>
              <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
                {t("connectedProvidersSub")}
              </p>
            </div>
            {authSummary.isRoleIdpManaged &&
            authSummary.roleManagedByProvider ? (
              <StatusChip tone="info">
                {t("roleManagedByProvider", {
                  provider:
                    authSummary.roleManagedByProviderName ??
                    authSummary.roleManagedByProvider,
                })}
              </StatusChip>
            ) : null}
          </div>
          <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
            {authSummary.linkedProviders.map((linked) => (
              <li
                key={linked.providerId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-ivory/40 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold text-ink">
                    {linked.providerName}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-mute">
                    {linked.providerEmail ??
                      linked.providerUsername ??
                      linked.providerId}
                  </div>
                </div>
                {linked.lastSyncedAt ? (
                  <time
                    className="font-mono text-[10.5px] text-mute"
                    dateTime={linked.lastSyncedAt.toISOString()}
                  >
                    {t("lastSyncedAt", {
                      date: syncDateFormatter.format(linked.lastSyncedAt),
                    })}
                  </time>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <PersonalTokensPanel tokens={personalTokens} />
    </div>
  );
}
