"use client";

import type {
  IsolationPatch,
  IsolationState,
} from "@/lib/execution-isolation/settings";
import type { FormEvent, ReactElement } from "react";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { readApiErrorBody } from "@/lib/api-error";
import { useConflictReload } from "@/lib/hooks/use-conflict-reload";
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

async function fetchPlatformIsolation(): Promise<IsolationState> {
  const response = await fetch("/api/admin/execution-isolation", {
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error("Failed to reload platform isolation settings");
  }

  return (await response.json()) as IsolationState;
}

export function PlatformIsolationSettings({
  initial,
}: {
  initial: IsolationState;
}): ReactElement {
  const t = useTranslations("settings");

  return (
    <IsolationSettingsForm
      fetchFresh={fetchPlatformIsolation}
      initial={initial}
      isPlatformRoot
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
  const router = useRouter();
  const [refreshPending, startTransition] = useTransition();

  return (
    <IsolationSettingsForm
      key={slug}
      inheritedHint={t("isolationProjectCeilingHint")}
      initial={initial}
      label={t("isolationProject")}
      readCommitted={async (response) => {
        const { isolation } = (await response.json()) as {
          isolation: IsolationState;
        };

        return isolation;
      }}
      refreshPending={refreshPending}
      submit={(isolation) =>
        patchJson(`/api/projects/${encodeURIComponent(slug)}/settings`, {
          isolation,
        })
      }
      onRefresh={() => startTransition(() => router.refresh())}
    />
  );
}

function IsolationSettingsForm({
  initial,
  label,
  isPlatformRoot = false,
  inheritedHint,
  readCommitted,
  submit,
  fetchFresh,
  onRefresh,
  refreshPending = false,
}: {
  initial: IsolationState;
  label: string;
  isPlatformRoot?: boolean;
  inheritedHint?: string;
  readCommitted: (response: Response) => Promise<IsolationState>;
  submit: (patch: IsolationPatch) => Promise<Response>;
  fetchFresh?: () => Promise<IsolationState>;
  onRefresh?: () => void;
  refreshPending?: boolean;
}): ReactElement {
  const t = useTranslations("settings");
  const tApi = useTranslations("apiErrors");
  const [saved, setSaved] = useState(initial);
  const [trackedRevision, setTrackedRevision] = useState(initial.revision);
  const [draft, setDraft] = useState(() => isolationPolicyText(initial.value));
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const conflict = useConflictReload();
  const [pendingRefreshSync, setPendingRefreshSync] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  if (trackedRevision !== initial.revision) {
    setTrackedRevision(initial.revision);
    if (initial.revision !== saved.revision || pendingRefreshSync) {
      setSaved(initial);
      setDraft(isolationPolicyText(initial.value));
      conflict.clearStale();
      setError(null);
      setSuccess(false);
      setPendingRefreshSync(false);
    }
  }

  useEffect(() => {
    if (pendingRefreshSync && !refreshPending) {
      setPendingRefreshSync(false);
      setSaved(initial);
      setDraft(isolationPolicyText(initial.value));
      conflict.clearStale();
      setError(null);
    }
  }, [pendingRefreshSync, refreshPending, initial, conflict]);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (inFlight.current || conflict.stale || conflict.reloading) return;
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

        if (
          failure?.details?.reason === "isolation_settings_revision_changed"
        ) {
          conflict.markStale();
        }
        setError(isolationSettingsErrorText(failure, t, tApi));

        return;
      }

      const committed = await readCommitted(response);

      setSaved(committed);
      setDraft(isolationPolicyText(committed.value));
      conflict.clearStale();
      setSuccess(true);
    } catch {
      setError(tApi("requestFailed"));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  async function handleReload(): Promise<void> {
    if (pending || conflict.reloading || refreshPending) return;
    setError(null);
    setSuccess(false);

    if (fetchFresh) {
      try {
        await conflict.reload(async () => {
          const fresh = await fetchFresh();

          setSaved(fresh);
          setDraft(isolationPolicyText(fresh.value));
        });
      } catch {
        setError(tApi("requestFailed"));
      }

      return;
    }

    if (onRefresh) {
      setPendingRefreshSync(true);
      onRefresh();
    }
  }

  const busy = pending || conflict.reloading || refreshPending;

  return (
    <form
      className="mt-4 grid max-w-2xl gap-3"
      onSubmit={(event) => void save(event)}
    >
      <IsolationPolicyField
        disabled={busy}
        inheritedHint={inheritedHint}
        isPlatformRoot={isPlatformRoot}
        label={label}
        value={draft}
        onChange={(next) => {
          setDraft(next);
          setSuccess(false);
          if (!conflict.stale) setError(null);
        }}
      />
      <p className="text-xs text-mute">
        {t("isolationRevision", { revision: saved.revision })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={
            busy ||
            conflict.stale ||
            draft === isolationPolicyText(saved.value)
          }
          size="sm"
          type="submit"
          variant="secondary"
        >
          {pending ? t("saving") : t("save")}
        </Button>
        {conflict.stale ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void handleReload()}
          >
            {conflict.reloading || refreshPending
              ? t("reloading")
              : t("isolationReload")}
          </Button>
        ) : null}
        {success ? <p role="status">{t("isolationSaved")}</p> : null}
      </div>
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
