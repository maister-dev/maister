import type { Metadata } from "next";
import type { ReactElement } from "react";

import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AgentMemoryControl } from "@/components/agents/agent-memory-control";
import { BindingReviewForm } from "@/components/specialist-assignments/binding-review-form";
import {
  DisableStandInspection,
  StandInspectionScheduleForm,
} from "@/components/specialist-assignments/stand-inspection-schedule-form";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { TextField } from "@/components/ui/text-field";
import { requireActiveSession } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { loadCompanySpecialistsSettingsView } from "@/lib/specialist-assignments/settings-view";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("specialistAssignments");

  return { title: t("settingsTitle") };
}

export default async function SpecialistsSettings({
  searchParams,
}: {
  searchParams: Promise<{
    binding?: string;
    revision?: string;
    kind?: string;
    tab?: string;
    edit?: string;
  }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("specialistAssignments");

  const query = await searchParams;
  let settingsView: Awaited<
    ReturnType<typeof loadCompanySpecialistsSettingsView>
  >;

  try {
    settingsView = await loadCompanySpecialistsSettingsView(user.id, query);
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["CONFIG", "UNAUTHORIZED", "PRECONDITION"].includes(error.code)
    ) {
      notFound();
    }
    throw error;
  }

  const {
    page,
    flows,
    snapshot,
    companyId,
    canManage,
    kind,
    selected,
    inspectors,
    schedules,
    components,
  } = settingsView;
  const installation =
    selected?.installationGrant && selected.detachedAt === null
      ? selected
      : null;
  const canGrantInstallation = canManage && user.role === "admin";
  const installationCandidate =
    canGrantInstallation &&
    selected?.detachedAt === null &&
    selected.workspace === "none" &&
    selected.coordinatorFlowRevisionId === null
      ? selected
      : null;

  return (
    <section className="mx-auto w-full max-w-4xl space-y-5">
      <PageHeader title={t("settingsTitle")} />
      <div className="grid gap-3 rounded-xl border border-line bg-paper p-5 text-sm sm:grid-cols-2">
        <ul className="space-y-2">
          {page.items.map((item) => (
            <li key={item.bindingId}>
              <a
                className="underline"
                href={`?binding=${encodeURIComponent(item.bindingId)}`}
              >
                {item.name}
              </a>
              <span className="ml-2 text-mute">
                {t("revision")} {item.configRevision}
              </span>
            </li>
          ))}
        </ul>
        <ul className="space-y-2">
          {flows.map((flow) => (
            <li key={flow.id}>
              <a
                className="underline"
                href={`?kind=coordinator&binding=${encodeURIComponent(flow.id)}`}
              >
                {flow.flow_ref_id}
              </a>
              <span className="ml-2 text-mute">
                {t("revision")} {flow.revision}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {selected && (installation || installationCandidate) ? (
        <nav aria-label={t("installationGrant")} className="flex gap-4 text-sm">
          <a
            className="underline"
            href={`?binding=${encodeURIComponent(selected.bindingId)}`}
          >
            {t("configuration")}
          </a>
          {installation?.enabled &&
          installation.installationGrant?.memoryEnabled ? (
            <a
              className="underline"
              href={`?binding=${encodeURIComponent(installation.bindingId)}&tab=memory`}
            >
              {t("installationMemory")}
            </a>
          ) : null}
          {installation ? (
            <a
              className="underline"
              href={`/knowledge/memory?${new URLSearchParams({
                locationId: `installation:${installation.bindingId}`,
              })}`}
            >
              {t("memoryCatalog")}
            </a>
          ) : null}
          {installationCandidate ? (
            <a
              className="underline"
              href={`?binding=${encodeURIComponent(installationCandidate.bindingId)}&edit=installation`}
            >
              {t("editInstallationBinding")}
            </a>
          ) : null}
        </nav>
      ) : null}
      {installation &&
      query.tab === "memory" &&
      installation.enabled &&
      installation.installationGrant?.memoryEnabled ? (
        <AgentMemoryControl
          agentId={installation.id}
          canEdit={user.role === "admin"}
          canRedact={user.role === "admin"}
          location={{
            kind: "installation",
            companyId,
            bindingId: installation.bindingId,
          }}
        />
      ) : null}
      {installationCandidate && query.edit === "installation" ? (
        <BindingReviewForm
          key={installationCandidate.configRevision}
          canGrantInstallation
          bindingKind="specialist"
          companyId={companyId}
          editing={{
            agentId: installationCandidate.id,
            bindingId: installationCandidate.bindingId,
            revision: installationCandidate.configRevision,
            grant: installationCandidate.installationGrant,
          }}
          example={{
            packageInstallId: installationCandidate.packageInstallId,
            packageRevision: installationCandidate.packageRevision,
            definitionSha256: installationCandidate.definitionSha256,
            enabled: installationCandidate.enabled,
            configuration: installationCandidate.configuration,
            grantActions: installationCandidate.grantActions,
            runnerId: installationCandidate.runnerId,
            executionPolicy: installationCandidate.executionPolicy,
            coordinatorFlowRevisionId: null,
          }}
        />
      ) : null}
      {snapshot && !query.tab && !query.edit ? (
        <div className="space-y-3 rounded-xl border border-line bg-paper p-5">
          <h2 className="font-semibold">{t("configuration")}</h2>
          <form className="flex flex-wrap items-end gap-2">
            <input name="binding" type="hidden" value={snapshot.bindingId} />
            <input name="kind" type="hidden" value={kind ?? "specialist"} />
            <TextField
              required
              defaultValue={String(snapshot.revision)}
              label={t("revision")}
              max={2147483647}
              min={1}
              name="revision"
              size="sm"
              type="number"
            />
            <Button size="sm" type="submit" variant="secondary">
              {t("inspectRevision")}
            </Button>
          </form>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">
            {JSON.stringify(snapshot, null, 2)}
          </pre>
        </div>
      ) : null}
      {schedules.length ? (
        <section className="space-y-3 rounded-xl border border-line bg-paper p-5">
          <h2 className="font-semibold">{t("activeInspectionSchedules")}</h2>
          <ul className="space-y-2">
            {schedules.map((schedule) => (
              <li
                key={schedule.id}
                className="flex flex-wrap items-center justify-between gap-3 text-sm"
              >
                <span>
                  {schedule.component_id} · {schedule.cron_expr} ·{" "}
                  {schedule.timezone}
                </span>
                <DisableStandInspection
                  companyId={companyId}
                  revision={schedule.revision}
                  scheduleId={schedule.id}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {components.length ? (
        <StandInspectionScheduleForm
          companyId={companyId}
          components={components}
          inspectors={inspectors.map(({ bindingId, name }) => ({
            id: bindingId,
            name,
          }))}
        />
      ) : null}
      {canManage ? (
        <div className="grid gap-4 md:grid-cols-2">
          <BindingReviewForm
            bindingKind="specialist"
            canGrantInstallation={canGrantInstallation}
            companyId={companyId}
            example={{
              packageInstallId: "",
              packageRevision: "",
              definitionSha256: "",
              coordinatorFlowRevisionId: null,
              enabled: false,
              configuration: {},
              grantActions: [],
              runnerId: null,
            }}
          />
          <BindingReviewForm
            bindingKind="coordinator"
            companyId={companyId}
            example={{
              specialistBindingId: "",
              specialistRevision: 1,
              flowRevisionId: "",
              manifestSha256: "",
              execution: { workspace: "none", completion: "result" },
              roleMappings: {},
              enabled: false,
            }}
          />
        </div>
      ) : null}
    </section>
  );
}
