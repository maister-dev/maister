import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { PageHeader } from "@/components/ui/page-header";
import { PersonalExecutionHosts } from "@/components/settings/personal-execution-hosts";
import { readPersonalRegistrationPolicy } from "@/lib/execution-host/enrollment/personal-registration-policy";
import { readPersonalHostInventory } from "@/lib/execution-host/personal-inventory";
import { parseConfiguredAuthOrigin } from "@/lib/auth/safe-redirect";
import { getSessionUser, hasActiveGlobalRole } from "@/lib/authz";
import { AcpRunnersPanel } from "@/components/settings/acp-runners-panel";
import { AdapterSupportPanel } from "@/components/settings/adapter-support-panel";
import { readMemoryAuthoringSettings } from "@/lib/memory-authoring/settings";
import { BrainSettingsPanel } from "@/components/settings/brain-settings-panel";
import { LibrarianSettingsCard } from "@/components/settings/librarian-settings-card";
import { WorkspaceIntegritySettingsCard } from "@/components/settings/workspace-integrity-settings-card";
import { integritySettingsPageView } from "@/lib/workspace-integrity/settings";
import { PlatformCompletionSettings } from "@/components/settings/platform-completion-settings";
import { WebhooksPanel } from "@/components/settings/webhooks-panel";
import { getBrainSettings } from "@/lib/brain/settings";
import { reconcilePlatformRunners } from "@/lib/acp-runners/native-defaults";
import { platformRunnerPresetRows } from "@/lib/acp-runners/presets";
import { getAdapterSupport } from "@/lib/acp-runners/schema";
import { librarianSettingsView } from "@/lib/librarian/settings-view";
import { getDb } from "@/lib/db/client";
import { platformAcpRunners, platformRuntimeSettings } from "@/lib/db/schema";
import {
  hostToolStatus,
  reposRoot,
  worktreesRoot,
} from "@/lib/instance-config";
import {
  getFreshPlatformDiagnostics,
  type SupervisorDiagnosticsStatus,
} from "@/lib/execution-host";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("settings");

  return { title: t("title") };
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams?: Promise<{ host?: string | string[] }>;
} = {}): Promise<ReactElement> {
  const t = await getTranslations("settings");
  const user = await getSessionUser();
  const isAdmin = user !== null && hasActiveGlobalRole(user, "admin");
  const personalHosts =
    user?.accountStatus === "active"
      ? await readPersonalHostInventory(getDb(), user)
      : null;
  const origin = parseConfiguredAuthOrigin();
  const policy =
    user &&
    hasActiveGlobalRole(user, "member") &&
    personalHosts?.hosts.length === 0 &&
    origin?.startsWith("https://") &&
    !new URL(origin).port
      ? await readPersonalRegistrationPolicy(getDb())
      : null;
  const requestedHost = (await searchParams)?.host;
  const initialHostId =
    typeof requestedHost === "string"
      ? (personalHosts?.hosts.find(({ id }) => id === requestedHost)?.id ??
        null)
      : null;
  const requestedHostMissing =
    requestedHost !== undefined && initialHostId === null;

  const tools = isAdmin ? await hostToolStatus() : [];
  const diagnostics = isAdmin ? await getFreshPlatformDiagnostics() : null;
  const runtime = isAdmin ? await loadPlatformRuntimeView(diagnostics) : null;
  const unavailableAdapters =
    diagnostics?.kind === "ready"
      ? diagnostics.diagnostics.adapters
          .filter((adapter) => !adapter.available)
          .map((adapter) => adapter.id)
      : [];

  return (
    <div className="w-full">
      <PageHeader
        className="mb-7"
        subtitle={isAdmin ? t("sub") : undefined}
        title={t("title")}
      />
      {personalHosts ? (
        <PersonalExecutionHosts
          key={
            initialHostId ?? (requestedHostMissing ? "missing" : "inventory")
          }
          canSelfRegister={
            policy?.enabled === true && policy.instanceOrigin === origin
          }
          initialHostId={initialHostId}
          inventory={personalHosts}
          origin={origin}
          requestedHostMissing={requestedHostMissing}
        />
      ) : null}

      {isAdmin ? (
        <>
          <a
            className="mb-5 block rounded-[16px] border border-line bg-paper px-7 py-5 hover:border-mute"
            href="/admin/execution-host"
          >
            <span className="block text-[14px] font-semibold text-ink">
              {t("executionHostsTitle")}
            </span>
            <span className="mt-1 block text-[12.5px] text-mute">
              {t("executionHostsSub")}
            </span>
          </a>
          <a
            className="mb-5 block rounded-[16px] border border-line bg-paper px-7 py-5 hover:border-mute"
            href="/settings/company-grants"
          >
            <span className="block text-[14px] font-semibold text-ink">
              {t("companyAccessTitle")}
            </span>
            <span className="mt-1 block text-[12.5px] text-mute">
              {t("companyAccessSub")}
            </span>
          </a>
          <a
            className="mb-5 block rounded-[16px] border border-line bg-paper px-7 py-5 text-sm font-semibold hover:border-mute"
            href="/settings/specialists"
          >
            {(await getTranslations("specialistAssignments"))("settingsTitle")}
          </a>
          <a
            className="mb-5 flex items-center justify-between gap-3 rounded-[16px] border border-line bg-paper px-7 py-5 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_12px_32px_-16px_rgba(0,0,0,0.12)] hover:border-mute"
            href="/settings/evaluations"
          >
            <span className="flex flex-col gap-0.5">
              <span className="text-[14px] font-semibold text-ink">
                {t("evaluationLabTitle")}
              </span>
              <span className="text-[12.5px] leading-[1.5] text-mute">
                {t("evaluationLabSub")}
              </span>
            </span>
            <span aria-hidden="true" className="text-[18px] text-mute">
              →
            </span>
          </a>

          <div className="grid gap-5 md:grid-cols-2">
            <div className="rounded-[16px] border border-line bg-paper p-7 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_12px_32px_-16px_rgba(0,0,0,0.12)]">
              <dl className="flex flex-col gap-5">
                <div className="flex flex-col gap-1.5">
                  <dt className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("repoHome")}
                  </dt>
                  <dd className="m-0 break-all font-mono text-[13px] leading-[1.5] text-ink">
                    {reposRoot()}
                  </dd>
                </div>

                <div className="flex flex-col gap-1.5">
                  <dt className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("worktreesRoot")}
                  </dt>
                  <dd className="m-0 break-all font-mono text-[13px] leading-[1.5] text-ink">
                    {worktreesRoot()}
                  </dd>
                </div>

                <div className="flex flex-col gap-1.5">
                  <dt className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("hostTools")}
                  </dt>
                  <dd className="m-0 flex flex-col gap-1">
                    {tools.map((tool) => (
                      <div
                        key={tool.name}
                        className="flex items-baseline justify-between gap-3 font-mono text-[13px] leading-[1.5]"
                      >
                        <span className="text-ink">{tool.name}</span>
                        <span className="text-mute">
                          {tool.available
                            ? `${tool.version} (${t("available")})`
                            : t("unavailable")}
                        </span>
                      </div>
                    ))}
                  </dd>
                </div>

                <p className="text-[11.5px] leading-[1.5] text-mute">
                  {t("envNote")}
                </p>
              </dl>
            </div>

            <div className="rounded-[16px] border border-line bg-paper p-7 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_12px_32px_-16px_rgba(0,0,0,0.12)]">
              {runtime ? (
                <AdapterSupportPanel
                  adapters={runtime.adapters}
                  diagnostics={diagnostics}
                />
              ) : null}
            </div>
          </div>

          {runtime ? (
            <div className="mt-5 rounded-[16px] border border-line bg-paper p-7 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_12px_32px_-16px_rgba(0,0,0,0.12)]">
              <AcpRunnersPanel
                defaultRunnerId={runtime.defaultRunnerId}
                presets={runtime.presets}
                runners={runtime.runners}
                unavailableAdapters={unavailableAdapters}
              />
              <LibrarianSettingsCard view={runtime.librarian} />
              <WorkspaceIntegritySettingsCard
                initial={runtime.integrity.settings}
                invalidFields={runtime.integrity.invalidFields}
              />
              {runtime.completion ? (
                <PlatformCompletionSettings initial={runtime.completion} />
              ) : null}
              <WebhooksPanel />
              <BrainSettingsPanel
                authoring={runtime.memoryAuthoring}
                settings={runtime.brainSettings}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

async function loadPlatformRuntimeView(
  diagnostics: SupervisorDiagnosticsStatus | null,
) {
  const db = getDb() as any;

  // ADR-094: reconcile materializes native defaults + honest readiness from
  // live supervisor diagnostics before the catalog is read. Single writer of
  // readiness_status; an unavailable/null diagnostics is a no-op.
  await reconcilePlatformRunners({
    db,
    diagnostics: diagnostics?.kind === "ready" ? diagnostics.diagnostics : null,
  });

  const [runners, settingsRows, brainSettings, memoryAuthoring] =
    await Promise.all([
      db.select().from(platformAcpRunners),
      db.select().from(platformRuntimeSettings),
      getBrainSettings(db),
      readMemoryAuthoringSettings(db),
    ]);

  const settingsRow = (
    settingsRows as (typeof platformRuntimeSettings.$inferSelect)[]
  ).find(({ id }) => id === "singleton");
  const integrity = integritySettingsPageView(
    settingsRow && {
      maxSizeMiB: settingsRow.workspaceIntegrityMaxSizeMiB,
      maxDurationSeconds: settingsRow.workspaceIntegrityMaxDurationSeconds,
      maxEntries: settingsRow.workspaceIntegrityMaxEntries,
    },
  );

  return {
    integrity,
    adapters: getAdapterSupport(),
    defaultRunnerId: settingsRows[0]?.defaultRunnerId ?? null,
    presets: platformRunnerPresetRows(),
    runners,
    brainSettings,
    memoryAuthoring,
    librarian: librarianSettingsView(settingsRows[0] ?? null, runners),
    completion: settingsRows[0]
      ? {
          enabled: Boolean(settingsRows[0].autonomousCompletionEnabled),
          revision: Number(settingsRows[0].autonomousCompletionRevision),
        }
      : null,
  };
}
