import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";
import type { MemoryPromotionTarget } from "@/components/agents/agent-memory-promotion";

import { ArrowLeftIcon, Cog6ToothIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { AgentMemoryControl } from "@/components/agents/agent-memory-control";
import { LegacyMemoryReader } from "@/components/agents/legacy-memory-reader";
import { PersonalMemoryTrigger } from "@/components/brain/knowledge-decision-controls";
import {
  KnowledgeHeader,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { buttonRecipe } from "@/components/ui/primitives";
import {
  getHumanVaultLocation,
  listHumanVaultLocations,
  listHumanVaultOwners,
  parseHumanVaultSelection,
} from "@/lib/agent-memory-vault/human-catalog";
import { isProjectAgentDiscussable } from "@/lib/agents/discussion-eligibility";
import {
  getProjectRole,
  projectRolesForActions,
  requireActiveSession,
} from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import {
  knowledgeContinuationHref,
  knowledgePageParams,
} from "@/lib/brain/knowledge-page-query";
import { knowledgeOwnerChoices } from "@/lib/brain/knowledge-ui";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("agentMemory") };
}

export default async function AgentMemoryPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const common = await getTranslations("common");
  const params = knowledgePageParams(await searchParams, [
    "cursor",
    "memorySearchCursor",
    "memoryTagCursor",
    "memoryBacklinkCursor",
  ]);
  const cursor = parseBrowserPageCursor(params.getAll("cursor"));
  const selection = new URLSearchParams();

  for (const key of ["projectId", "companyId", "agentId"]) {
    const value = params.get(key);

    if (value !== null) selection.set(key, value);
  }
  if (cursor.value) selection.set("cursor", cursor.value);
  const owner = params.get("owner");

  if (owner) {
    selection.delete("projectId");
    selection.delete("companyId");
  }
  if (owner?.startsWith("project:")) selection.set("projectId", owner.slice(8));
  if (owner?.startsWith("installation:"))
    selection.set("companyId", owner.slice(13));
  const locationId = params.get("locationId");
  const db = getDb();
  const path = "/knowledge/memory";
  const listParams = new URLSearchParams();

  for (const key of ["owner", "projectId", "companyId", "agentId", "cursor"]) {
    for (const value of params.getAll(key)) listParams.append(key, value);
  }
  const catalogHref = listParams.size ? `${path}?${listParams}` : path;
  const catalog = parseHumanVaultSelection(selection);
  const [page, catalogOwners] = await Promise.all([
    readBrowserCursorPage(cursor, () =>
      listHumanVaultLocations(db, user.id, catalog),
    ),
    listHumanVaultOwners(db, user.id, catalog.agentId),
  ]);
  const location = locationId
    ? await getHumanVaultLocation(db, user.id, locationId).catch(
        (error: unknown) => {
          if (
            isMaisterError(error) &&
            ["CONFIG", "PRECONDITION"].includes(error.code)
          )
            notFound();
          throw error;
        },
      )
    : null;
  const browserLocation =
    location?.ownerKind === "project" && location.projectSlug
      ? {
          kind: "project" as const,
          slug: location.projectSlug,
          projectId: location.owner.id,
        }
      : location?.ownerKind === "installation"
        ? {
            kind: "installation" as const,
            companyId: location.owner.id,
            bindingId: location.bindingId,
          }
        : null;
  const projectAgentHref = location?.projectSlug
    ? `/projects/${encodeURIComponent(location.projectSlug)}/agents/${encodeURIComponent(location.agentId)}`
    : null;
  const settingsHref =
    location?.ownerKind === "installation"
      ? `/settings/specialists?binding=${encodeURIComponent(location.bindingId)}`
      : projectAgentHref
        ? `${projectAgentHref}?tab=settings`
        : null;
  const canDiscuss =
    location?.ownerKind === "project"
      ? await (async () => {
          const role =
            user.role === "admin"
              ? "owner"
              : await getProjectRole(user.id, location.owner.id);

          return (
            role !== null &&
            projectRolesForActions(["launchRun", "readRepoFiles"]).includes(
              role,
            ) &&
            (await isProjectAgentDiscussable(
              db,
              location.owner.id,
              location.agentId,
            ))
          );
        })()
      : false;
  const promotionTargets: MemoryPromotionTarget[] = [];

  if (location?.allowedActions.includes("edit")) {
    const owners = await knowledgeOwnerChoices(
      db,
      { kind: "user", userId: user.id },
      "knowledge:propose",
    );

    for (const { owner, projectName } of owners) {
      const ownerId =
        owner.kind === "project" ? owner.projectId : owner.companyId;
      const label = projectName ?? t("company");

      promotionTargets.push({
        kind: "knowledge",
        ownerKind: owner.kind,
        ownerId,
        label,
      });
      if (
        owner.kind === "project" &&
        (location.ownerKind === "installation" || location.owner.id === ownerId)
      )
        promotionTargets.push({
          kind: "brain",
          ownerKind: "project",
          ownerId,
          label,
        });
    }
  }

  return (
    <>
      <KnowledgeHeader activeTab="memory" title={t("agentMemory")} />
      <div className="space-y-4">
        <PersonalMemoryTrigger />
        <p className="m-0 text-[12.5px] text-mute">
          {t("personalMemoryLocation")}
        </p>
        {!location ? (
          <ListFilterControls
            applied={{
              owner: catalog.projectId
                ? `project:${catalog.projectId}`
                : catalog.companyId
                  ? `installation:${catalog.companyId}`
                  : "",
            }}
            label={t("agentMemory")}
            preserveParams={["agentId"]}
            selects={[
              {
                key: "owner",
                label: t("owner"),
                options: [
                  { value: "", label: t("allAccessible") },
                  ...catalogOwners.map(({ kind, owner_id, owner_label }) => ({
                    value: `${kind}:${owner_id}`,
                    label: kind === "installation" ? t("company") : owner_label,
                  })),
                ],
              },
            ]}
          />
        ) : null}
        {location && browserLocation ? (
          <section className="space-y-4">
            <nav className="flex flex-wrap gap-2">
              <Link
                className={buttonRecipe({ size: "sm", variant: "secondary" })}
                href={catalogHref}
              >
                <ArrowLeftIcon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                />
                {t("backToVaults")}
              </Link>
              {settingsHref && location.allowedActions.includes("settings") ? (
                <Link
                  className={buttonRecipe({ size: "sm", variant: "secondary" })}
                  href={settingsHref}
                >
                  <Cog6ToothIcon
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0"
                  />
                  {t("vaultSettings")}
                </Link>
              ) : null}
            </nav>
            <div className={knowledgePanelClass}>
              <h2 className="text-[14px] font-semibold text-ink">
                {location.agentName}
              </h2>
              <p className="mt-1 text-[12.5px] text-ink-2">
                {location.ownerKind === "installation"
                  ? t("installationVault")
                  : location.owner.label}
              </p>
              <p className="mt-1 text-[12px] text-mute" role="status">
                {t(`vaultState.${location.state}`)}
              </p>
              {projectAgentHref &&
              location.allowedActions.includes("legacy_read") ? (
                <LegacyMemoryReader
                  endpoint={`/api${projectAgentHref}/memory`}
                />
              ) : null}
            </div>
            {location.allowedActions.includes("view") ? (
              <AgentMemoryControl
                agentId={location.agentId}
                canDiscuss={canDiscuss}
                canEdit={location.allowedActions.includes("edit")}
                canRedact={user.role === "admin"}
                location={browserLocation}
                navigation={{ locationId: location.locationId }}
                promotionTargets={promotionTargets}
              />
            ) : null}
          </section>
        ) : page?.items.length ? (
          <ul className="divide-y divide-line rounded-xl border border-line bg-paper shadow-[var(--shadow-sm)]">
            {page.items.map((item) => {
              const selected = new URLSearchParams(listParams);

              selected.set("locationId", item.locationId);

              return (
                <li
                  key={item.locationId}
                  className="flex flex-wrap items-center justify-between gap-2 p-4"
                >
                  <div>
                    <Link
                      className="text-[13px] font-semibold text-ink underline-offset-2 hover:text-amber hover:underline"
                      href={`/knowledge/memory?${selected}`}
                    >
                      {item.agentName}
                    </Link>
                    <div className="font-mono text-[11px] text-mute">
                      {item.agentId}
                    </div>
                  </div>
                  <p className="text-[12.5px] text-ink-2">
                    {item.ownerKind === "installation"
                      ? t("installationVault")
                      : item.owner.label}
                  </p>
                  <p className="text-[12px] text-mute">
                    {t(`vaultState.${item.state}`)}
                  </p>
                </li>
              );
            })}
          </ul>
        ) : page ? (
          <p
            className={`${knowledgePanelClass} text-[12.5px] text-mute`}
            role="status"
          >
            {t("noVaults")}
          </p>
        ) : null}
        {!location ? (
          <CursorPager
            firstHref={
              cursor.present
                ? knowledgeContinuationHref(path, listParams)
                : undefined
            }
            labels={{
              ariaLabel: t("agentMemory"),
              first: common("firstPage"),
              next: common("nextPage"),
              pageExpired: common("pageExpired"),
            }}
            nextHref={
              page?.nextCursor
                ? knowledgeContinuationHref(path, listParams, page.nextCursor)
                : undefined
            }
            pageExpired={page === null}
          />
        ) : null}
      </div>
    </>
  );
}
