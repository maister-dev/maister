import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { AcpRunnersPanel } from "@/components/settings/acp-runners-panel";
import { AdapterSupportPanel } from "@/components/settings/adapter-support-panel";
import { BrainSettingsPanel } from "@/components/settings/brain-settings-panel";
import { LibrarianSettingsCard } from "@/components/settings/librarian-settings-card";
import { WorkspaceIntegritySettingsCard } from "@/components/settings/workspace-integrity-settings-card";
import { integritySettingsPageView } from "@/lib/workspace-integrity/settings";
import { PlatformIsolationSettings } from "@/components/settings/execution-isolation-settings";
import { isolationState } from "@/lib/execution-isolation/settings";
import { PlatformCompletionSettings } from "@/components/settings/platform-completion-settings";
import { WebhooksPanel } from "@/components/settings/webhooks-panel";
import { WorkspaceIntegritySettingsCard } from "@/components/settings/workspace-integrity-settings-card";
import { PageHeader } from "@/components/ui/page-header";
import { parseConfiguredAuthOrigin } from "@/lib/auth/safe-redirect";
import { getSessionUser, hasActiveGlobalRole } from "@/lib/authz";
import { getFreshPlatformDiagnostics } from "@/lib/execution-host/platform-status";
import {
  hostToolStatus,
  reposRoot,
  worktreesRoot,
} from "@/lib/instance-config";
import {
  loadPlatformRuntimeSettingsView,
  loadSettingsPersonalHostContext,
} from "@/lib/queries/platform-settings";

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
  const origin = parseConfiguredAuthOrigin();
  const { personalHosts, canSelfRegister } =
    await loadSettingsPersonalHostContext(user, origin);
  const requestedHost = (await searchParams)?.host;
  const initialHostId =
    typeof requestedHost === "string"
      ? (personalHosts?.hosts.find(({ id }) => id === requestedHost)?.id ??
        null)
      : null;
  const requestedHostMissing =
    requestedHost !== undefined && initialHostId === null;

  const [tools, diagnostics] = isAdmin
    ? await Promise.all([hostToolStatus(), getFreshPlatformDiagnostics()])
    : [[], null];
  const runtime = isAdmin
    ? await loadPlatformRuntimeSettingsView(diagnostics)
    : null;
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
          canSelfRegister={canSelfRegister}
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
              <PlatformIsolationSettings initial={runtime.isolation} />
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
      db
        .select({
          id: platformAcpRunners.id,
          adapter: platformAcpRunners.adapter,
          capabilityAgent: platformAcpRunners.capabilityAgent,
          model: platformAcpRunners.model,
          env: platformAcpRunners.env,
          provider: platformAcpRunners.provider,
          permissionPolicy: platformAcpRunners.permissionPolicy,
          readinessStatus: platformAcpRunners.readinessStatus,
          readinessReasons: platformAcpRunners.readinessReasons,
          enabled: platformAcpRunners.enabled,
          isolationRevision: platformAcpRunners.isolationRevision,
          isolationPolicy: platformAcpRunners.isolationPolicy,
        })
        .from(platformAcpRunners),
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
    runners: (
      runners as Pick<
        typeof platformAcpRunners.$inferSelect,
        | "id"
        | "adapter"
        | "capabilityAgent"
        | "model"
        | "env"
        | "provider"
        | "permissionPolicy"
        | "readinessStatus"
        | "readinessReasons"
        | "enabled"
        | "isolationRevision"
        | "isolationPolicy"
      >[]
    ).map(({ isolationRevision, isolationPolicy, ...runner }) => ({
      ...runner,
      isolation: isolationState({ isolationRevision, isolationPolicy }),
    })),
    isolation: isolationState(
      settingsRow ?? { isolationRevision: 0n, isolationPolicy: null },
    ),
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
