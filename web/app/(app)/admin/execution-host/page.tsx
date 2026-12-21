import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { forbidden } from "next/navigation";

import { ExecutionHostStatus } from "@/components/admin/execution-host-status";
import { ExecutionHostCompanyGrants } from "@/components/admin/execution-host-company-grants";
import { PersonalRegistrationPolicy } from "@/components/admin/personal-registration-policy";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { listAdminCompanyHostGrants } from "@/lib/execution-host/admin-company-grants";
import { readPersonalRegistrationPolicy } from "@/lib/execution-host/enrollment/personal-registration-policy";
import { listExecutionHostOwnerOptions } from "@/lib/users";
import { ExecutionHostInvitation } from "@/components/admin/execution-host-invitation";
import { ExecutionHostInventoryLive } from "@/components/admin/execution-host-inventory-live";
import { isMaisterError } from "@/lib/errors";
import { requireAdminExecutionHostStatus } from "@/lib/execution-host/admin-status";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("adminExecutionHost");

  return { title: t("title") };
}

export default async function AdminExecutionHostPage({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<ReactElement> {
  const t = await getTranslations("adminExecutionHost");
  let status;

  const resolvedSearchParams = await searchParams;
  const requestedCompanyId =
    typeof resolvedSearchParams.company === "string"
      ? resolvedSearchParams.company
      : null;

  try {
    status = await requireAdminExecutionHostStatus({
      searchParams: resolvedSearchParams,
    });
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") forbidden();
    throw error;
  }
  const activeUser = await requireActiveSession();
  const companyGrantsSnapshot = await listAdminCompanyHostGrants(
    getDb(),
    activeUser.id,
  );

  return (
    <div className="flex w-full flex-col gap-6">
      <header className="flex flex-col gap-2">
        <div className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-mute">
          {t("eyebrow")}
        </div>
        <div>
          <h1 className="m-0 text-[30px] font-semibold tracking-[-0.03em] text-ink">
            {t("title")}
          </h1>
          <p className="mt-2 max-w-[760px] text-[13.5px] leading-[1.55] text-mute">
            {t("subtitle")}
          </p>
        </div>
      </header>

      <ExecutionHostInventoryLive
        initialRevision={status.hostInventoryRevision}
      >
        <PersonalRegistrationPolicy
          initial={await readPersonalRegistrationPolicy(getDb())}
        />
        <ExecutionHostInvitation
          copy={{
            title: t("invitation.title"),
            hostLabel: t("invitation.hostLabel"),
            ownerId: t("invitation.ownerId"),
            instanceOwner: t("invitation.instanceOwner"),
            generate: t("invitation.generate"),
            cancel: t("invitation.cancel"),
            expiresAt: t("invitation.expiresAt"),
            token: t("invitation.token"),
            command: t("invitation.command"),
            instructions: t("invitation.instructions"),
            installation: t("invitation.installation"),
            macos: t("invitation.macos"),
            linux: t("invitation.linux"),
            windows: t("invitation.windows"),
            copy: t("invitation.copy"),
            copied: t("invitation.copied"),
            releaseInstructions: t("invitation.releaseInstructions"),
            refused: t("invitation.refused"),
            conflict: t("invitation.conflict"),
            failed: t("invitation.failed"),
            expired: t("invitation.expired"),
            cancelled: t("invitation.cancelled"),
          }}
          owners={await listExecutionHostOwnerOptions()}
        />
        <ExecutionHostStatus
          poisonCursor={status.poisonCursor ?? undefined}
          status={status}
        />
        {companyGrantsSnapshot ? (
          <ExecutionHostCompanyGrants
            initialCompanyId={requestedCompanyId}
            snapshot={companyGrantsSnapshot}
          />
        ) : null}
      </ExecutionHostInventoryLive>
    </div>
  );
}
