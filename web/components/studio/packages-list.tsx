"use client";

import type { PackageGroup } from "@/lib/studio/group-packages";
import type { ReactElement } from "react";

import Link from "next/link";
import { useEffect, useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { SearchField } from "@/components/ui/text-field";
import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import {
  studioPackagePath,
  withPackageInstall,
} from "@/lib/studio/package-links";
import { useNewLocalPackage } from "@/components/studio/use-new-local-package";
import { CreateFlowDialog } from "@/components/studio/create-flow-dialog";

const defaults = { q: "", trust: "" };
const preserveParams = ["create", "recovery"] as const;

const KIND_LABEL_KEYS: { key: keyof PackageGroup["counts"]; label: string }[] =
  [
    { key: "flows", label: "kindFlows" },
    { key: "skills", label: "kindSkills" },
    { key: "platformAgents", label: "kindAgents" },
    { key: "subagents", label: "kindSubagents" },
    { key: "mcps", label: "kindMcps" },
    { key: "rules", label: "kindRules" },
  ];

export function PackagesList({
  groups,
  canManage = true,
}: {
  groups: PackageGroup[];
  canManage?: boolean;
}): ReactElement {
  const t = useTranslations("studio");
  const common = useTranslations("common");
  const searchParams = useSearchParams();
  const recoveryRolledBack = searchParams.get("recovery") === "rolled-back";
  const createFlowIntent = searchParams.get("create") === "flow";
  const query = searchParams.get("q") ?? "";
  const requestedTrust = searchParams.get("trust");
  const trust =
    requestedTrust === "trusted" || requestedTrust === "untrusted"
      ? requestedTrust
      : "";
  const filters = useUrlFilters({
    appliedValues: { q: query, trust },
    defaults,
    preserveParams,
  });
  // Create a fresh local package (same flow as /studio/local) and open the
  // editor — a create affordance directly on the central packages view.
  const { creating, setCreating, busy, error, setError, create } =
    useNewLocalPackage();

  useEffect(() => {
    if (canManage && createFlowIntent) {
      setCreating(true);
    }
  }, [canManage, createFlowIntent, setCreating]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();

    return groups.filter((group) => {
      const matchesQuery =
        q === "" ||
        group.name.toLowerCase().includes(q) ||
        group.sourceUrl.toLowerCase().includes(q);
      const matchesTrust =
        trust === "" ||
        (trust === "untrusted" ? group.needsTrust : !group.needsTrust);

      return matchesQuery && matchesTrust;
    });
  }, [groups, query, trust]);

  return (
    <div className="flex flex-col gap-4">
      <FilterBar
        ariaLabel={t("packagesTitle")}
        hasActiveFilters={filters.hasActiveFilters}
        isPending={filters.isPending}
        trailing={
          canManage && creating ? (
            <CreateFlowDialog
              busy={busy}
              mode="new-package"
              requestError={error}
              onClose={() => {
                setCreating(false);
                setError(null);
              }}
              onSubmit={async (value) => {
                if (value.mode !== "new-package") return;
                await create({ name: value.name, flow: value.flow });
              }}
            />
          ) : canManage ? (
            <Button
              data-testid="studio-new-package"
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setCreating(true)}
            >
              {t("local.newPackage")}
            </Button>
          ) : null
        }
        onClear={filters.clearFilters}
      >
        <SearchField
          aria-label={t("filterName")}
          clearLabel={common("clearSearch")}
          name="q"
          placeholder={t("filterName")}
          size="sm"
          value={filters.values.q}
          onChange={(value) => filters.setTextFilter("q", value)}
          onClear={() => filters.setFilter("q", "")}
        />
        <SelectField
          aria-label={t("filterTrust")}
          options={[
            { value: "", label: t("trustAll") },
            { value: "trusted", label: t("trustTrusted") },
            { value: "untrusted", label: t("trustUntrusted") },
          ]}
          size="sm"
          value={filters.values.trust}
          onChange={(value) => filters.setFilter("trust", value)}
        />
      </FilterBar>

      {error ? (
        <p
          className="rounded-[10px] border border-danger-line bg-danger-soft px-3 py-2 text-[12px] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {recoveryRolledBack ? (
        <p
          className="rounded-[10px] border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-ink-2"
          role="status"
        >
          {t("local.createFlow.recoveryRolledBack")}
        </p>
      ) : null}

      {filtered.length > 0 ? (
        <ul className="flex list-none flex-col gap-2">
          {filtered.map((group) => (
            <li key={group.key}>
              <Link
                className="flex flex-col gap-2 rounded-[14px] border border-line bg-paper px-5 py-4 transition-colors hover:border-amber"
                href={withPackageInstall(
                  studioPackagePath(group.name),
                  group.versions[0]?.installId,
                )}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[15px] font-semibold text-ink">
                    {group.name}
                  </span>
                  {group.isLocal ? (
                    <span className="rounded-full border border-line bg-ivory px-2 py-px font-mono text-[10px] uppercase tracking-[0.06em] text-mute">
                      {t("localBadge")}
                    </span>
                  ) : null}
                  <span className="font-mono text-[11px] text-mute">
                    {group.versions[0]?.versionLabel}
                  </span>
                  <span
                    className={
                      group.needsTrust
                        ? "ml-auto font-mono text-[11px] font-semibold text-amber"
                        : "ml-auto font-mono text-[11px] text-mute"
                    }
                  >
                    {group.needsTrust ? t("needsTrust") : t("trusted")}
                  </span>
                </div>
                <div className="truncate font-mono text-[11.5px] text-mute">
                  {group.sourceUrl}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {KIND_LABEL_KEYS.filter(
                    ({ key }) => group.counts[key] > 0,
                  ).map(({ key, label }) => (
                    <span
                      key={key}
                      className="rounded-full bg-ivory px-2 py-px font-mono text-[10.5px] text-ink-2"
                    >
                      {group.counts[key]} {t(label)}
                    </span>
                  ))}
                  <span className="ml-auto font-mono text-[10.5px] text-mute">
                    {t("usedBy", { count: group.attachedProjectCount })}
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-mute">{t("packagesEmpty")}</p>
      )}
    </div>
  );
}
