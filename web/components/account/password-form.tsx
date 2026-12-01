"use client";

import type { ReactElement } from "react";

import { useActionState } from "react";
import { useTranslations } from "next-intl";

import { updateAccountPassword } from "@/app/(app)/account/actions";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";

export function AccountPasswordForm(): ReactElement {
  const t = useTranslations("account");
  const [state, formAction, pending] = useActionState(
    updateAccountPassword,
    undefined,
  );

  const errorKey =
    state?.status === "error" && state.error === "mismatch"
      ? "passwordMismatch"
      : state?.status === "error" && state.error === "weak"
        ? "passwordWeak"
        : state?.status === "error" && state.error === "provider_managed"
          ? "passwordProviderManaged"
          : state?.status === "error"
            ? "passwordError"
            : null;

  return (
    <form
      action={formAction}
      aria-busy={pending}
      className="flex flex-col gap-3.5"
    >
      <TextField
        required
        autoComplete="new-password"
        font="sans"
        label={t("newPassword")}
        minLength={12}
        name="password"
        type="password"
      />

      <TextField
        required
        autoComplete="new-password"
        font="sans"
        label={t("confirmPassword")}
        minLength={12}
        name="confirm"
        type="password"
      />

      <p className="text-[11.5px] leading-[1.5] text-mute">
        {t("passwordHint")}
      </p>

      {errorKey ? (
        <p className="text-[12.5px] text-danger" role="alert">
          {t(errorKey)}
        </p>
      ) : null}

      {state?.status === "saved" ? (
        <p className="text-[12.5px] text-good" role="status">
          {t("passwordSaved")}
        </p>
      ) : null}

      <Button
        className="w-max"
        disabled={pending}
        type="submit"
        variant="primary"
      >
        {pending ? t("saving") : t("changePassword")}
      </Button>
    </form>
  );
}
