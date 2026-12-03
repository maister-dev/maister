"use client";

import type { GlobalRole } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

// Generates a cryptographically random password client-side.
// 20 chars from a mixed set: uppercase, lowercase, digits, symbols.
function generatePassword(): string {
  const charset =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$%^&*";
  const bytes = crypto.getRandomValues(new Uint8Array(20));

  return Array.from(bytes, (b) => charset[b % charset.length]).join("");
}

export interface UserCreateModalProps {
  localLoginEnabled?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function UserCreateModal({
  localLoginEnabled = true,
  onClose,
  onSaved,
}: UserCreateModalProps): ReactElement {
  const tApiErrors = useTranslations("apiErrors");
  const t = useTranslations("adminUsers");
  const router = useRouter();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<GlobalRole>("member");
  const [status, setStatus] = useState<"active" | "pending">("active");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tempPassword, setTempPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const passwordTooShort =
    localLoginEnabled && password.length > 0 && password.length < 12;
  const canSubmit =
    name.trim().length > 0 &&
    email.trim().length > 0 &&
    !passwordTooShort &&
    !busy;

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        email: email.trim(),
        role,
        status,
      };

      if (localLoginEnabled && password.length >= 12) body.password = password;

      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      const data = (await res.json()) as {
        id: string;
        tempPassword: string | null;
      };

      onSaved();
      if (data.tempPassword === null) {
        router.refresh();
        onClose();

        return;
      }

      setTempPassword(data.tempPassword);
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function copy(): Promise<void> {
    if (!tempPassword) return;

    setError(null);
    try {
      await navigator.clipboard.writeText(tempPassword);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError(t("copyFailed"));
    }
  }

  function handleClose(): void {
    if (tempPassword) {
      router.refresh();
    }

    onClose();
  }

  return (
    <ModalSurface
      isOpen
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {tempPassword !== null ? (
            <Button type="button" variant="primary" onClick={handleClose}>
              {t("cancel")}
            </Button>
          ) : (
            <>
              <Button disabled={busy} type="button" onClick={handleClose}>
                {t("cancel")}
              </Button>
              <Button
                disabled={!canSubmit || busy}
                type="button"
                variant="primary"
                onClick={() => void submit()}
              >
                {busy ? t("saving") : t("newUser")}
              </Button>
            </>
          )}
        </div>
      }
      size="md"

      title={t("createTitle")}
      onClose={handleClose}
    >
      {tempPassword !== null ? (
        <div className="flex flex-col gap-4">
          <div
            aria-live="assertive"
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
            role="alert"
          >
            {t("tempPasswordOnce")}
          </div>
          {error ? (
            <p className="m-0 text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <code className="block break-all rounded-lg border border-line bg-ivory px-3 py-2.5 font-mono text-[12px] text-ink">
            {tempPassword}
          </code>
          <Button
            className="self-start"
            type="button"
            onClick={() => void copy()}
          >
            {copied ? t("copied") : t("copy")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3">
            <TextField
              autoComplete="off"
              className="col-span-2"
              disabled={busy}
              label={t("name")}
              placeholder="Alice Smith"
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
              placeholder="alice@example.com"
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
                { label: t("status.active"), value: "active" },
                { label: t("status.pending"), value: "pending" },
              ]}
              value={status}
              onChange={(nextValue) =>
                setStatus(nextValue as "active" | "pending")
              }
            />
          </div>

          <div className="flex flex-col gap-2 rounded-lg border border-line bg-ivory/40 px-3.5 py-3">
            <div className="flex items-center justify-between">
              <span className={FIELD_LABEL_CLASS}>{t("tempPassword")}</span>
              {localLoginEnabled ? (
                <Button
                  disabled={busy}
                  size="sm"
                  type="button"
                  onClick={() => setPassword(generatePassword())}
                >
                  {t("generatePassword")}
                </Button>
              ) : null}
            </div>
            {localLoginEnabled ? (
              <>
                <TextField
                  aria-label={t("tempPassword")}
                  autoComplete="new-password"
                  disabled={busy}
                  minLength={12}
                  name="create-password"
                  placeholder={t("passwordPlaceholder")}
                  spellCheck={false}
                  type="text"
                  value={password}
                  onChange={setPassword}
                />
                {passwordTooShort ? (
                  <span className="font-mono text-[10.5px] text-danger">
                    {t("passwordHint")}
                  </span>
                ) : (
                  <span className="font-mono text-[10px] text-mute">
                    {t("passwordBlankHint")}
                  </span>
                )}
              </>
            ) : (
              <p className="m-0 text-[12px] leading-[1.5] text-mute">
                {t("createSsoOnlyPasswordHint")}
              </p>
            )}
          </div>

          {error ? (
            <div
              aria-live="assertive"
              className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
              role="alert"
            >
              {error}
            </div>
          ) : null}
        </div>
      )}
    </ModalSurface>
  );
}
