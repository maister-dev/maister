"use client";

import type { ReactElement } from "react";
import type { PersonalHostInventory } from "@/lib/execution-host/personal-inventory";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { useIsClient } from "@/lib/use-is-client";

export function PersonalExecutionHosts({
  inventory,
  origin,
  canSelfRegister = false,
  initialHostId = null,
  requestedHostMissing = false,
}: {
  inventory: PersonalHostInventory;
  origin: string | null;
  canSelfRegister?: boolean;
  initialHostId?: string | null;
  requestedHostMissing?: boolean;
}): ReactElement {
  const t = useTranslations("settings.personalExecutionHosts");
  const router = useRouter();
  const ready = useIsClient();
  const [host, setHost] = useState(
    () =>
      initialHostId ??
      (requestedHostMissing ? "" : (inventory.hosts[0]?.id ?? "")),
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const projectField = useRef<HTMLDivElement>(null);
  const [refreshing, startTransition] = useTransition();
  const [withdrawRevision, setWithdrawRevision] = useState<string | null>(null);
  const refresh = () => startTransition(() => router.refresh());
  const [project, setProject] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [result, setResult] = useState<
    "offered" | "withdrawn" | "failed" | null
  >(null);
  const projects = [...inventory.projects];

  for (const offer of inventory.offers) {
    if (
      offer.hostId === host &&
      !offer.withdrawn &&
      !projects.some(({ id }) => id === offer.projectId)
    )
      projects.push({
        id: offer.projectId,
        name: t("formerProject", { id: offer.projectId }),
      });
  }
  const offer = inventory.offers.find(
    ({ hostId, projectId }) => hostId === host && projectId === project,
  );
  const selectedHost = inventory.hosts.find(({ id }) => id === host);

  const selectedProject = projects.find(({ id }) => id === project);
  const withdrawing = offer && !offer.withdrawn;
  const disabled = !ready || busy || refreshing;
  const confirmingWithdrawal =
    withdrawing && withdrawRevision === offer.revision;
  const webOrigin =
    origin?.startsWith("https://") && !new URL(origin).port ? origin : null;
  const firstHost =
    requestedHostMissing || initialHostId ? "" : (inventory.hosts[0]?.id ?? "");

  useEffect(() => {
    if (!ready) return;
    if (requestedHostMissing) heading.current?.focus();
    else if (initialHostId) {
      const trigger =
        projectField.current?.querySelector<HTMLElement>("button");

      if (trigger) trigger.focus();
      else heading.current?.focus();
    }
  }, [initialHostId, ready, requestedHostMissing]);

  // A server refresh can remove the currently selected host or project.
  if (!selectedHost && host !== firstHost) {
    setHost(firstHost);
    setProject("");
    setResult(null);
    setWithdrawRevision(null);
  } else if (project && !selectedProject) {
    setProject("");
    setResult(null);
    setWithdrawRevision(null);
  }

  async function change(): Promise<void> {
    if (!selectedHost || !selectedProject || disabled || inFlight.current)
      return;

    inFlight.current = true;
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch(
        `/api/me/execution-hosts/${encodeURIComponent(host)}/offers/${encodeURIComponent(project)}`,
        {
          method: withdrawing ? "DELETE" : "PUT",
          headers: { "If-Match": `"${offer?.revision ?? "0"}"` },
        },
      );

      setResult(
        response.ok ? (withdrawing ? "withdrawn" : "offered") : "failed",
      );
      if (response.ok && withdrawing) setWithdrawRevision(null);
    } catch {
      setResult("failed");
    } finally {
      inFlight.current = false;
      refresh();
      setBusy(false);
    }
  }

  return (
    <section
      className="mb-5 rounded-[16px] border border-line bg-paper px-7 py-5"
      id="personal-execution-hosts"
    >
      <h2 ref={heading} className="mb-2 text-sm font-semibold" tabIndex={-1}>
        {t("title")}
      </h2>
      {requestedHostMissing && (
        <p className="mb-2 text-sm" role="status">
          {t("missingHost")}
        </p>
      )}
      <p className="mb-3 text-sm text-mute">
        {inventory.hosts.length ? (
          t("description")
        ) : canSelfRegister && webOrigin ? (
          <>
            {t("selfRegistration")}
            <code className="mt-2 block break-all">
              maister-supervisor start --web {webOrigin}
            </code>
          </>
        ) : (
          t("empty")
        )}
      </p>
      <ul className="mb-3 divide-y divide-line text-sm">
        {inventory.hosts.map((item) => (
          <li key={item.id} className="py-2">
            <strong>{item.label}</strong>{" "}
            {item.connected
              ? t("connection.connected")
              : webOrigin
                ? t("connection.disconnected", { origin: webOrigin })
                : t("disconnectedHelp")}
            <ul className="mt-1 text-mute">
              {inventory.offers
                .filter((entry) => entry.hostId === item.id && !entry.withdrawn)
                .map((entry) => {
                  const visible = inventory.projects.find(
                    ({ id }) => id === entry.projectId,
                  );

                  return (
                    <li key={entry.projectId}>
                      {visible ? (
                        <>
                          <strong>{visible.name}</strong> · {t(entry.approval)}
                        </>
                      ) : (
                        t("formerProject", { id: entry.projectId })
                      )}
                    </li>
                  );
                })}
            </ul>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-end gap-3">
        {inventory.hosts.length > 0 && (
          <SelectField
            disabled={disabled}
            label={t("host")}
            options={inventory.hosts.map(({ id, label }) => ({
              value: id,
              label,
            }))}
            value={host}
            onChange={(id) => {
              setHost(id);
              setProject("");
              setResult(null);
              setWithdrawRevision(null);
            }}
          />
        )}
        {selectedHost ? (
          <>
            <div ref={projectField}>
              <SelectField
                disabled={disabled}
                label={t("project")}
                options={projects.map(({ id, name }) => ({
                  value: id,
                  label: name,
                }))}
                value={project}
                onChange={(id) => {
                  setProject(id);
                  setResult(null);
                  setWithdrawRevision(null);
                }}
              />
            </div>
            <Button
              disabled={disabled || !selectedProject}
              variant={withdrawing ? "danger-soft" : "primary"}
              onClick={() =>
                withdrawing
                  ? setWithdrawRevision(offer.revision)
                  : void change()
              }
            >
              {t(withdrawing ? "withdraw" : "offer")}
            </Button>
            {selectedProject && confirmingWithdrawal ? (
              <ConfirmDeleteDialog
                body={t("withdrawConfirm", {
                  host: selectedHost.label,
                  project: selectedProject.name,
                })}
                busy={disabled}
                cancelLabel={t("cancel")}
                confirmLabel={t("withdraw")}
                error={result === "failed" ? t("failed") : null}
                testId="withdraw-execution-host"
                title={t("withdraw")}
                onClose={() => {
                  if (!inFlight.current) setWithdrawRevision(null);
                }}
                onConfirm={() => void change()}
              />
            ) : null}
          </>
        ) : null}
        <Button
          disabled={disabled}
          variant="secondary"
          onClick={() => {
            setResult(null);
            refresh();
          }}
        >
          {t(refreshing ? "refreshing" : "refresh")}
        </Button>
      </div>
      {result && !(result === "failed" && confirmingWithdrawal) ? (
        <p
          className="mt-2 text-sm"
          role={result === "failed" ? "alert" : "status"}
        >
          {t(result)}
        </p>
      ) : null}
    </section>
  );
}
