"use client";

import type { AccountStatus, GlobalRole, ProjectRole } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import { useState, useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { UserCreateModal } from "@/components/admin/user-create-modal";
import { UserEditModal } from "@/components/admin/user-edit-modal";
import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { SearchField } from "@/components/ui/text-field";
import { StatusChip } from "@/components/ui/status-chip";

export interface AdminUserProjectRow {
  id: string;
  name: string;
  role: ProjectRole;
  slug: string;
}

export interface AdminUserProviderItem {
  id: string;
  name: string;
}

export interface AdminUserRow {
  createdAt: string;
  email: string;
  hasLocalPassword?: boolean;
  id: string;
  isRoleIdpManaged?: boolean;
  lastLoginAt: string | null;
  mustChangePassword: boolean;
  name: string | null;
  projects: AdminUserProjectRow[];
  providerItems?: AdminUserProviderItem[];
  providers?: string[];
  role: GlobalRole;
  roleManagedByProvider?: string | null;
  roleManagedByProviderName?: string | null;
  status: AccountStatus;
  statusUpdatedAt: string | null;
  statusUpdatedBy: string | null;
}

export interface ProjectOption {
  id: string;
  name: string;
}

export interface AdminUsersFilters {
  projectId: string;
  q: string;
  role: GlobalRole | "all";
  status: AccountStatus | "all";
}

export interface AdminUsersTableProps {
  filters: AdminUsersFilters;
  localLoginEnabled?: boolean;
  page: number;
  perPage: number;
  projectOptions: ProjectOption[];
  total: number;
  users: AdminUserRow[];
}

const FILTER_DEFAULTS = { projectId: "all", q: "", role: "all", status: "all" };
const PRESERVE_FILTER_PARAMS = ["perPage"] as const;

function formatDate(iso: string | null, fallback: string): string {
  if (!iso) return fallback;

  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function formatDateShort(iso: string | null, fallback: string): string {
  if (!iso) return fallback;

  return new Date(iso).toLocaleDateString(undefined, {
    dateStyle: "medium",
  });
}

export function AdminUsersTable({
  filters,
  localLoginEnabled = true,
  page,
  perPage,
  projectOptions,
  total,
  users,
}: AdminUsersTableProps): ReactElement {
  const t = useTranslations("adminUsers");
  const router = useRouter();
  const pathname = usePathname();
  const [isRefreshing, startTransition] = useTransition();
  const {
    clearFilters,
    hasActiveFilters,
    isPending,
    setFilter,
    setTextFilter,
    values,
  } = useUrlFilters({
    appliedValues: { ...filters },
    defaults: FILTER_DEFAULTS,
    preserveParams: PRESERVE_FILTER_PARAMS,
  });
  const [editing, setEditing] = useState<AdminUserRow | null>(null);
  const [creating, setCreating] = useState(false);

  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const pending = isPending || isRefreshing;

  function pageHref(p: number): string {
    const params = new URLSearchParams();

    if (filters.q.trim()) params.set("q", filters.q.trim());
    if (filters.role !== "all") params.set("role", filters.role);
    if (filters.status !== "all") params.set("status", filters.status);
    if (filters.projectId !== "all") params.set("projectId", filters.projectId);
    if (perPage !== 25) params.set("perPage", String(perPage));
    if (p > 1) params.set("page", String(p));

    const query = params.toString();

    return query ? `${pathname}?${query}` : pathname;
  }

  return (
    <section className="rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]">
      <div className="flex flex-col gap-3 border-b border-line px-5 py-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
              {t("tableTitle")}
            </h2>
            <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
              {t("tableSub")}
            </p>
          </div>
          <Button
            className="shrink-0"
            type="button"
            variant="primary"
            onClick={() => setCreating(true)}
          >
            <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t("newUser")}
          </Button>
        </div>

        <FilterBar
          ariaLabel={t("tableTitle")}
          hasActiveFilters={hasActiveFilters}
          isPending={isPending}
          onClear={clearFilters}
        >
          <SearchField
            aria-label={t("searchPlaceholder")}
            autoComplete="off"
            className="md:w-[240px]"
            clearLabel={t("clearSearch")}
            name="user-search"
            placeholder={t("searchPlaceholder")}
            size="sm"
            spellCheck={false}
            value={values.q}
            onChange={(value) => setTextFilter("q", value)}
            onClear={() => setFilter("q", "")}
          />
          <SelectField
            aria-label={t("filterRoleAll")}
            options={[
              { label: t("filterRoleAll"), value: "all" },
              { label: t("role.viewer"), value: "viewer" },
              { label: t("role.member"), value: "member" },
              { label: t("role.admin"), value: "admin" },
            ]}
            size="sm"
            value={values.role}
            onChange={(value) => setFilter("role", value)}
          />
          <SelectField
            aria-label={t("filterAll")}
            options={[
              { label: t("filterAll"), value: "all" },
              { label: t("status.pending"), value: "pending" },
              { label: t("status.active"), value: "active" },
              { label: t("status.disabled"), value: "disabled" },
            ]}
            size="sm"
            value={values.status}
            onChange={(value) => setFilter("status", value)}
          />
          <SelectField
            aria-label={t("filterProjectAll")}
            options={[
              { label: t("filterProjectAll"), value: "all" },
              ...(values.projectId !== "all" &&
              !projectOptions.some(({ id }) => id === values.projectId)
                ? [{ label: t("noResults"), value: values.projectId }]
                : []),
              ...projectOptions.map((p) => ({ label: p.name, value: p.id })),
            ]}
            size="sm"
            value={values.projectId}
            onChange={(value) => setFilter("projectId", value)}
          />
        </FilterBar>
      </div>

      <div className="overflow-x-auto">
        <table
          aria-busy={pending}
          className={clsx(
            "w-full min-w-[860px] border-collapse text-left transition-opacity",
            pending && "opacity-60",
          )}
        >
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3">{t("user")}</th>
              <th className="px-4 py-3">{t("statusLabel")}</th>
              <th className="px-4 py-3">{t("roleLabel")}</th>
              <th className="px-4 py-3">{t("projectAccess")}</th>
              <th className="px-4 py-3">{t("lastLogin")}</th>
              <th className="px-4 py-3">{t("created")}</th>
              <th className="px-5 py-3 text-right">{t("actions")}</th>
            </tr>
          </thead>
          <tbody>
            {users.length === 0 ? (
              <tr>
                <td
                  className="px-5 py-8 text-center font-mono text-[11.5px] text-mute"
                  colSpan={7}
                >
                  {t("noResults")}
                </td>
              </tr>
            ) : (
              users.map((user) => {
                const roleProviderLabel =
                  user.roleManagedByProviderName ?? user.roleManagedByProvider;

                return (
                  <UserRow
                    key={user.id}
                    editLabel={t("edit")}
                    neverLabel={t("neverLoggedIn")}
                    roleLabel={t(`role.${user.role}`)}
                    roleManagedHint={
                      user.isRoleIdpManaged && roleProviderLabel
                        ? t("roleManagedHint", { provider: roleProviderLabel })
                        : null
                    }
                    roleManagedLabel={
                      user.isRoleIdpManaged && roleProviderLabel
                        ? t("roleSyncedBy", { provider: roleProviderLabel })
                        : null
                    }
                    statusLabel={t(`status.${user.status}`)}
                    user={user}
                    onEdit={() => setEditing(user)}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 ? (
        <NumberedPagination
          currentPage={page}
          hrefForPage={pageHref}
          labels={{
            ariaLabel: t("paginationLabel"),
            next: t("pageNext"),
            // RAW: `NumberedPagination` interpolates `{page}` itself.
            page: t.raw("pageLabel"),
            previous: t("pagePrev"),
          }}
          pageCount={totalPages}
        />
      ) : null}

      {editing ? (
        <UserEditModal
          localLoginEnabled={localLoginEnabled}
          user={editing}
          onClose={() => setEditing(null)}
          onSaved={() => startTransition(() => router.refresh())}
        />
      ) : null}

      {creating ? (
        <UserCreateModal
          localLoginEnabled={localLoginEnabled}
          onClose={() => setCreating(false)}
          onSaved={() => startTransition(() => router.refresh())}
        />
      ) : null}
    </section>
  );
}

function UserRow({
  user,
  roleLabel,
  roleManagedHint,
  roleManagedLabel,
  statusLabel,
  neverLabel,
  editLabel,
  onEdit,
}: {
  editLabel: string;
  neverLabel: string;
  onEdit: () => void;
  roleLabel: string;
  roleManagedHint: string | null;
  roleManagedLabel: string | null;
  statusLabel: string;
  user: AdminUserRow;
}): ReactElement {
  const shownProjects = user.projects.slice(0, 3);
  const overflow = user.projects.length - shownProjects.length;
  const providerItems =
    user.providerItems ??
    (user.providers ?? []).map((id) => ({ id, name: id }));

  return (
    <tr className="border-b border-line align-middle last:border-b-0">
      <td className="px-5 py-3.5">
        <div className="max-w-[280px] truncate font-semibold text-ink">
          {user.name ?? user.email}
        </div>
        <div className="max-w-[280px] truncate font-mono text-[10.5px] tracking-[0.03em] text-mute">
          {user.email}
        </div>
        {providerItems.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {providerItems.map((provider) => (
              <StatusChip key={provider.id} title={provider.id} tone="muted">
                {provider.name}
              </StatusChip>
            ))}
          </div>
        ) : null}
      </td>
      <td className="px-4 py-3.5">
        <StatusChip
          tone={
            user.status === "active"
              ? "good"
              : user.status === "pending"
                ? "attention"
                : "muted"
          }
        >
          {statusLabel}
        </StatusChip>
      </td>
      <td className="px-4 py-3.5">
        <div className="flex flex-col items-start gap-1">
          <StatusChip tone="muted">{roleLabel}</StatusChip>
          {roleManagedLabel ? (
            <span
              className="font-mono text-[9.5px] text-mute"
              title={roleManagedHint ?? undefined}
            >
              {roleManagedLabel}
            </span>
          ) : null}
        </div>
      </td>
      <td className="px-4 py-3.5">
        {user.projects.length === 0 ? (
          <span className="font-mono text-[11px] text-mute-2">—</span>
        ) : (
          <div className="flex flex-wrap items-center gap-1">
            {shownProjects.map((p) => (
              <span
                key={p.id}
                className="rounded-md border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] tracking-[0.02em] text-ink-2"
                title={`${p.name} · ${p.role}`}
              >
                {p.slug}
              </span>
            ))}
            {overflow > 0 ? (
              <span
                className="font-mono text-[10px] text-mute"
                title={user.projects
                  .slice(3)
                  .map((p) => `${p.name} · ${p.role}`)
                  .join("\n")}
              >
                +{overflow}
              </span>
            ) : null}
          </div>
        )}
      </td>
      <td
        suppressHydrationWarning
        className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute"
      >
        {formatDate(user.lastLoginAt, neverLabel)}
      </td>
      <td
        suppressHydrationWarning
        className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute"
      >
        {formatDateShort(user.createdAt, "—")}
      </td>
      <td className="px-5 py-3.5 text-right">
        <Button
          aria-label={`${editLabel} · ${user.name ?? user.email}`}
          size="sm"
          type="button"
          onClick={onEdit}
        >
          {editLabel}
        </Button>
      </td>
    </tr>
  );
}
