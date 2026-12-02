"use client";

import type { ProjectRole } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import clsx from "clsx";
import { XMarkIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { StatusChip } from "@/components/ui/status-chip";
import { TextField } from "@/components/ui/text-field";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { isProjectMemberErrorReason } from "@/lib/project-member-error";

export interface ProjectMemberSerialised {
  addedBy: string | null;
  createdAt: string;
  email: string;
  isIdpManaged?: boolean;
  managedByProvider?: string | null;
  managedByProviderName?: string | null;
  memberId: string;
  name: string | null;
  role: ProjectRole;
  userId: string;
}

export interface ProjectMembersPanelProps {
  canManage: boolean;
  members: ProjectMemberSerialised[];
  selfUserId: string;
  slug: string;
}

const badgeBase =
  "rounded-full border px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em]";

function roleLabel(
  t: ReturnType<typeof useTranslations>,
  role: ProjectRole,
): string {
  if (role === "owner") return t("roleOwner");
  if (role === "admin") return t("roleAdmin");
  if (role === "member") return t("roleMember");

  return t("roleViewer");
}

// ─── Remove confirm dialog ────────────────────────────────────────────────────

interface RemoveDialogProps {
  member: ProjectMemberSerialised;
  slug: string;
  onClose: () => void;
  onSaved: () => void;
}

function RemoveDialog({
  member,
  slug,
  onClose,
  onSaved,
}: RemoveDialogProps): ReactElement {
  const t = useTranslations("projectMembers");
  const tErrors = useTranslations("apiErrors");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRemove(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/projects/${slug}/members/${member.memberId}?expectedRole=${member.role}`,
        { method: "DELETE" },
      );

      if (!res.ok) {
        const body = await readApiErrorBody(res);

        if (isProjectMemberErrorReason(body?.code, body?.details?.reason)) {
          setError(t("idpManagedError"));
        } else if (body?.code === "CONFLICT") {
          setError(t("staleConflict"));
        } else {
          setError(apiErrorText(body, tErrors));
        }

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(t("lastError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <>
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={() => void handleRemove()}
          >
            {busy ? t("saving") : t("remove")}
          </Button>
        </>
      }
      size="md"
      title={t("remove")}
      onClose={onClose}
    >
      <p className="text-[13px] leading-[1.5] text-mute">
        {t("removeConfirm")}
      </p>
      <p className="mt-1 font-mono text-[11.5px] font-semibold text-ink">
        {member.name ?? member.email}
      </p>
      {error ? (
        <div
          aria-live="assertive"
          className="mt-3 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </ModalSurface>
  );
}

// ─── Role change dialog ───────────────────────────────────────────────────────

interface RoleDialogProps {
  member: ProjectMemberSerialised;
  slug: string;
  onClose: () => void;
  onSaved: () => void;
}

const ROLES: ProjectRole[] = ["owner", "admin", "member", "viewer"];

function RoleDialog({
  member,
  slug,
  onClose,
  onSaved,
}: RoleDialogProps): ReactElement {
  const t = useTranslations("projectMembers");
  const tErrors = useTranslations("apiErrors");
  const [role, setRole] = useState<ProjectRole>(member.role);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave(): Promise<void> {
    if (role === member.role) {
      onClose();

      return;
    }

    setBusy(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/projects/${slug}/members/${member.memberId}`,
        {
          body: JSON.stringify({ role, expectedRole: member.role }),
          headers: { "content-type": "application/json" },
          method: "PATCH",
        },
      );

      if (!res.ok) {
        const body = await readApiErrorBody(res);

        if (isProjectMemberErrorReason(body?.code, body?.details?.reason)) {
          setError(t("idpManagedError"));
        } else if (body?.code === "CONFLICT") {
          setError(t("staleConflict"));
        } else {
          setError(apiErrorText(body, tErrors));
        }

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(t("lastError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <>
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={busy || role === member.role}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void handleSave()}
          >
            {busy ? t("saving") : t("save")}
          </Button>
        </>
      }
      size="md"
      subtitle={member.name ?? member.email}
      title={t("changeRole")}
      onClose={onClose}
    >
      <RoleField disabled={busy} value={role} onChange={setRole} />
      {error ? (
        <div
          aria-live="assertive"
          className="mt-3 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </ModalSurface>
  );
}

function RoleField({
  value,
  disabled,
  onChange,
}: {
  value: ProjectRole;
  disabled: boolean;
  onChange: (value: ProjectRole) => void;
}): ReactElement {
  const t = useTranslations("projectMembers");

  return (
    <SelectField
      disabled={disabled}
      label={t("roleLabel")}
      options={ROLES.map((role) => ({
        value: role,
        label: roleLabel(t, role),
      }))}
      value={value}
      onChange={(next) => {
        const role = ROLES.find((option) => option === next);

        if (role) onChange(role);
      }}
    />
  );
}

// ─── Add member dialog ────────────────────────────────────────────────────────

interface Candidate {
  email: string;
  id: string;
  name: string | null;
}

interface AddDialogProps {
  slug: string;
  onClose: () => void;
  onSaved: () => void;
}

function AddDialog({ slug, onClose, onSaved }: AddDialogProps): ReactElement {
  const t = useTranslations("projectMembers");
  const tErrors = useTranslations("apiErrors");
  const [q, setQ] = useState("");
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [role, setRole] = useState<ProjectRole>("member");
  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A query too short to search shows no candidates.
  if (q.trim().length < 2 && candidates.length > 0) setCandidates([]);

  useEffect(() => {
    if (q.trim().length < 2) return;

    const handle = setTimeout(() => {
      setSearching(true);
      fetch(
        `/api/projects/${slug}/members/candidates?q=${encodeURIComponent(q.trim())}`,
      )
        .then((r) => r.json() as Promise<{ candidates: Candidate[] }>)
        .then((data) => {
          setCandidates(data.candidates ?? []);
        })
        .catch(() => {
          setCandidates([]);
        })
        .finally(() => {
          setSearching(false);
        });
    }, 300);

    return () => clearTimeout(handle);
  }, [q, slug]);

  async function handleAdd(): Promise<void> {
    if (!selected) return;

    setBusy(true);
    setError(null);

    try {
      const res = await fetch(`/api/projects/${slug}/members`, {
        body: JSON.stringify({ role, userId: selected.id }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });

      if (!res.ok) {
        const body = await readApiErrorBody(res);

        if (body?.code === "CONFLICT") {
          setError(t("alreadyMember"));
        } else {
          setError(apiErrorText(body, tErrors));
        }

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(t("lastError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <>
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={!selected || busy}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void handleAdd()}
          >
            {busy ? t("saving") : t("addMember")}
          </Button>
        </>
      }
      size="md"
      title={t("addMember")}
      onClose={onClose}
    >
      {selected ? (
        <div className="flex items-center justify-between rounded-lg border border-line bg-ivory px-3 py-2">
          <div>
            <div className="font-semibold text-[13px] text-ink">
              {selected.name ?? selected.email}
            </div>
            <div className="font-mono text-[10.5px] tracking-[0.03em] text-mute">
              {selected.email}
            </div>
          </div>
          <Button
            isIconOnly
            aria-label={t("cancel")}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => {
              setSelected(null);
              setQ("");
            }}
          >
            <XMarkIcon aria-hidden="true" className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <TextField
            autoComplete="off"
            disabled={busy}
            label={t("searchPlaceholder").replace("…", "")}
            placeholder={t("searchPlaceholder")}
            size="sm"
            spellCheck={false}
            type="search"
            value={q}
            onChange={setQ}
          />
          {searching ? (
            <div className="font-mono text-[10.5px] text-mute">…</div>
          ) : q.trim().length >= 2 && candidates.length === 0 ? (
            <div className="font-mono text-[10.5px] text-mute">
              {t("noCandidates")}
            </div>
          ) : (
            <ul className="flex list-none flex-col gap-px p-0">
              {candidates.map((c) => (
                <li key={c.id}>
                  <Button
                    fullWidth
                    className="h-auto flex-col items-start gap-0 whitespace-normal py-2 text-left"
                    size="sm"
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setSelected(c);
                      setQ("");
                      setCandidates([]);
                    }}
                  >
                    <div className="font-semibold text-[12.5px] text-ink">
                      {c.name ?? c.email}
                    </div>
                    <div className="font-mono text-[10.5px] tracking-[0.03em] text-mute">
                      {c.email}
                    </div>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <RoleField disabled={busy} value={role} onChange={setRole} />

      {error ? (
        <div
          aria-live="assertive"
          className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </ModalSurface>
  );
}

// ─── Main panel ───────────────────────────────────────────────────────────────

export function ProjectMembersPanel({
  canManage,
  members,
  selfUserId,
  slug,
}: ProjectMembersPanelProps): ReactElement {
  const t = useTranslations("projectMembers");
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [editingRole, setEditingRole] =
    useState<ProjectMemberSerialised | null>(null);
  const [removing, setRemoving] = useState<ProjectMemberSerialised | null>(
    null,
  );

  function onSaved(): void {
    router.refresh();
  }

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-4">
        <div>
          <h2 className="m-0 font-sans text-base font-bold tracking-[-0.01em] text-ink">
            {t("title")}
          </h2>
          <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
            {t("sub")}
          </p>
        </div>
        {canManage ? (
          <Button
            className="shrink-0"
            size="sm"
            type="button"
            variant="primary"
            onClick={() => setAdding(true)}
          >
            {t("addMember")}
          </Button>
        ) : null}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] border-collapse text-left">
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3">{t("title").split(" ")[0]}</th>
              <th className="px-4 py-3">{t("roleLabel")}</th>
              <th className="px-4 py-3">{t("joined")}</th>
              {canManage ? <th className="px-5 py-3 text-right" /> : null}
            </tr>
          </thead>
          <tbody>
            {members.length === 0 ? (
              <tr>
                <td
                  className="px-5 py-8 text-center font-mono text-[11.5px] text-mute"
                  colSpan={canManage ? 4 : 3}
                >
                  {t("noMembers")}
                </td>
              </tr>
            ) : (
              members.map((m) => (
                <tr
                  key={m.memberId}
                  className="border-b border-line align-middle last:border-b-0"
                >
                  <td className="px-5 py-3.5">
                    <div className="flex items-center gap-2">
                      <div className="max-w-[240px] truncate font-semibold text-ink">
                        {m.name ?? m.email}
                      </div>
                      {m.userId === selfUserId ? (
                        <span className="rounded-full border border-line bg-ivory px-2 py-px font-mono text-[9px] font-bold uppercase tracking-[0.08em] text-mute">
                          {t("you")}
                        </span>
                      ) : null}
                    </div>
                    <div className="max-w-[240px] truncate font-mono text-[10.5px] tracking-[0.03em] text-mute">
                      {m.email}
                    </div>
                  </td>
                  <td className="px-4 py-3.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={clsx(
                          badgeBase,
                          "border-line bg-ivory text-ink-2",
                        )}
                      >
                        {roleLabel(t, m.role)}
                      </span>
                      {m.isIdpManaged && m.managedByProvider
                        ? (() => {
                            const providerLabel =
                              m.managedByProviderName ?? m.managedByProvider;
                            const hintText = t("idpManagedHint", {
                              provider: providerLabel,
                            });

                            return (
                              <>
                                <StatusChip
                                  data-testid="idp-managed-badge"
                                  title={hintText}
                                  tone="info"
                                >
                                  {t("idpSynced", { provider: providerLabel })}
                                </StatusChip>
                                <span
                                  className="sr-only"
                                  id={`idp-hint-${m.memberId}`}
                                >
                                  {hintText}
                                </span>
                              </>
                            );
                          })()
                        : null}
                    </div>
                  </td>
                  <td
                    suppressHydrationWarning
                    className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute"
                  >
                    {new Date(m.createdAt).toLocaleDateString(undefined, {
                      dateStyle: "medium",
                    })}
                  </td>
                  {canManage ? (
                    <td className="px-5 py-3.5 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          aria-describedby={
                            m.isIdpManaged && m.managedByProvider
                              ? `idp-hint-${m.memberId}`
                              : undefined
                          }
                          aria-label={`${t("changeRole")} · ${m.name ?? m.email}`}
                          disabled={Boolean(m.isIdpManaged)}
                          size="sm"
                          title={
                            m.isIdpManaged && m.managedByProvider
                              ? t("idpManagedHint", {
                                  provider:
                                    m.managedByProviderName ??
                                    m.managedByProvider,
                                })
                              : undefined
                          }
                          type="button"
                          variant="secondary"
                          onClick={() => setEditingRole(m)}
                        >
                          {t("changeRole")}
                        </Button>
                        <Button
                          aria-describedby={
                            m.isIdpManaged && m.managedByProvider
                              ? `idp-hint-${m.memberId}`
                              : undefined
                          }
                          aria-label={`${t("remove")} · ${m.name ?? m.email}`}
                          disabled={Boolean(m.isIdpManaged)}
                          size="sm"
                          title={
                            m.isIdpManaged && m.managedByProvider
                              ? t("idpManagedHint", {
                                  provider:
                                    m.managedByProviderName ??
                                    m.managedByProvider,
                                })
                              : undefined
                          }
                          type="button"
                          variant="danger-soft"
                          onClick={() => setRemoving(m)}
                        >
                          {t("remove")}
                        </Button>
                      </div>
                    </td>
                  ) : null}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {adding ? (
        <AddDialog
          slug={slug}
          onClose={() => setAdding(false)}
          onSaved={onSaved}
        />
      ) : null}

      {editingRole ? (
        <RoleDialog
          member={editingRole}
          slug={slug}
          onClose={() => setEditingRole(null)}
          onSaved={onSaved}
        />
      ) : null}

      {removing ? (
        <RemoveDialog
          member={removing}
          slug={slug}
          onClose={() => setRemoving(null)}
          onSaved={onSaved}
        />
      ) : null}
    </section>
  );
}
