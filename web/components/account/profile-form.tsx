"use client";

import type { ReactElement } from "react";

import { useActionState } from "react";
import { useTranslations } from "next-intl";

import { updateProfile } from "@/app/(app)/account/actions";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";

export interface ProfileFormProps {
  name: string;
  email: string;
}

export function ProfileForm({ name, email }: ProfileFormProps): ReactElement {
  const t = useTranslations("account");
  const [state, formAction, pending] = useActionState(updateProfile, undefined);

  return (
    <form
      action={formAction}
      aria-busy={pending}
      className="flex flex-col gap-4"
    >
      <TextField
        required
        autoComplete="name"
        defaultValue={name}
        font="sans"
        label={t("displayName")}
        maxLength={120}
        name="name"
        type="text"
      />

      <TextField
        readOnly
        autoComplete="email"
        font="sans"
        label={t("email")}
        surface="ivory"
        type="email"
        value={email}
      />

      <StatusMessage
        errorText={state?.status === "error" ? t("profileError") : undefined}
        successText={state?.status === "saved" ? t("profileSaved") : undefined}
      />

      <Button
        className="w-max"
        disabled={pending}
        type="submit"
        variant="primary"
      >
        {pending ? t("saving") : t("saveProfile")}
      </Button>
    </form>
  );
}

function StatusMessage({
  errorText,
  successText,
}: {
  errorText?: string;
  successText?: string;
}): ReactElement | null {
  if (errorText) {
    return (
      <p className="text-[12.5px] text-danger" role="alert">
        {errorText}
      </p>
    );
  }

  if (successText) {
    return (
      <p className="text-[12.5px] text-good" role="status">
        {successText}
      </p>
    );
  }

  return null;
}
