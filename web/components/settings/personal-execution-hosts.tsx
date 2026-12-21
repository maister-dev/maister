"use client";

import type { ReactElement } from "react";
import type { PersonalHostInventory } from "@/lib/execution-host/personal-inventory";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { useOptionalFeedback } from "@/components/feedback/feedback-provider";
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
  const feedback = useOptionalFeedback();
  const ready = useIsClient();
  const [host, setHost] = useState(
    () =>
      initialHostId ??
      (requestedHostMissing ? "" : (inventory.hosts[0]?.id ?? "")),
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const projectField = useRef<HTMLDivElement>(null);
  const companyActionButton = useRef<HTMLButtonElement>(null);
  const [refreshing, startTransition] = useTransition();
  const [withdrawRevision, setWithdrawRevision] = useState<string | null>(null);
  const [companyWithdrawRevision, setCompanyWithdrawRevision] = useState<
    string | null
  >(null);
  const pendingFocusCompanyRef = useRef(false);
  const refresh = () => startTransition(() => router.refresh());
  const [project, setProject] = useState("");
  const [companyId, setCompanyId] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [result, setResult] = useState<
    | "offered"
    | "withdrawn"
    | "companyOffered"
    | "companyWithdrawn"
    | "companyOfferConflict"
    | "companyOfferRefused"
    | "failed"
    | null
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
  const companyOffers = inventory.companyOffers ?? [];
  const companies = (inventory.companies ?? []).map(({ id }) => ({
    id,
    label: t("companyDefaultName", { id }),
  }));

  for (const coOffer of companyOffers) {
    if (
      coOffer.hostId === host &&
      !coOffer.withdrawn &&
      !companies.some(({ id }) => id === coOffer.companyId)
    ) {
      companies.push({
        id: coOffer.companyId,
        label: t("companyDefaultName", { id: coOffer.companyId }),
      });
    }
  }
  const offer = inventory.offers.find(
    ({ hostId, projectId }) => hostId === host && projectId === project,
  );
  const companyOffer = companyOffers.find(
    ({ hostId, companyId: entryCompanyId }) =>
      hostId === host && entryCompanyId === companyId,
  );
  const selectedHost = inventory.hosts.find(({ id }) => id === host);

  const selectedProject = projects.find(({ id }) => id === project);
  const selectedCompany = companies.find(({ id }) => id === companyId);
  const withdrawing = offer && !offer.withdrawn;
  const withdrawingCompany = companyOffer && !companyOffer.withdrawn;
  const disabled = !ready || busy || refreshing;
  const confirmingWithdrawal =
    withdrawing && withdrawRevision === offer.revision;
  const confirmingCompanyWithdrawal =
    withdrawingCompany && companyWithdrawRevision === companyOffer.revision;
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

  useEffect(() => {
    if (!disabled && pendingFocusCompanyRef.current) {
      pendingFocusCompanyRef.current = false;
      requestAnimationFrame(() => companyActionButton.current?.focus());
    }
  }, [disabled]);

  // A server refresh can remove the currently selected host, project, or company.
  if (!selectedHost && host !== firstHost) {
    setHost(firstHost);
    setProject("");
    setCompanyId("");
    setResult(null);
    setWithdrawRevision(null);
    setCompanyWithdrawRevision(null);
  } else if (project && !selectedProject) {
    setProject("");
    setResult(null);
    setWithdrawRevision(null);
  } else if (companyId && !selectedCompany) {
    setCompanyId("");
    setResult(null);
    setCompanyWithdrawRevision(null);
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

  async function changeCompanyOffer(): Promise<void> {
    if (!selectedHost || !selectedCompany || disabled || inFlight.current)
      return;

    inFlight.current = true;
    setBusy(true);
    setResult(null);
    const expectedRevision = Number(companyOffer?.revision ?? "0");
    const mutationId = `personal-company-offer:${host}:${companyId}:${withdrawingCompany ? "withdraw" : "offer"}:${expectedRevision}:${Date.now()}`;
    try {
      const url = `/api/execution-hosts/${encodeURIComponent(host)}/company-offers/${encodeURIComponent(companyId)}`;
      const response = withdrawingCompany
        ? await fetch(url, {
            method: "DELETE",
            headers: { "If-Match": `"${expectedRevision}"` },
          })
        : await fetch(url, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ expectedRevision }),
          });

      if (response.ok) {
        const nextResult = withdrawingCompany
          ? "companyWithdrawn"
          : "companyOffered";
        setResult(nextResult);
        feedback?.success({ message: t(nextResult), mutationId });
        if (withdrawingCompany) setCompanyWithdrawRevision(null);
      } else {
        const nextResult =
          response.status === 409
            ? "companyOfferConflict"
            : response.status === 401 || response.status === 403
              ? "companyOfferRefused"
              : "failed";
        setResult(nextResult);
        feedback?.error({ message: t(nextResult), mutationId });
      }
    } catch {
      setResult("failed");
      feedback?.error({ message: t("failed"), mutationId });
    } finally {
      inFlight.current = false;
      pendingFocusCompanyRef.current = true;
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
              {companyOffers
                .filter((entry) => entry.hostId === item.id && !entry.withdrawn)
                .map((entry) => (
                  <li
                    key={`company:${entry.companyId}`}
                    className="break-all"
                    data-testid={`personal-company-offer-row-${item.id}-${entry.companyId}`}
                  >
                    <strong>
                      {t("companyDefaultName", { id: entry.companyId })}
                    </strong>{" "}
                    ·{" "}
                    {t(
                      entry.granted
                        ? "companyApproved"
                        : "companyAwaitingApproval",
                    )}
                  </li>
                ))}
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
              setCompanyId("");
              setResult(null);
              setWithdrawRevision(null);
              setCompanyWithdrawRevision(null);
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
      {selectedHost && companies.length > 0 ? (
        <div
          className="mt-4 flex flex-wrap items-end gap-3 border-t border-line pt-4"
          data-testid="personal-company-offers"
        >
          <div data-testid="personal-company-offer-select">
            <SelectField
              disabled={disabled}
              label={t("company")}
              options={companies.map(({ id, label }) => ({
                value: id,
                label,
              }))}
              value={companyId}
              onChange={(id) => {
                setCompanyId(id);
                setResult(null);
                setCompanyWithdrawRevision(null);
              }}
            />
          </div>
          <Button
            ref={companyActionButton}
            data-testid="personal-company-offer-action"
            disabled={disabled || !selectedCompany}
            isPending={busy}
            variant={withdrawingCompany ? "danger-soft" : "primary"}
            onClick={() =>
              withdrawingCompany
                ? setCompanyWithdrawRevision(companyOffer.revision)
                : void changeCompanyOffer()
            }
          >
            {t(withdrawingCompany ? "withdrawCompany" : "offerCompany")}
          </Button>
          {selectedCompany && confirmingCompanyWithdrawal ? (
            <ConfirmDeleteDialog
              body={t("withdrawCompanyConfirm", {
                host: selectedHost.label,
                company: selectedCompany.label,
              })}
              busy={disabled}
              cancelLabel={t("cancel")}
              confirmLabel={t("withdrawCompany")}
              error={
                result === "failed" ||
                result === "companyOfferConflict" ||
                result === "companyOfferRefused"
                  ? t(result)
                  : null
              }
              testId="withdraw-company-execution-host"
              title={t("withdrawCompany")}
              onClose={() => {
                if (!inFlight.current) {
                  setCompanyWithdrawRevision(null);
                  requestAnimationFrame(() =>
                    companyActionButton.current?.focus(),
                  );
                }
              }}
              onConfirm={() => void changeCompanyOffer()}
            />
          ) : null}
        </div>
      ) : null}
      {result &&
      !(
        (result === "failed" ||
          result === "companyOfferConflict" ||
          result === "companyOfferRefused") &&
        (confirmingWithdrawal || confirmingCompanyWithdrawal)
      ) ? (
        <p
          className="mt-2 text-sm"
          data-testid="personal-execution-hosts-result"
          role={
            feedback &&
            (result === "companyOffered" ||
              result === "companyWithdrawn" ||
              result === "companyOfferConflict" ||
              result === "companyOfferRefused")
              ? undefined
              : result === "failed" ||
                  result === "companyOfferConflict" ||
                  result === "companyOfferRefused"
                ? "alert"
                : "status"
          }
        >
          {t(result)}
        </p>
      ) : null}
    </section>
  );
}
