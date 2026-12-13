"use client";

import type { ReactElement } from "react";
import type { PersonalHostInventory } from "@/lib/execution-host/personal-inventory";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";

export function PersonalExecutionHosts({
  inventory,
}: {
  inventory: PersonalHostInventory;
}): ReactElement | null {
  const t = useTranslations("settings.personalExecutionHosts");
  const router = useRouter();
  const [host, setHost] = useState(inventory.hosts[0]?.id ?? "");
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

  if (!inventory.hosts.length) return null;

  async function change(): Promise<void> {
    if (!host || !project) return;
    const withdraw = offer && !offer.withdrawn;

    setBusy(true);
    setResult(null);
    try {
      const response = await fetch(
        `/api/me/execution-hosts/${encodeURIComponent(host)}/offers/${encodeURIComponent(project)}`,
        {
          method: withdraw ? "DELETE" : "PUT",
          headers: { "If-Match": `"${offer?.revision ?? "0"}"` },
        },
      );

      setResult(response.ok ? (withdraw ? "withdrawn" : "offered") : "failed");
    } catch {
      setResult("failed");
    } finally {
      router.refresh();
      setBusy(false);
    }
  }

  return (
    <section className="mb-5 rounded-[16px] border border-line bg-paper px-7 py-5">
      <h2 className="mb-2 text-sm font-semibold">{t("title")}</h2>
      <p className="mb-3 text-sm text-mute">{t("description")}</p>
      <div className="flex flex-wrap items-end gap-3">
        <SelectField
          disabled={busy}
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
          }}
        />
        <SelectField
          disabled={busy}
          label={t("project")}
          options={projects.map(({ id, name }) => ({ value: id, label: name }))}
          value={project}
          onChange={(id) => {
            setProject(id);
            setResult(null);
          }}
        />
        <Button
          disabled={busy || !host || !project}
          type="button"
          onClick={() => void change()}
        >
          {t(offer && !offer.withdrawn ? "withdraw" : "offer")}
        </Button>
        <Button
          disabled={busy}
          type="button"
          variant="secondary"
          onClick={() => {
            setResult(null);
            router.refresh();
          }}
        >
          {t("refresh")}
        </Button>
      </div>
      {selectedHost ? (
        <p className="mt-2 text-sm text-mute">
          {t(
            `connection.${selectedHost.connected ? "connected" : "disconnected"}`,
          )}
        </p>
      ) : null}
      {offer &&
      !offer.withdrawn &&
      inventory.projects.some(({ id }) => id === project) ? (
        <p className="mt-2 text-sm text-mute">{t(offer.approval)}</p>
      ) : null}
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
