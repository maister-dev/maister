"use client";

import type { AdminUserRow } from "@/components/admin/users-table";
import type { AccountStatus, GlobalRole } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { Button } from "@/components/ui/button";
import { apiErrorText, readApiError, readApiErrorBody } from "@/lib/api-error";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

function patchUser(
  userId: string,
  patch: Record<string, unknown>,
): Promise<Response> {
  return fetch(`/api/admin/users/${userId}`, {
    body: JSON.stringify(patch),
    headers: { "content-type": "application/json" },
    method: "PATCH",
  });
}

export interface UserEditModalProps {
  user: AdminUserRow;
  onClose: () => void;
  onSaved: () => void;
}

export function UserEditModal({
  user,
  onClose,
  onSaved,
}: UserEditModalProps): ReactElement {
  const tApiErrors = useTranslations("apiErrors");
  const t = useTranslations("adminUsers");
  const [name, setName] = useState(user.name ?? "");
  const [email, setEmail] = useState(user.email);
  const [role, setRole] = useState<GlobalRole>(user.role);
  const [status, setStatus] = useState<AccountStatus>(user.status);
  const [password, setPassword] = useState("");
  const [forceChange, setForceChange] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteConflict, setDeleteConflict] = useState(false);

  const passwordTooShort = password.length > 0 && password.length < 12;
  const canDelete = user.status === "pending" && user.lastLoginAt === null;
  const dirty =
    name.trim() !== (user.name ?? "") ||
    email.trim() !== user.email ||
    role !== user.role ||
    (status !== user.status && status !== "pending") ||
    password.length >= 12;

  async function save(): Promise<void> {
    const patch: Record<string, unknown> = {};

    if (name.trim() !== (user.name ?? "")) patch.name = name.trim();
    if (email.trim() !== user.email) patch.email = email.trim();
    if (role !== user.role) patch.role = role;
    if (status !== user.status && status !== "pending") patch.status = status;

    if (password.length >= 12) {
      patch.password = password;
      patch.mustChangePassword = forceChange;
    }

    if (Object.keys(patch).length === 0) {
      onClose();

      return;
    }

    setBusy(true);
    setError(null);

    try {
      const result = await patchUser(user.id, patch);

      if (!result.ok) {
        setError(await readApiError(result, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(): Promise<void> {
    setBusy(true);
    setError(null);
    setDeleteConflict(false);

    try {
      const result = await fetch(`/api/admin/users/${user.id}`, {
        method: "DELETE",
      });

      if (!result.ok) {
        const body = await readApiErrorBody(result);

        if (body?.code === "PRECONDITION") {
          setDeleteConflict(true);
          setError(t("deleteBlocked"));
        } else {
          setError(apiErrorText(body, tApiErrors));
        }

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function disableInstead(): Promise<void> {
    setBusy(true);
    setError(null);
    setDeleteConflict(false);

    try {
      const result = await patchUser(user.id, { status: "disabled" });

      if (!result.ok) {
        setError(await readApiError(result, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalSurface
      isOpen
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div>
            {canDelete ? (
              <Button
                disabled={busy}
                type="button"
                variant="danger-soft"
                onClick={() => void handleDelete()}
              >
                {t("delete")}
              </Button>
            ) : (
              <Button aria-disabled title={t("deleteBlocked")} type="button">
                {t("delete")}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button disabled={busy} type="button" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              disabled={busy || passwordTooShort || !dirty}
              type="button"
              variant="primary"
              onClick={() => void save()}
            >
              {busy ? <span role="status">{t("saving")}</span> : t("save")}
            </Button>
          </div>
        </div>
      }
      size="md"
      subtitle={
        <>
          <span className="block font-semibold text-ink">
            {user.name ?? user.email}
          </span>
          {user.email}
        </>
      }
      title={t("editTitle")}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3">
          <TextField
            autoComplete="off"
            className="col-span-2"
            disabled={busy}
            label={t("name")}
            spellCheck={false}
            type="text"
            value={name}
            onChange={setName}
          />

          <TextField
            autoComplete="off"
            className="col-span-2"
            disabled={busy}
            label={t("email")}
            spellCheck={false}
            type="email"
            value={email}
            onChange={setEmail}
          />

          <SelectField
            disabled={busy}
            label={t("roleLabel")}
            options={[
              { label: t("role.viewer"), value: "viewer" },
              { label: t("role.member"), value: "member" },
              { label: t("role.admin"), value: "admin" },
            ]}
            value={role}
            onChange={(nextValue) => setRole(nextValue as GlobalRole)}
          />

          <SelectField
            disabled={busy}
            label={t("statusLabel")}
            options={[
              ...(user.status === "pending"
                ? [{ label: t("status.pending"), value: "pending" }]
                : []),
              { label: t("status.active"), value: "active" },
              { label: t("status.disabled"), value: "disabled" },
            ]}
            value={status}
            onChange={(nextValue) => setStatus(nextValue as AccountStatus)}
          />
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-line bg-ivory/40 px-3.5 py-3">
          <span className={FIELD_LABEL_CLASS}>{t("resetPassword")}</span>
          <TextField
            aria-label={t("resetPassword")}
            autoComplete="new-password"
            disabled={busy}
            minLength={12}
            name="new-password"
            placeholder={t("passwordPlaceholder")}
            spellCheck={false}
            type="password"
            value={password}
            onChange={setPassword}
          />
          {passwordTooShort ? (
            <span className="font-mono text-[10.5px] text-danger">
              {t("passwordHint")}
            </span>
          ) : null}

          <CheckboxField
            disabled={busy || password.length === 0}
            isSelected={forceChange}
            onChange={setForceChange}
          >
            {t("forceChange")}
          </CheckboxField>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("projectAccess")}</span>
          {user.projects.length === 0 ? (
            <span className="font-mono text-[11px] text-mute">
              {t("noProjectAccess")}
            </span>
          ) : (
            <ul className="flex list-none flex-col gap-1">
              {user.projects.map((p) => (
                <li
                  key={p.id}
                  className="flex items-center justify-between rounded-md border border-line bg-paper px-3 py-1.5"
                >
                  <code className="truncate font-mono text-[11.5px] text-ink">
                    {p.name}
                  </code>
                  <span className="ml-3 shrink-0 rounded-full border border-line bg-ivory px-2 py-px font-mono text-[9.5px] font-bold uppercase tracking-[0.08em] text-mute">
                    {p.role}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {error ? (
          <div
            aria-live="assertive"
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
            role="alert"
          >
            {error}
            {deleteConflict ? (
              <div className="mt-2">
                <Button
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="primary"
                  onClick={() => void disableInstead()}
                >
                  {t("offerDisable")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </ModalSurface>
  );
}
