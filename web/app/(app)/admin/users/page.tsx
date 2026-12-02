import type { AccountStatus, GlobalRole } from "@/lib/db/schema";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import {
  AdminUsersTable,
  type AdminUserRow,
} from "@/components/admin/users-table";
import { PageHeader } from "@/components/ui/page-header";
import { isLocalLoginEnabled } from "@/lib/auth/config";
import { requireGlobalRole } from "@/lib/authz";
import { parsePageParam } from "@/lib/numbered-page";
import { listProjectOptions } from "@/lib/queries/project";
import { countAdminUsers, listAdminUsers } from "@/lib/users";

const ROLES = ["viewer", "member", "admin"] as const;
const STATUSES = ["pending", "active", "disabled"] as const;
const DEFAULT_PER_PAGE = 25;

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = value !== undefined && /^\d+$/.test(value) ? Number(value) : NaN;

  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("adminUsers");

  return { title: t("title") };
}

export default async function AdminUsersPage({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<ReactElement> {
  await requireGlobalRole("admin");

  const t = await getTranslations("adminUsers");
  const sp = await searchParams;

  const q = first(sp.q)?.trim() || undefined;
  const roleParam = first(sp.role);
  const statusParam = first(sp.status);
  const projectParam = first(sp.projectId);
  const projectId =
    projectParam && projectParam !== "all" ? projectParam : undefined;

  const role =
    roleParam && (ROLES as readonly string[]).includes(roleParam)
      ? (roleParam as GlobalRole)
      : undefined;
  const status =
    statusParam && (STATUSES as readonly string[]).includes(statusParam)
      ? (statusParam as AccountStatus)
      : undefined;

  const perPage = parsePositiveInt(first(sp.perPage), DEFAULT_PER_PAGE);
  const requestedPage = parsePageParam(sp.page);

  const filters = { q, role, status, projectId };

  const [total, projectOptions] = await Promise.all([
    countAdminUsers(filters),
    listProjectOptions(),
  ]);
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / perPage)));
  const users = await listAdminUsers({
    ...filters,
    limit: perPage,
    offset: (page - 1) * perPage,
  });

  const rows: AdminUserRow[] = users.map((user) => ({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    statusUpdatedAt: user.statusUpdatedAt?.toISOString() ?? null,
    statusUpdatedBy: user.statusUpdatedBy ?? null,
    projects: user.projects,
    hasLocalPassword: user.hasLocalPassword,
    providers: user.providers,
    providerItems: user.providerItems,
    roleManagedByProvider: user.roleManagedByProvider,
    roleManagedByProviderName: user.roleManagedByProviderName,
    isRoleIdpManaged: user.isRoleIdpManaged,
  }));
  const localLoginEnabled = isLocalLoginEnabled();

  return (
    <div className="flex w-full flex-col gap-6">
      <PageHeader
        eyebrow={t("eyebrow")}
        subtitle={t("sub")}
        title={t("title")}
      />

      <AdminUsersTable
        filters={{
          q: q ?? "",
          role: role ?? "all",
          status: status ?? "all",
          projectId: projectId ?? "all",
        }}
        localLoginEnabled={localLoginEnabled}
        page={page}
        perPage={perPage}
        projectOptions={projectOptions.map((p) => ({ id: p.id, name: p.name }))}
        total={total}
        users={rows}
      />
    </div>
  );
}
