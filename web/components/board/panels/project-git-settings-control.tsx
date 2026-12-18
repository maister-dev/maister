"use client";

import type { ReactElement } from "react";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { ManagedRemotesControl } from "@/components/board/panels/managed-remotes-control";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { ConfigPersistControl } from "@/components/projects/config-persist-control";
import { readApiError } from "@/lib/api-error";

export interface RemoteItem {
  name: string;
  url: string;
}

export interface SyncRunnerOption {
  id: string;
  label: string;
}

export interface ProjectGitSettingsControlProps {
  projectSlug: string;
  mainBranch: string;
  remotes: RemoteItem[];
  isRemoteProject?: boolean;
  remotesUnavailable?: boolean;
  remoteCommit?: string | null;
  savedOrigin?: string | null;
  exportRevision: string;
  actorUserId?: string;
  // ADR-141: branch-sync defaults + resolver-runner picker options.
  syncStrategyDefault: "rebase" | "merge";
  syncRunnerId: string | null;
  syncRunnerOptions: SyncRunnerOption[];
}

type Modal = null | { mode: "add" } | { mode: "manage"; remote: RemoteItem };

export function ProjectGitSettingsControl(
  props: ProjectGitSettingsControlProps,
): ReactElement {
  const t = useTranslations("projects");
  const tErr = useTranslations("apiErrors");
  const router = useRouter();
  const [isRefreshing, startTransition] = useTransition();
  const refresh = (): void => startTransition(() => router.refresh());

  const [modal, setModal] = useState<Modal>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ADR-141: branch-sync defaults form (own local state + save).
  const [syncStrategy, setSyncStrategy] = useState<"rebase" | "merge">(
    props.syncStrategyDefault,
  );
  const [syncRunner, setSyncRunner] = useState<string>(
    props.syncRunnerId ?? "",
  );
  const [syncSaving, setSyncSaving] = useState(false);
  const [syncSaved, setSyncSaved] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  async function saveSync(): Promise<void> {
    setSyncSaving(true);
    setSyncSaved(false);
    setSyncError(null);
    try {
      const res = await fetch(`/api/projects/${props.projectSlug}/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          syncStrategyDefault: syncStrategy,
          syncRunnerId: syncRunner === "" ? null : syncRunner,
        }),
      });

      if (!res.ok) {
        setSyncError(await readApiError(res, tErr));
        setSyncSaving(false);

        return;
      }
      setSyncSaved(true);
      setSyncSaving(false);
      refresh();
    } catch {
      setSyncError(t("git.error"));
      setSyncSaving(false);
    }
  }

  function openAdd(): void {
    setName("");
    setUrl("");
    setError(null);
    setModal({ mode: "add" });
  }

  function openManage(remote: RemoteItem): void {
    setName(remote.name);
    setUrl(remote.url);
    setError(null);
    setModal({ mode: "manage", remote });
  }

  // Returns the parsed body on success, or null on a handled error.
  async function callRemotes(
    method: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    setPending(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${props.projectSlug}/remotes`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        setError(await readApiError(res, tErr));
        setPending(false);

        return null;
      }
      const data = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      setPending(false);

      return data;
    } catch {
      setError(t("git.error"));
      setPending(false);

      return null;
    }
  }

  async function submitAdd(): Promise<void> {
    if ((await callRemotes("POST", { name, url })) !== null) {
      setModal(null);
      refresh();
    }
  }

  async function submitSetUrl(remote: RemoteItem): Promise<void> {
    if ((await callRemotes("PATCH", { name: remote.name, url })) !== null) {
      setModal(null);
      refresh();
    }
  }

  async function removeRemote(remote: RemoteItem): Promise<void> {
    if ((await callRemotes("DELETE", { name: remote.name })) !== null) {
      setConfirmingRemove(false);
      setModal(null);
      refresh();
    }
  }

  async function action(
    remote: RemoteItem,
    op: "push" | "fetch",
  ): Promise<void> {
    const data = await callRemotes("POST", {
      op,
      name: remote.name,
      ...(op === "push" ? { branch: props.mainBranch } : {}),
    });

    if (data === null) return;
    // A non-fatal advisory surfaces inline; the action itself succeeded (200).
    if (typeof data.warning === "string") {
      setError(data.warning);
    } else {
      setModal(null);
      refresh();
    }
  }

  return (
    <>
      <div
        className="mb-5 rounded-xl border border-line bg-paper p-[18px]"
        data-testid="branch-sync-settings"
      >
        <h3 className="m-0 mb-1 text-[13px] font-semibold tracking-[-0.005em] text-ink">
          {t("git.syncTitle")}
        </h3>
        <p className="mb-3 font-mono text-[10.5px] tracking-[0.02em] text-mute">
          {t("git.syncDesc")}
        </p>
        <div className="flex flex-wrap items-end gap-4">
          <SelectField
            label={t("git.syncStrategyLabel")}
            options={[
              { value: "rebase", label: t("git.syncStrategyRebase") },
              { value: "merge", label: t("git.syncStrategyMerge") },
            ]}
            size="sm"
            testId="branch-sync-strategy"
            value={syncStrategy}
            onChange={(nextValue) => {
              // The ✓ describes what was SAVED, so any edit retires it —
              // otherwise it sits there asserting that a now-dirty form is
              // persisted.
              setSyncSaved(false);
              setSyncStrategy(nextValue as "rebase" | "merge");
            }}
          />
          <SelectField
            label={t("git.syncRunnerLabel")}
            options={[
              { value: "", label: t("git.syncRunnerDefault") },
              ...props.syncRunnerOptions.map((opt) => ({
                value: opt.id,
                label: opt.label,
              })),
            ]}
            size="sm"
            testId="branch-sync-runner"
            value={syncRunner}
            onChange={(nextValue) => {
              setSyncSaved(false);
              setSyncRunner(nextValue);
            }}
          />
          <Button
            disabled={syncSaving}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void saveSync()}
          >
            {syncSaving ? t("git.pending") : t("git.save")}
          </Button>
          {syncSaved ? (
            <span
              className="text-[16px] text-good"
              data-testid="branch-sync-saved"
              role="status"
              title={t("git.syncSaved")}
            >
              ✓
            </span>
          ) : null}
        </div>
        {syncError ? (
          <p className="mt-2 text-[12px] text-danger" role="alert">
            {syncError}
          </p>
        ) : null}
      </div>

      <div
        className="mb-5 rounded-xl border border-line bg-paper p-[18px]"
        id="project-git"
      >
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <h3 className="m-0 text-[13px] font-semibold tracking-[-0.005em] text-ink">
              {t("git.remotesTitle")}
            </h3>
            <p className="mt-[3px] font-mono text-[10.5px] tracking-[0.02em] text-mute">
              {t("git.remotesDesc")}
            </p>
          </div>
          {!props.isRemoteProject ? (
            <Button
              disabled={props.remotesUnavailable}
              size="sm"
              type="button"
              variant="primary"
              onClick={openAdd}
            >
              <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {t("git.addRemote")}
            </Button>
          ) : null}
        </div>

        <ConfigPersistControl
          actorUserId={props.actorUserId ?? ""}
          exportRevision={props.exportRevision}
          slug={props.projectSlug}
        />

        {props.isRemoteProject || props.remotesUnavailable ? (
          <div className="space-y-2 text-sm text-ink-2">
            <div role="status" className="space-y-2">
              {props.remoteCommit ? (
                <p
                  className="break-all font-mono"
                  data-testid="remote-project-revision"
                  title={props.remoteCommit}
                >
                  {t("git.remoteCommit", {
                    branch: props.mainBranch,
                    commit: props.remoteCommit.slice(0, 12),
                  })}
                </p>
              ) : (
                <p>{t("git.unavailable")}</p>
              )}
              {props.savedOrigin ? (
                <p className="break-all font-mono">
                  {t("git.savedOrigin", { url: props.savedOrigin })}
                </p>
              ) : null}
              <Button
                aria-busy={isRefreshing}
                disabled={isRefreshing}
                size="sm"
                type="button"
                variant="secondary"
                onClick={refresh}
              >
                {props.remoteCommit ? t("git.refresh") : t("git.retry")}
              </Button>
            </div>
            {props.isRemoteProject ? (
              <ManagedRemotesControl projectSlug={props.projectSlug} />
            ) : null}
          </div>
        ) : props.remotes.length === 0 ? (
          <p className="font-mono text-[11.5px] text-mute">{t("git.empty")}</p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr className="bg-line/40 text-left text-mute">
                  <th className="px-3 py-2 font-semibold">
                    {t("git.colName")}
                  </th>
                  <th className="px-3 py-2 font-semibold">{t("git.colUrl")}</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {props.remotes.map((remote) => (
                  <tr key={remote.name} className="border-t border-line">
                    <td className="px-3 py-2 font-mono font-semibold text-ink">
                      {remote.name}
                    </td>
                    <td className="break-all px-3 py-2 font-mono text-ink-2">
                      {remote.url}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        size="sm"
                        type="button"
                        variant="secondary"
                        onClick={() => openManage(remote)}
                      >
                        {t("git.manage")}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!props.isRemoteProject && !props.remotesUnavailable && modal !== null ? (
          <ModalSurface
            isOpen
            bodyClassName="space-y-3"
            busy={pending}
            closeLabel={t("git.cancel")}
            footer={
              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                <div className="flex gap-2">
                  {modal.mode === "add" ? (
                    <Button
                      disabled={pending}
                      size="sm"
                      type="button"
                      variant="primary"
                      onClick={() => void submitAdd()}
                    >
                      {pending ? t("git.pending") : t("git.addRemote")}
                    </Button>
                  ) : (
                    <Button
                      disabled={pending}
                      size="sm"
                      type="button"
                      variant="primary"
                      onClick={() => void submitSetUrl(modal.remote)}
                    >
                      {pending ? t("git.pending") : t("git.save")}
                    </Button>
                  )}
                  <Button
                    disabled={pending}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={() => setModal(null)}
                  >
                    {t("git.cancel")}
                  </Button>
                </div>

                {modal.mode === "manage" ? (
                  <div className="flex gap-2">
                    <Button
                      disabled={pending}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => void action(modal.remote, "fetch")}
                    >
                      {t("git.fetch")}
                    </Button>
                    <Button
                      disabled={pending}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => void action(modal.remote, "push")}
                    >
                      {t("git.push")}
                    </Button>
                    <Button
                      disabled={pending}
                      size="sm"
                      type="button"
                      variant="danger-soft"
                      onClick={() => {
                        setError(null);
                        setConfirmingRemove(true);
                      }}
                    >
                      <TrashIcon aria-hidden className="h-3.5 w-3.5" />
                      {t("git.remove")}
                    </Button>
                  </div>
                ) : null}
              </div>
            }
            size="md"
            title={
              modal.mode === "add" ? t("git.addTitle") : t("git.manageTitle")
            }
            titleId="git-remote-modal-title"
            onClose={() => setModal(null)}
          >
            {modal.mode === "add" ? (
              <TextField
                // eslint-disable-next-line jsx-a11y-x/no-autofocus -- User-opened remote dialog.
                autoFocus
                disabled={pending}
                label={t("git.nameLabel")}
                placeholder="origin"
                size="sm"
                value={name}
                onChange={(nextValue) => setName(nextValue)}
              />
            ) : (
              <div className="mb-3 font-mono text-[12.5px] text-ink-2">
                {modal.remote.name}
              </div>
            )}

            <TextField
              autoFocus={modal.mode === "manage"}
              disabled={pending}
              label={t("git.urlLabel")}
              placeholder="git@github.com:org/app.git"
              size="sm"
              value={url}
              onChange={(nextValue) => setUrl(nextValue)}
            />

            {error && !confirmingRemove ? (
              <p className="mb-3 text-[12px] text-danger" role="alert">
                {error}
              </p>
            ) : null}
          </ModalSurface>
        ) : null}
        {confirmingRemove && modal?.mode === "manage" ? (
          <ConfirmDeleteDialog
            body={t("git.removeBody", { name: modal.remote.name })}
            busy={pending}
            cancelLabel={t("git.cancel")}
            confirmLabel={t("git.remove")}
            error={error}
            testId="project-remote-remove-confirm"
            title={t("git.removeTitle")}
            onClose={() => {
              setConfirmingRemove(false);
              setError(null);
            }}
            onConfirm={() => void removeRemote(modal.remote)}
          />
        ) : null}
      </div>
    </>
  );
}
