import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";
import type { MemoryPromotionTarget } from "@/components/agents/agent-memory-promotion";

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
import {
  getHumanVaultLocation,
  listHumanVaultLocations,
  listHumanVaultOwners,
  parseHumanVaultSelection,
} from "@/lib/agent-memory-vault/human-catalog";
import { requireActiveSession } from "@/lib/authz";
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
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <PersonalMemoryTrigger />
        <p className="text-sm text-mute">{t("personalMemoryLocation")}</p>
      </div>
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
          <nav className="flex flex-wrap gap-4 text-sm">
            <Link className="underline" href={catalogHref}>
              {t("backToVaults")}
            </Link>
            {settingsHref && location.allowedActions.includes("settings") ? (
              <Link className="underline" href={settingsHref}>
                {t("vaultSettings")}
              </Link>
            ) : null}
          </nav>
          <div className={knowledgePanelClass}>
            <h2 className="font-semibold">{location.agentName}</h2>
            <p>
              {location.ownerKind === "installation"
                ? t("installationVault")
                : location.owner.label}
            </p>
            <p role="status">{t(`vaultState.${location.state}`)}</p>
            {projectAgentHref &&
            location.allowedActions.includes("legacy_read") ? (
              <LegacyMemoryReader endpoint={`/api${projectAgentHref}/memory`} />
            ) : null}
          </div>
          {location.allowedActions.includes("view") ? (
            <AgentMemoryControl
              agentId={location.agentId}
              canEdit={location.allowedActions.includes("edit")}
              canRedact={user.role === "admin"}
              location={browserLocation}
              navigation={{ locationId: location.locationId }}
              promotionTargets={promotionTargets}
            />
          ) : null}
        </section>
      ) : page?.items.length ? (
        <ul className="divide-y divide-line rounded-xl border border-line bg-paper">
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
                    className="font-semibold underline"
                    href={`/knowledge/memory?${selected}`}
                  >
                    {item.agentName}
                  </Link>
                  <div className="text-xs text-mute">{item.agentId}</div>
                </div>
                <p className="text-sm">
                  {item.ownerKind === "installation"
                    ? t("installationVault")
                    : item.owner.label}
                </p>
                <p className="text-sm text-mute">
                  {t(`vaultState.${item.state}`)}
                </p>
              </li>
            );
          })}
        </ul>
      ) : page ? (
        <p className={knowledgePanelClass} role="status">
          {t("noVaults")}
        </p>
      ) : null}
      {!location ? (
        <CursorPager
          className="mt-4"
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
    </>
  );
}
