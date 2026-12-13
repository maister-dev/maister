"use client";

import type { ReactElement } from "react";
import type { PersonalHostInventory } from "@/lib/execution-host/personal-inventory";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";

export function PersonalExecutionHosts({
  inventory,
  origin,
}: {
  inventory: PersonalHostInventory;
  origin: string | null;
}): ReactElement {
  const t = useTranslations("settings.personalExecutionHosts");
  const router = useRouter();
  const [host, setHost] = useState(inventory.hosts[0]?.id ?? "");
  const [refreshing, startTransition] = useTransition();
  const [withdrawRevision, setWithdrawRevision] = useState<string | null>(null);
  const refresh = () => startTransition(() => router.refresh());
  const [project, setProject] = useState("");
  const [busy, setBusy] = useState(false);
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
  const disabled = busy || refreshing;
  const webOrigin =
    origin?.startsWith("https://") && !new URL(origin).port ? origin : null;
  const firstHost = inventory.hosts[0]?.id ?? "";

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
    if (!selectedHost || !selectedProject || disabled) return;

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
    } catch {
      setResult("failed");
    } finally {
      refresh();
      setBusy(false);
    }
  }

  return (
    <section className="mb-5 rounded-[16px] border border-line bg-paper px-7 py-5">
      <h2 className="mb-2 text-sm font-semibold">{t("title")}</h2>
      <p className="mb-3 text-sm text-mute">
        {t(inventory.hosts.length ? "description" : "empty")}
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
        {selectedHost ? (
          <>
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
            {selectedProject &&
            withdrawing &&
            withdrawRevision === offer.revision ? (
              <ConfirmDeleteDialog
                body={t("withdrawConfirm", {
                  host: selectedHost.label,
                  project: selectedProject.name,
                })}
                busy={disabled}
                cancelLabel={t("cancel")}
                confirmLabel={t("withdraw")}
                error={null}
                testId="withdraw-execution-host"
                title={t("withdraw")}
                onClose={() => setWithdrawRevision(null)}
                onConfirm={() => {
                  setWithdrawRevision(null);
                  void change();
                }}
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
      {result ? (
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
