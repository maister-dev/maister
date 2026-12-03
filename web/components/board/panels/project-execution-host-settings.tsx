"use client";

import type { ReactElement } from "react";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { ProjectDefaultRunnerReadiness } from "../../../../runtime/execution-host-project-binding";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

type Binding = Readonly<{
  hostId: string; displayName: string; repositoryId: string; sourceRevision: string;
  offerId: string | null; grantRevision: string | null; appliedAt: string | null;
  state: "offered" | "sourceChanged" | "pendingApply" | "applied";
  defaultRunnerReadiness: ProjectDefaultRunnerReadiness | null;
}>;
type Settings = Readonly<{
  placement: { kind: "inherit" } | TaskLaunchPlacementPolicy;
  bindings: readonly Binding[];
}>;

export function ProjectExecutionHostSettings({ slug }: { slug: string }): ReactElement {
  const t = useTranslations("board.executionHostSettings");
  const url = `/api/projects/${encodeURIComponent(slug)}/settings/execution-host/v2`;
  const [snapshot, setSnapshot] = useState<{ body: Settings; etag: string } | null>(null);
  const [error, setError] = useState<"requestFailed" | "refreshRequired" | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      const etag = response.headers.get("etag");
      if (!response.ok || !etag) throw new Error("Project host settings unavailable");
      const body: Settings = await response.json();
      if (!controller.signal.aborted) {
        setSnapshot({ body, etag });
        setSelection(null);
      }
    }).catch(() => { if (!controller.signal.aborted) setError("requestFailed"); });
    return () => controller.abort();
  }, [refresh, url]);

  async function mutate(body: object): Promise<void> {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, { method: "PATCH", headers: {
        "Content-Type": "application/json", "If-Match": snapshot.etag,
      }, body: JSON.stringify(body) });
      if (response.status === 409) setError("refreshRequired");
      else if (!response.ok) setError("requestFailed");
      setRefresh((value) => value + 1);
    } catch {
      setError("requestFailed");
    } finally {
      setBusy(false);
    }
  }

  const current = snapshot?.body.placement;
  const saved = current?.kind === "pinned" ? current.executionHostId : current?.kind;
  const choices = snapshot?.body.bindings.filter((binding) => binding.grantRevision && binding.state !== "sourceChanged") ?? [];
  const pinned = current?.kind === "pinned" ? current.executionHostId : null;
  return <section className="mb-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]">
    <h3 className="mb-3 font-semibold">{t("title")}</h3>
    {snapshot ? <>
      <div className="flex flex-wrap items-end gap-3">
        <SelectField size="sm" label={t("defaultPlacement")} value={selection ?? saved} disabled={busy}
          onChange={setSelection} options={[
            { value: "inherit", label: t("inherit") }, { value: "anyEligible", label: t("automatic") },
            ...choices.map((binding) => ({ value: binding.hostId, label: binding.displayName })),
            ...(pinned && !choices.some(({ hostId }) => hostId === pinned) ? [{ value: pinned, label: pinned }] : []),
          ]} />
        <Button type="button" size="sm" disabled={busy || !selection || selection === saved} onClick={() => {
          if (!selection) return;
          void mutate({ kind: "setPolicy", placement: selection === "inherit" || selection === "anyEligible"
            ? { kind: selection } : { kind: "pinned", executionHostId: selection } });
        }}>{t("save")}</Button>
      </div>
      {snapshot.body.bindings.length ? <ul className="mt-4 divide-y divide-line">
        {snapshot.body.bindings.map((binding) => <li key={binding.hostId} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div>
            <strong>{binding.displayName}</strong>
            <p className="text-sm text-mute">{t(`state.${binding.state}`)}</p>
            {binding.defaultRunnerReadiness ? <p className="text-sm text-mute">{t(`readiness.${binding.defaultRunnerReadiness}`)}</p> : null}
          </div>
          <div className="flex gap-2">
            {binding.state === "offered" || binding.state === "sourceChanged" ? <Button type="button" size="sm" disabled={busy}
              onClick={() => void mutate({ kind: "approveBinding", binding: {
                hostId: binding.hostId, repositoryId: binding.repositoryId, sourceRevision: binding.sourceRevision,
                ...(binding.offerId ? { offerId: binding.offerId } : {}),
              } })}>{t(binding.state === "sourceChanged" ? "approveNewSource" : "approve")}</Button> : null}
            {binding.grantRevision ? <Button type="button" size="sm" disabled={busy} onClick={() => void mutate({
              kind: "removeBinding", hostId: binding.hostId, grantRevision: binding.grantRevision,
            })}>{t("remove")}</Button> : null}
          </div>
        </li>)}
      </ul> : <p className="mt-3 text-sm text-mute">{t("empty")}</p>}
    </> : null}
    {error ? <p className="mt-2 text-sm text-danger" role="alert">{t(error)}</p> : null}
  </section>;
}
