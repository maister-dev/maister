"use client";

import type { AdminUserRow } from "@/components/admin/users-table";
import type { AccountStatus, GlobalRole } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { StatusChip } from "@/components/ui/status-chip";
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
  localLoginEnabled?: boolean;
  user: AdminUserRow;
  onClose: () => void;
  onSaved: () => void;
}

export function UserEditModal({
  localLoginEnabled = true,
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
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteHelpId = useId();
  const roleHintId = useId();

  const passwordTooShort = password.length > 0 && password.length < 12;
  const canDelete = user.status === "pending" && user.lastLoginAt === null;
  const isRoleLocked = Boolean(user.isRoleIdpManaged);
  const isOidcOnly = user.hasLocalPassword === false;
  const canResetLocalPassword = !isOidcOnly && localLoginEnabled;
  const linkedProviders =
    user.providerItems ??
    (user.providers ?? []).map((id) => ({ id, name: id }));
  const roleProviderLabel =
    user.roleManagedByProviderName ??
    user.roleManagedByProvider ??
    t("externalProviderFallback");
  const dirty =
    name.trim() !== (user.name ?? "") ||
    email.trim() !== user.email ||
    (!isRoleLocked && role !== user.role) ||
    (status !== user.status && status !== "pending") ||
    (canResetLocalPassword && password.length >= 12);

  async function save(): Promise<void> {
    const patch: Record<string, unknown> = {};

    if (name.trim() !== (user.name ?? "")) patch.name = name.trim();
    if (email.trim() !== user.email) patch.email = email.trim();
    if (!isRoleLocked && role !== user.role) patch.role = role;
    if (status !== user.status && status !== "pending") patch.status = status;

    if (canResetLocalPassword && password.length >= 12) {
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
    setDeleteError(null);

    try {
      const result = await fetch(`/api/admin/users/${user.id}`, {
        method: "DELETE",
      });

      if (!result.ok) {
        const body = await readApiErrorBody(result);

        const reason = body?.details?.reason;
        const message = apiErrorText(body, tApiErrors);

        if (
          body?.code === "PRECONDITION" &&
          (reason === "admin_user_delete_ineligible" ||
            reason === "admin_user_delete_referenced")
        ) {
          setConfirmingDelete(false);
          setDeleteConflict(true);
          setError(message);
        } else {
          setDeleteError(message);
        }

        return;
      }

      onSaved();
      onClose();
    } catch {
      setDeleteError(tApiErrors("requestFailed"));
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
    <>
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
                  onClick={() => {
                    setDeleteError(null);
                    setConfirmingDelete(true);
                  }}
                >
                  {t("delete")}
                </Button>
              ) : (
                <Button disabled aria-describedby={deleteHelpId} type="button">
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
                {busy ? t("saving") : t("save")}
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
          {!canDelete ? (
            <p className="m-0 text-[11px] text-mute" id={deleteHelpId}>
              {t("deleteBlocked")}
            </p>
          ) : null}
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

            <div className="flex flex-col gap-1">
              <SelectField
                aria-describedby={isRoleLocked ? roleHintId : undefined}
                disabled={busy || isRoleLocked}
                label={t("roleLabel")}
                options={[
                  { label: t("role.viewer"), value: "viewer" },
                  { label: t("role.member"), value: "member" },
                  { label: t("role.admin"), value: "admin" },
                ]}
                value={role}
                onChange={(nextValue) => setRole(nextValue as GlobalRole)}
              />
              {isRoleLocked ? (
                <span
                  className="font-mono text-[10px] text-mute"
                  data-testid="role-idp-managed-hint"
                  id={roleHintId}
                >
                  {t("roleManagedHint", {
                    provider: roleProviderLabel,
                  })}
                </span>
              ) : null}
            </div>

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

          {linkedProviders.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <span className={FIELD_LABEL_CLASS}>{t("linkedProviders")}</span>
              <div className="flex flex-wrap gap-1.5">
                {linkedProviders.map((provider) => (
                  <StatusChip key={provider.id} title={provider.id} tone="info">
                    {provider.name}
                  </StatusChip>
                ))}
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-2 rounded-lg border border-line bg-ivory/40 px-3.5 py-3">
            <span className={FIELD_LABEL_CLASS}>{t("resetPassword")}</span>
            {!canResetLocalPassword ? (
              <p
                className="m-0 text-[12px] leading-[1.5] text-mute"
                data-testid="password-idp-managed-hint"
              >
                {isOidcOnly
                  ? t("passwordManagedByIdpHint")
                  : t("passwordLocalDisabledHint")}
              </p>
            ) : (
              <>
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
              </>
            )}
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
                    <StatusChip className="ml-3" tone="muted">
                      {p.role}
                    </StatusChip>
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
      {confirmingDelete ? (
        <ConfirmDeleteDialog
          body={t("deleteConfirmBody", { email: user.email })}
          busy={busy}
          cancelLabel={t("cancel")}
          confirmLabel={t("delete")}
          error={deleteError}
          testId="admin-user-delete-confirm"
          title={t("deleteConfirmTitle")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void handleDelete()}
        />
      ) : null}
    </>
  );
}
