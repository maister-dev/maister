"use client";

import type {
  IsolationPatch,
  IsolationState,
} from "@/lib/execution-isolation/settings";
import type { FormEvent, ReactElement } from "react";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { readApiErrorBody } from "@/lib/api-error";
import {
  IsolationPolicyField,
  isolationPolicyText,
  isolationSettingsErrorText,
  parseIsolationPolicyDraft,
} from "@/components/settings/isolation-policy-field";

function patchJson(endpoint: string, body: object): Promise<Response> {
  return fetch(endpoint, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function PlatformIsolationSettings({
  initial,
}: {
  initial: IsolationState;
}): ReactElement {
  const t = useTranslations("settings");

  return (
    <IsolationSettingsForm
      key={initial.revision}
      initial={initial}
      label={t("isolationPlatform")}
      readCommitted={async (response) =>
        (await response.json()) as IsolationState
      }
      submit={(patch) => patchJson("/api/admin/execution-isolation", patch)}
    />
  );
}

export function ProjectIsolationSettings({
  initial,
  slug,
}: {
  initial: IsolationState;
  slug: string;
}): ReactElement {
  const t = useTranslations("settings");

  return (
    <IsolationSettingsForm
      key={`${slug}:${initial.revision}`}
      initial={initial}
      label={t("isolationProject")}
      readCommitted={async (response) => {
        const { isolation } = (await response.json()) as {
          isolation: IsolationState;
        };

        return isolation;
      }}
      submit={(isolation) =>
        patchJson(`/api/projects/${encodeURIComponent(slug)}/settings`, {
          isolation,
        })
      }
    />
  );
}

function IsolationSettingsForm({
  initial,
  label,
  readCommitted,
  submit,
}: {
  initial: IsolationState;
  label: string;
  readCommitted: (response: Response) => Promise<IsolationState>;
  submit: (patch: IsolationPatch) => Promise<Response>;
}): ReactElement {
  const t = useTranslations("settings");
  const tApi = useTranslations("apiErrors");
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(() => isolationPolicyText(initial.value));
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (inFlight.current || stale) return;
    setError(null);
    setSuccess(false);

    let value: ReturnType<typeof parseIsolationPolicyDraft>;

    try {
      value = parseIsolationPolicyDraft(draft);
    } catch {
      setError(t("isolationInvalidJson"));

      return;
    }

    inFlight.current = true;
    setPending(true);
    try {
      const response = await submit({
        expectedRevision: saved.revision,
        value,
      });

      if (!response.ok) {
        const failure = await readApiErrorBody(response);

        setStale(
          failure?.details?.reason === "isolation_settings_revision_changed",
        );
        setError(isolationSettingsErrorText(failure, t, tApi));

        return;
      }

      const committed = await readCommitted(response);

      setSaved(committed);
      setDraft(isolationPolicyText(committed.value));
      setSuccess(true);
    } catch {
      setError(tApi("requestFailed"));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <form
      className="mt-4 grid max-w-2xl gap-3"
      onSubmit={(event) => void save(event)}
    >
      <IsolationPolicyField
        disabled={pending}
        label={label}
        value={draft}
        onChange={(next) => {
          setDraft(next);
          setSuccess(false);
          if (!stale) setError(null);
        }}
      />
      <p className="text-xs text-mute">
        {t("isolationRevision", { revision: saved.revision })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={
            pending || stale || draft === isolationPolicyText(saved.value)
          }
          size="sm"
          type="submit"
          variant="secondary"
        >
          {pending ? t("saving") : t("save")}
        </Button>
        {success ? <p role="status">{t("isolationSaved")}</p> : null}
      </div>
      {error ? (
        <p className="text-sm text-amber-2" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
