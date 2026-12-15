"use client";

import type { ReactElement } from "react";

import { useActionState } from "react";
import { useTranslations } from "next-intl";

import { changePassword } from "@/app/change-password/actions";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";

export function ChangePasswordForm({
  next,
}: {
  next?: string | null;
}): ReactElement {
  const t = useTranslations("changePassword");
  const [state, formAction, pending] = useActionState(
    changePassword,
    undefined,
  );

  const errorKey =
    state?.error === "mismatch"
      ? "errorMismatch"
      : state?.error === "weak"
        ? "errorWeak"
        : state?.error
          ? "errorGeneric"
          : null;

  return (
    <form
      action={formAction}
      aria-busy={pending}
      className="flex flex-col gap-3.5"
    >
      {next && <input name="next" type="hidden" value={next} />}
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
        label={t("confirm")}
        minLength={12}
        name="confirm"
        type="password"
      />

      <p className="text-[11.5px] leading-[1.5] text-mute">{t("hint")}</p>

      {errorKey ? (
        <p className="text-[12.5px] text-danger" role="alert">
          {t(errorKey)}
        </p>
      ) : null}

      <Button
        fullWidth
        className="mt-2"
        disabled={pending}
        size="lg"
        type="submit"
        variant="primary"
      >
        {t("submit")}
      </Button>
    </form>
  );
}
