"use client";

import type { ReactElement } from "react";

import {
  ArrowPathIcon,
  PlusIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";
import { requestUuid } from "@/lib/scratch-runs/dialog";

type HostBindingOption = {
  hostId: string;
  displayName: string;
};

type ManagedPreview = {
  hostId: string;
  branch: string;
  sourceRevision: string;
  grantRevision: string;
  locatorDigest: string;
  checkoutGeneration: number;
  expectedHead: string;
};

type ManagedRemoteEntry = {
  name: string;
  host: string;
  locatorDigest: string;
};

type ManagedInspectionResult = {
  operationId: string;
  hostId: string;
  branch: string;
  sourceRevision: string;
  grantRevision: string;
  checkoutGeneration: number;
  remoteId: string;
  head: string;
  observed: string | null;
  clean: boolean;
  upstream: string | null;
  snapshot: string;
  remotes: ManagedRemoteEntry[];
};

type ProjectOperationStatus = {
  id: string;
  state: string;
  purpose: string;
  acceptedAt: string | null;
  completedAt: string | null;
  appliedAt: string | null;
  retiredAt: string | null;
  errorReason: string | null;
};

type ManagedModal =
  | null
  | { mode: "add" }
  | { mode: "replace"; remote: ManagedRemoteEntry }
  | { mode: "replaceSource" };

export function ManagedRemotesControl({
  projectSlug,
}: {
  projectSlug: string;
}): ReactElement {
  const t = useTranslations("projects");
  const tErr = useTranslations("apiErrors");

  const [hosts, setHosts] = useState<HostBindingOption[]>([]);
  const [hostsLoaded, setHostsLoaded] = useState(false);
  const [selectedHostId, setSelectedHostId] = useState("");
  const [inspectRemoteId, setInspectRemoteId] = useState("origin");
  const [preview, setPreview] = useState<ManagedPreview | null>(null);
  const [inspection, setInspection] = useState<ManagedInspectionResult | null>(
    null,
  );
  const [operation, setOperation] = useState<ProjectOperationStatus | null>(
    null,
  );
  const [manualOpId, setManualOpId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [modal, setModal] = useState<ManagedModal>(null);
  const [remoteName, setRemoteName] = useState("");
  const [remoteLocator, setRemoteLocator] = useState("");
  const [removingRemote, setRemovingRemote] =
    useState<ManagedRemoteEntry | null>(null);

  // Source replacement inputs (reviewed registration intent from /projects/new).
  const [intentId, setIntentId] = useState("");
  const [previewRevision, setPreviewRevision] = useState("1");
  const [previewDigest, setPreviewDigest] = useState("");

  useEffect(() => {
    const controller = new AbortController();

    void fetch(
      `/api/projects/${encodeURIComponent(projectSlug)}/settings/execution-host/v2`,
      { signal: controller.signal, cache: "no-store" },
    )
      .then(async (res) => {
        if (!res.ok) return;
        const payload = (await res.json()) as {
          bindings?: Array<{
            hostId: string;
            displayName: string;
            grantRevision?: string | null;
            state?: string;
          }>;
        };
        const active = (payload.bindings ?? [])
          .filter(
            (binding) =>
              Boolean(binding.grantRevision) &&
              binding.state !== "sourceChanged",
          )
          .map((binding) => ({
            hostId: binding.hostId,
            displayName: binding.displayName,
          }));

        if (!controller.signal.aborted) {
          setHosts(active);
          if (active.length === 1) {
            setSelectedHostId(active[0].hostId);
          }
          setHostsLoaded(true);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setHostsLoaded(true);
      });

    return () => controller.abort();
  }, [projectSlug]);

  async function loadInspectionResult(operationId: string): Promise<void> {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectSlug)}/remotes/managed?operationId=${encodeURIComponent(operationId)}`,
      { cache: "no-store" },
    );

    if (!res.ok) {
      setError(await readApiError(res, tErr));
      return;
    }
    const result = (await res.json()) as ManagedInspectionResult & {
      action?: string;
    };

    if ("remotes" in result && Array.isArray(result.remotes)) {
      setInspection(result);
    }
  }

  async function loadPreview(): Promise<ManagedPreview | null> {
    if (!selectedHostId) return null;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectSlug)}/remotes/managed?hostId=${encodeURIComponent(selectedHostId)}`,
        { cache: "no-store" },
      );

      if (!res.ok) {
        setError(await readApiError(res, tErr));
        return null;
      }
      const next = (await res.json()) as ManagedPreview;

      setPreview(next);
      return next;
    } catch {
      setError(t("git.error"));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function submitManagedDecision(
    body: Record<string, unknown>,
    method: "POST" | "PATCH" = "POST",
  ): Promise<ProjectOperationStatus | null> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectSlug)}/remotes/managed`,
        {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          cache: "no-store",
        },
      );

      if (!res.ok) {
        setError(await readApiError(res, tErr));
        return null;
      }
      const status = (await res.json()) as ProjectOperationStatus;

      setOperation(status);
      if (status.state === "succeeded" && status.purpose === "remote_mutation") {
        await loadInspectionResult(status.id);
      }
      return status;
    } catch {
      setError(t("git.error"));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function inspectOperation(
    operationId: string,
    method: "GET" | "POST",
  ): Promise<void> {
    const trimmed = operationId.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectSlug)}/settings/execution-host/v2/operations/${encodeURIComponent(trimmed)}`,
        { method, cache: "no-store" },
      );

      if (!res.ok) {
        setError(await readApiError(res, tErr));
        return;
      }
      const status = (await res.json()) as ProjectOperationStatus;

      setOperation(status);
      if (status.state === "succeeded" && status.purpose === "remote_mutation") {
        await loadInspectionResult(status.id);
      }
    } catch {
      setError(t("git.error"));
    } finally {
      setBusy(false);
    }
  }

  async function handleAcquire(): Promise<void> {
    const current = preview ?? (await loadPreview());
    if (!current) return;
    const status = await submitManagedDecision({
      hostId: current.hostId,
      decisionId: requestUuid(),
      grantRevision: current.grantRevision,
      sourceRevision: current.sourceRevision,
      branch: current.branch,
      checkoutGeneration: current.checkoutGeneration,
      change: {
        action: "acquire",
        expectedHead: current.expectedHead,
      },
    });
    if (status?.state === "succeeded") {
      await loadPreview();
    }
  }

  async function handleInspect(remoteId: string): Promise<void> {
    const current = await loadPreview();
    if (!current || current.checkoutGeneration <= 0) return;
    await submitManagedDecision({
      hostId: current.hostId,
      decisionId: requestUuid(),
      grantRevision: current.grantRevision,
      sourceRevision: current.sourceRevision,
      branch: current.branch,
      checkoutGeneration: current.checkoutGeneration,
      change: {
        action: "inspect",
        remoteId,
        expectedHead: current.expectedHead,
      },
    });
  }

  async function runReviewedMutation(
    change: Record<string, unknown>,
  ): Promise<boolean> {
    if (!inspection) return false;
    const status = await submitManagedDecision({
      hostId: inspection.hostId,
      decisionId: requestUuid(),
      grantRevision: inspection.grantRevision,
      sourceRevision: inspection.sourceRevision,
      branch: inspection.branch,
      checkoutGeneration: inspection.checkoutGeneration,
      reviewId: inspection.operationId,
      change,
    });
    return status !== null;
  }

  async function submitReplaceSource(): Promise<void> {
    if (!inspection) return;
    const rev = Number.parseInt(previewRevision, 10);
    if (!intentId.trim() || !Number.isInteger(rev) || rev <= 0 || !previewDigest.trim()) {
      setError(t("git.managed.replaceSourceInvalid"));
      return;
    }
    const status = await submitManagedDecision(
      {
        hostId: inspection.hostId,
        decisionId: requestUuid(),
        intentId: intentId.trim(),
        previewRevision: rev,
        previewDigest: previewDigest.trim(),
        reviewId: inspection.operationId,
        snapshot: inspection.snapshot,
        checkoutGeneration: inspection.checkoutGeneration,
        grantRevision: inspection.grantRevision,
        sourceRevision: inspection.sourceRevision,
      },
      "PATCH",
    );
    if (status !== null) {
      setModal(null);
      setInspection(null);
      setPreview(null);
    }
  }

  const canReplaceSource =
    inspection !== null &&
    inspection.remoteId === "origin" &&
    inspection.clean &&
    inspection.observed === inspection.head;

  return (
    <div
      className="mt-4 space-y-3 border-t border-line pt-4"
      data-testid="managed-remotes-control"
    >
      <div>
        <h4 className="m-0 text-[12.5px] font-semibold text-ink">
          {t("git.managed.title")}
        </h4>
        <p className="mt-0.5 text-[11.5px] text-mute">
          {t("git.managed.desc")}
        </p>
      </div>

      {hostsLoaded && hosts.length === 0 ? (
        <p className="font-mono text-[11.5px] text-mute" role="status">
          {t("git.managed.noHosts")}
        </p>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <SelectField
            disabled={busy}
            label={t("git.managed.hostLabel")}
            options={hosts.map((host) => ({
              value: host.hostId,
              label: host.displayName,
            }))}
            placeholder={t("git.managed.chooseHost")}
            size="sm"
            value={selectedHostId}
            onChange={(next) => {
              setSelectedHostId(next);
              setPreview(null);
              setInspection(null);
              setError(null);
            }}
          />
          <Button
            disabled={busy || !selectedHostId}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void loadPreview()}
          >
            {t("git.managed.checkSource")}
          </Button>
          {preview && preview.checkoutGeneration === 0 ? (
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void handleAcquire()}
            >
              {t("git.managed.acquire")}
            </Button>
          ) : null}
          {preview && preview.checkoutGeneration > 0 ? (
            <>
              <TextField
                disabled={busy}
                label={t("git.managed.remoteLabel")}
                size="sm"
                value={inspectRemoteId}
                onChange={setInspectRemoteId}
              />
              <Button
                disabled={busy || !inspectRemoteId.trim()}
                size="sm"
                type="button"
                variant="primary"
                onClick={() => void handleInspect(inspectRemoteId.trim())}
              >
                {t("git.managed.inspect")}
              </Button>
            </>
          ) : null}
        </div>
      )}

      {preview ? (
        <p className="font-mono text-[11px] text-mute" role="status">
          {t("git.managed.previewSummary", {
            branch: preview.branch,
            head: preview.expectedHead.slice(0, 12),
            generation: preview.checkoutGeneration,
          })}
        </p>
      ) : null}

      {inspection ? (
        <div className="space-y-3 rounded-lg border border-line bg-ivory/40 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] text-ink-2">
              {t("git.managed.inspectionSummary", {
                remote: inspection.remoteId,
                head: inspection.head.slice(0, 12),
                status: inspection.clean
                  ? t("git.managed.clean")
                  : t("git.managed.dirty"),
              })}
              {inspection.upstream ? ` · ${inspection.upstream}` : ""}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="primary"
                onClick={() => {
                  setRemoteName("");
                  setRemoteLocator("");
                  setError(null);
                  setModal({ mode: "add" });
                }}
              >
                <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                {t("git.addRemote")}
              </Button>
              {canReplaceSource ? (
                <Button
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setError(null);
                    setModal({ mode: "replaceSource" });
                  }}
                >
                  {t("git.managed.replaceSource")}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-line bg-paper">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="bg-line/40 text-left text-mute">
                  <th className="px-3 py-1.5 font-semibold">{t("git.colName")}</th>
                  <th className="px-3 py-1.5 font-semibold">{t("git.managed.colHost")}</th>
                  <th className="px-3 py-1.5" />
                </tr>
              </thead>
              <tbody>
                {inspection.remotes.map((remote) => {
                  const isInspected = remote.name === inspection.remoteId;
                  return (
                    <tr key={remote.name} className="border-t border-line">
                      <td className="px-3 py-1.5 font-mono font-semibold text-ink">
                        {remote.name}
                      </td>
                      <td className="break-all px-3 py-1.5 font-mono text-ink-2">
                        {remote.host}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        <div className="inline-flex flex-wrap justify-end gap-1.5">
                          {isInspected && inspection.observed ? (
                            <>
                              <Button
                                disabled={busy}
                                size="sm"
                                type="button"
                                variant="secondary"
                                onClick={() =>
                                  void runReviewedMutation({
                                    action: "fetch",
                                    remoteId: remote.name,
                                    snapshot: inspection.snapshot,
                                    expectedHead: inspection.observed,
                                  })
                                }
                              >
                                {t("git.fetch")}
                              </Button>
                              <Button
                                disabled={busy}
                                size="sm"
                                type="button"
                                variant="secondary"
                                onClick={() =>
                                  void runReviewedMutation({
                                    action: "pull",
                                    remoteId: remote.name,
                                    snapshot: inspection.snapshot,
                                    expectedHead: inspection.observed,
                                  })
                                }
                              >
                                {t("git.managed.pull")}
                              </Button>
                            </>
                          ) : null}
                          {isInspected ? (
                            <Button
                              disabled={busy}
                              size="sm"
                              type="button"
                              variant="secondary"
                              onClick={() =>
                                void runReviewedMutation({
                                  action: "push",
                                  remoteId: remote.name,
                                  snapshot: inspection.snapshot,
                                  expectedHead: inspection.observed,
                                })
                              }
                            >
                              {t("git.push")}
                            </Button>
                          ) : null}
                          {isInspected && inspection.observed ? (
                            <Button
                              disabled={busy}
                              size="sm"
                              type="button"
                              variant="secondary"
                              onClick={() =>
                                void runReviewedMutation({
                                  action: "upstream",
                                  remoteId: remote.name,
                                  snapshot: inspection.snapshot,
                                  expectedHead: inspection.observed,
                                  upstream: inspection.branch,
                                })
                              }
                            >
                              {t("git.managed.setUpstream")}
                            </Button>
                          ) : null}
                          {remote.name !== "origin" ? (
                            <>
                              <Button
                                disabled={busy}
                                size="sm"
                                type="button"
                                variant="secondary"
                                onClick={() => {
                                  setRemoteName(remote.name);
                                  setRemoteLocator("");
                                  setError(null);
                                  setModal({ mode: "replace", remote });
                                }}
                              >
                                {t("git.managed.replaceUrl")}
                              </Button>
                              <Button
                                disabled={busy}
                                size="sm"
                                type="button"
                                variant="danger-soft"
                                onClick={() => setRemovingRemote(remote)}
                              >
                                <TrashIcon
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0"
                                />
                                {t("git.remove")}
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {operation ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-[12px]"
          data-testid="managed-operation-status"
          role="status"
        >
          <div className="min-w-0 font-mono text-[11px] text-ink-2">
            <span>
              {t("git.managed.operationStatus", {
                purpose: operation.purpose,
                state: operation.state,
              })}
            </span>{" "}
            <code className="text-mute">{operation.id}</code>
            {operation.errorReason ? (
              <span className="ml-2 text-danger">{operation.errorReason}</span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void inspectOperation(operation.id, "GET")}
            >
              <ArrowPathIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {t("git.managed.checkOperation")}
            </Button>
            {operation.state !== "succeeded" ? (
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void inspectOperation(operation.id, "POST")}
              >
                {t("git.managed.retryOperation")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <details className="rounded-lg border border-line bg-paper px-3 py-2 text-[12px]">
        <summary className="cursor-pointer font-medium text-ink-2">
          {t("git.managed.lookupOperationTitle")}
        </summary>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <TextField
            disabled={busy}
            label={t("git.managed.operationIdLabel")}
            placeholder="00000000-0000-4000-8000-000000000000"
            size="sm"
            value={manualOpId}
            onChange={setManualOpId}
          />
          <Button
            disabled={busy || !manualOpId.trim()}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void inspectOperation(manualOpId, "GET")}
          >
            {t("git.managed.checkOperation")}
          </Button>
          <Button
            disabled={busy || !manualOpId.trim()}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void inspectOperation(manualOpId, "POST")}
          >
            {t("git.managed.retryOperation")}
          </Button>
        </div>
      </details>

      {error ? (
        <p className="text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      {modal && (modal.mode === "add" || modal.mode === "replace") && inspection ? (
        <ModalSurface
          isOpen
          bodyClassName="space-y-3"
          busy={busy}
          closeLabel={t("git.cancel")}
          footer={
            <div className="flex gap-2">
              <Button
                disabled={
                  busy ||
                  (modal.mode === "add" && !remoteName.trim()) ||
                  !remoteLocator.trim()
                }
                size="sm"
                type="button"
                variant="primary"
                onClick={() => {
                  const payload =
                    modal.mode === "add"
                      ? {
                          action: "add",
                          remoteId: remoteName.trim(),
                          snapshot: inspection.snapshot,
                          expectedHead: null,
                          locator: remoteLocator.trim(),
                        }
                      : {
                          action: "replace",
                          remoteId: modal.remote.name,
                          snapshot: inspection.snapshot,
                          expectedHead: inspection.head,
                          locator: remoteLocator.trim(),
                        };
                  void runReviewedMutation(payload).then((ok) => {
                    if (ok) setModal(null);
                  });
                }}
              >
                {busy
                  ? t("git.pending")
                  : modal.mode === "add"
                    ? t("git.addRemote")
                    : t("git.save")}
              </Button>
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => setModal(null)}
              >
                {t("git.cancel")}
              </Button>
            </div>
          }
          size="md"
          title={
            modal.mode === "add" ? t("git.addTitle") : t("git.manageTitle")
          }
          titleId="managed-remote-modal-title"
          onClose={() => setModal(null)}
        >
          {modal.mode === "add" ? (
            <TextField
              disabled={busy}
              label={t("git.nameLabel")}
              placeholder="upstream"
              size="sm"
              value={remoteName}
              onChange={setRemoteName}
            />
          ) : (
            <p className="font-mono text-[12px] text-ink-2">
              {modal.remote.name}
            </p>
          )}
          <TextField
            disabled={busy}
            label={t("git.urlLabel")}
            placeholder="git@example.com:team/repo.git"
            size="sm"
            value={remoteLocator}
            onChange={setRemoteLocator}
          />
        </ModalSurface>
      ) : null}

      {modal?.mode === "replaceSource" && inspection ? (
        <ModalSurface
          isOpen
          bodyClassName="space-y-3"
          busy={busy}
          closeLabel={t("git.cancel")}
          footer={
            <div className="flex gap-2">
              <Button
                disabled={
                  busy || !intentId.trim() || !previewDigest.trim()
                }
                size="sm"
                type="button"
                variant="primary"
                onClick={() => void submitReplaceSource()}
              >
                {busy ? t("git.pending") : t("git.managed.replaceSourceConfirm")}
              </Button>
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => setModal(null)}
              >
                {t("git.cancel")}
              </Button>
            </div>
          }
          size="md"
          title={t("git.managed.replaceSourceTitle")}
          titleId="managed-replace-source-title"
          onClose={() => setModal(null)}
        >
          <p className="text-[12px] text-mute">
            {t("git.managed.replaceSourceDesc")}
          </p>
          <TextField
            disabled={busy}
            label={t("git.managed.intentIdLabel")}
            size="sm"
            value={intentId}
            onChange={setIntentId}
          />
          <TextField
            disabled={busy}
            label={t("git.managed.previewRevisionLabel")}
            size="sm"
            value={previewRevision}
            onChange={setPreviewRevision}
          />
          <TextField
            disabled={busy}
            label={t("git.managed.previewDigestLabel")}
            size="sm"
            value={previewDigest}
            onChange={setPreviewDigest}
          />
        </ModalSurface>
      ) : null}

      {removingRemote && inspection ? (
        <ConfirmDeleteDialog
          body={t("git.removeBody", { name: removingRemote.name })}
          busy={busy}
          cancelLabel={t("git.cancel")}
          confirmLabel={t("git.remove")}
          error={error}
          testId="managed-remote-remove-confirm"
          title={t("git.removeTitle")}
          onClose={() => {
            setRemovingRemote(null);
            setError(null);
          }}
          onConfirm={() => {
            void runReviewedMutation({
              action: "remove",
              remoteId: removingRemote.name,
              snapshot: inspection.snapshot,
              expectedHead: inspection.head,
            }).then((ok) => {
              if (ok) setRemovingRemote(null);
            });
          }}
        />
      ) : null}
    </div>
  );
}
