import type { WorkTableLabels } from "@/components/work/work-table";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";

import { PageHeader } from "@/components/ui/page-header";
import { buttonRecipe } from "@/components/ui/primitives";
import { WorkTable } from "@/components/work/work-table";
import { buildWorkRowsLabels } from "@/lib/work/work-row-labels";
import { requireActiveSession } from "@/lib/authz";
import { getWorkTable } from "@/lib/queries/work-table";
import { parsePageParam } from "@/lib/numbered-page";
import {
  filterWorkTableRows,
  groupWorkTableRows,
  normalizeWorkTableFilters,
  paginateWorkGroups,
} from "@/lib/work/work-table-view";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("work");

  return { title: t("title") };
}

export default async function WorkPage({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [params, t, tStage, locale, tAssignments, tCommon] = await Promise.all([
    searchParams,
    getTranslations("work"),
    getTranslations("workStage"),
    getLocale(),
    getTranslations("specialistAssignments"),
    getTranslations("common"),
  ]);
  const filters = normalizeWorkTableFilters(params);
  const table = await getWorkTable({ id: user.id, role: user.role });
  const visible = filterWorkTableRows(table.rows, filters);
  const { groups, page, pageCount } = paginateWorkGroups(
    groupWorkTableRows(visible, filters.groupBy),
    parsePageParam(params.page),
  );

  // Options come from the rows the reader can already see, so the dropdown can
  // never name a project they cannot reach (`STG-09`).
  const projectOptions = [
    ...new Map(
      table.rows.map((row) => [
        row.projectSlug,
        { slug: row.projectSlug, name: row.projectName },
      ]),
    ).values(),
  ].sort((a, b) => a.name.localeCompare(b.name));

  const labels: WorkTableLabels = {
    // Row labels come from the shared builder the Desk also calls, so a new
    // column cannot reach one surface and miss the other.
    ...buildWorkRowsLabels(t, tStage),
    rowCount: t("rowCount"),
    filters: {
      project: t("filters.project"),
      allProjects: t("filters.allProjects"),
      stage: t("filters.stage"),
      allStages: t("filters.allStages"),
      group: t("filters.group"),
    },
    empty: {
      noProjects: t("empty.noProjects"),
      noRows: t("empty.noRows"),
    },
    savedViews: {
      label: t("savedViews.label"),
      save: t("savedViews.save"),
      namePlaceholder: t("savedViews.namePlaceholder"),
      remove: t("savedViews.remove"),
      empty: t("savedViews.empty"),
    },
  };

  return (
    <div className="flex w-full flex-col gap-6">
      <PageHeader
        actions={
          <Link
            className={buttonRecipe({ size: "md", variant: "secondary" })}
            href="/specialist-assignments"
          >
            {tAssignments("title")}
          </Link>
        }
        eyebrow={t("eyebrow")}
        subtitle={t("sub")}
        title={t("title")}
      />

      <WorkTable
        filters={filters}
        groups={groups}
        hasProjects={table.projectCount > 0}
        labels={labels}
        locale={locale}
        now={new Date()}
        pagination={{
          currentPage: page,
          pageCount,
          labels: {
            ariaLabel: t("title"),
            next: tCommon("nextPage"),
            previous: tCommon("previousPage"),
            page: tCommon.raw("pageNumber"),
          },
        }}
        projectOptions={projectOptions}
        totalRows={visible.length}
      />
    </div>
  );
}
