"use client";

import type { ReactElement } from "react";
import type {
  AdminCompanyHostGrantRow,
  AdminCompanyHostGrantsSnapshot,
} from "@/lib/execution-host/admin-company-grants";

import { useEffect, useRef, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useOptionalFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { StatusChip } from "@/components/ui/status-chip";

const DEFAULT_HOST_NONE = "__none__";
let fallbackMutationCounter = 0;

function nextMutationId(prefix: string): string {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : String(++fallbackMutationCounter);

  return `${prefix}:${suffix}`;
}

export function ExecutionHostCompanyGrants({
  snapshot,
  initialCompanyId = null,
}: {
  snapshot: AdminCompanyHostGrantsSnapshot;
  initialCompanyId?: string | null;
}): ReactElement {
  const t = useTranslations("adminExecutionHost.companyGrants");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const feedback = useOptionalFeedback();

  const companies = snapshot.companies;
  const urlCompanyId = searchParams?.get("company") ?? initialCompanyId;
  const [selectedCompanyId, setSelectedCompanyId] = useState(() => {
    if (urlCompanyId && companies.some((c) => c.companyId === urlCompanyId)) {
      return urlCompanyId;
    }
    return companies[0]?.companyId ?? snapshot.companyId;
  });
  const selectedCompany =
    companies.find((entry) => entry.companyId === selectedCompanyId) ??
    companies[0];

  const [isRefreshing, startRefresh] = useTransition();
  const inFlightRef = useRef(false);
  const [busyHostId, setBusyHostId] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] =
    useState<AdminCompanyHostGrantRow | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const pendingFocusHostRef = useRef<string | null>(null);
  const pendingFocusPrefsRef = useRef(false);

  const [defaultHostValue, setDefaultHostValue] = useState<string>(
    () =>
      selectedCompany?.preferences.defaultExecutionHostId ?? DEFAULT_HOST_NONE,
  );
  const [autoPlacement, setAutoPlacement] = useState<boolean>(
    () => selectedCompany?.preferences.executionHostAutoPlacement ?? false,
  );
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [prefsStatus, setPrefsStatus] = useState<string | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const prefsSaveRef = useRef<HTMLButtonElement | null>(null);

  const isLocked = busyHostId !== null || prefsBusy || isRefreshing;

  const serverDefaultHost =
    selectedCompany?.preferences.defaultExecutionHostId ?? DEFAULT_HOST_NONE;
  const serverAutoPlacement =
    selectedCompany?.preferences.executionHostAutoPlacement ?? false;
  const serverPrefRevision =
    selectedCompany?.preferences.executionHostPreferenceRevision ?? 1;
  const serverPrefsKey = `${selectedCompany?.companyId ?? ""}:${serverPrefRevision}:${serverDefaultHost}:${serverAutoPlacement}`;
  const [syncedPrefsKey, setSyncedPrefsKey] = useState(serverPrefsKey);

  if (syncedPrefsKey !== serverPrefsKey) {
    setSyncedPrefsKey(serverPrefsKey);
    setDefaultHostValue(serverDefaultHost);
    setAutoPlacement(serverAutoPlacement);
  }

  useEffect(() => {
    if (isLocked) return;
    if (pendingFocusHostRef.current) {
      const targetId = pendingFocusHostRef.current;
      pendingFocusHostRef.current = null;
      requestAnimationFrame(() => {
        buttonRefs.current.get(targetId)?.focus();
      });
    } else if (pendingFocusPrefsRef.current) {
      pendingFocusPrefsRef.current = false;
      requestAnimationFrame(() => {
        prefsSaveRef.current?.focus();
      });
    }
  }, [isLocked]);

  function scheduleFocusHost(hostId: string): void {
    pendingFocusHostRef.current = hostId;
  }

  function scheduleFocusPrefs(): void {
    pendingFocusPrefsRef.current = true;
  }

  function triggerRefresh(): void {
    startRefresh(() => {
      router.refresh();
    });
  }

  async function mutateGrant(
    hostId: string,
    action: "grant" | "revoke",
    expectedRevision: number,
  ): Promise<void> {
    if (!selectedCompany || isLocked || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusyHostId(hostId);
    setStatusMessage(null);
    setErrorMessage(null);
    const mutationId = nextMutationId(
      `company-host-grant:${selectedCompany.companyId}:${hostId}:${action}:${expectedRevision}`,
    );
    try {
      const url = `/api/admin/execution-hosts/${encodeURIComponent(hostId)}/company-grants/${encodeURIComponent(selectedCompany.companyId)}`;
      const response =
        action === "grant"
          ? await fetch(url, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ expectedRevision }),
            })
          : await fetch(url, {
              method: "DELETE",
              headers: { "If-Match": `"${expectedRevision}"` },
            });

      if (!response.ok) {
        let reason: string | null = null;
        try {
          const body = (await response.json()) as {
            details?: { reason?: unknown };
          };
          if (typeof body?.details?.reason === "string") {
            reason = body.details.reason;
          }
        } catch {
          // Ignore non-JSON error payloads; map strictly by status below.
        }
        let message: string;
        if (reason === "company_host_offer_required") {
          message = t("offerRequired");
        } else if (response.status === 409) {
          message = t("conflict");
          triggerRefresh();
        } else if (response.status === 401 || response.status === 403) {
          message = t("refused");
        } else {
          message = t("failed");
        }
        setErrorMessage(message);
        feedback?.error({ message, mutationId });
        setPendingRevoke(null);
        scheduleFocusHost(hostId);
        return;
      }

      const message = action === "grant" ? t("granted") : t("revoked");
      setStatusMessage(message);
      feedback?.success({ message, mutationId });
      setPendingRevoke(null);
      scheduleFocusHost(hostId);
      triggerRefresh();
    } catch {
      const message = t("failed");
      setErrorMessage(message);
      feedback?.error({ message, mutationId });
      setPendingRevoke(null);
      scheduleFocusHost(hostId);
    } finally {
      inFlightRef.current = false;
      setBusyHostId(null);
    }
  }

  async function savePreferences(): Promise<void> {
    if (!selectedCompany || isLocked || inFlightRef.current) return;
    inFlightRef.current = true;
    setPrefsBusy(true);
    setPrefsStatus(null);
    setPrefsError(null);
    const mutationId = nextMutationId(
      `company-host-prefs:${selectedCompany.companyId}:${serverPrefRevision}`,
    );
    try {
      const response = await fetch(
        `/api/companies/${encodeURIComponent(selectedCompany.companyId)}/execution-host-preferences`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedRevision: serverPrefRevision,
            defaultExecutionHostId:
              defaultHostValue === DEFAULT_HOST_NONE ? null : defaultHostValue,
            executionHostAutoPlacement: autoPlacement,
          }),
        },
      );
      if (!response.ok) {
        let reason: string | null = null;
        try {
          const body = (await response.json()) as {
            details?: { reason?: unknown };
          };
          if (typeof body?.details?.reason === "string") {
            reason = body.details.reason;
          }
        } catch {
          // Ignore non-JSON error payloads; map strictly by status below.
        }
        const message =
          reason === "company_host_grant_required"
            ? t("preferencesHostGrantRequired")
            : response.status === 409
              ? t("preferencesConflict")
              : response.status === 401 || response.status === 403
                ? t("refused")
                : t("preferencesFailed");
        setPrefsError(message);
        feedback?.error({ message, mutationId });
        if (response.status === 409) triggerRefresh();
        scheduleFocusPrefs();
        return;
      }
      const message = t("preferencesSaved");
      setPrefsStatus(message);
      feedback?.success({ message, mutationId });
      scheduleFocusPrefs();
      triggerRefresh();
    } catch {
      const message = t("preferencesFailed");
      setPrefsError(message);
      feedback?.error({ message, mutationId });
      scheduleFocusPrefs();
    } finally {
      inFlightRef.current = false;
      setPrefsBusy(false);
    }
  }

  if (!selectedCompany) return <></>;

  const activeGrantedHosts = selectedCompany.hosts.filter(
    (row) => row.grantState === "active",
  );
  const defaultHostOptions = [
    { value: DEFAULT_HOST_NONE, label: t("defaultHostNone") },
    ...activeGrantedHosts.map((row) => ({
      value: row.hostId,
      label: row.displayName,
    })),
  ];
  if (
    defaultHostValue !== DEFAULT_HOST_NONE &&
    !activeGrantedHosts.some((row) => row.hostId === defaultHostValue)
  ) {
    defaultHostOptions.push({
      value: defaultHostValue,
      label: t("defaultHostUnavailable"),
    });
  }

  return (
    <section
      className="overflow-hidden rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]"
      data-testid="company-execution-host-grants"
    >
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div>
          <h2 className="m-0 text-[17px] font-semibold text-ink">
            {t("title")}
          </h2>
          <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
            {t("subtitle")}
          </p>
        </div>
        {companies.length > 1 ? (
          <SelectField
            disabled={isLocked}
            label={t("companySelector")}
            options={companies.map((entry) => ({
              value: entry.companyId,
              label: t("companyOption", { id: entry.companyId }),
            }))}
            value={selectedCompany.companyId}
            onChange={(nextId) => {
              setSelectedCompanyId(nextId);
              setStatusMessage(null);
              setErrorMessage(null);
              setPrefsStatus(null);
              setPrefsError(null);
              setPendingRevoke(null);
              if (pathname) {
                const params = new URLSearchParams(searchParams?.toString());
                params.set("company", nextId);
                router.replace(`${pathname}?${params.toString()}`, {
                  scroll: false,
                });
              }
            }}
          />
        ) : null}
      </header>
      <div className="px-5 py-4">
        {statusMessage ? (
          <p
            className="mb-3 text-sm text-good"
            data-testid="company-grants-status"
            role={feedback ? undefined : "status"}
          >
            {statusMessage}
          </p>
        ) : null}
        {errorMessage ? (
          <p
            className="mb-3 text-sm text-danger"
            data-testid="company-grants-error"
            role={feedback ? undefined : "alert"}
          >
            {errorMessage}
          </p>
        ) : null}
        {selectedCompany.hosts.length === 0 ? (
          <p className="text-sm text-mute">{t("empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs uppercase text-mute">
                  <th className="py-2 pr-4 font-semibold" scope="col">
                    {t("host")}
                  </th>
                  <th className="py-2 pr-4 font-semibold" scope="col">
                    {t("owner")}
                  </th>
                  <th className="py-2 pr-4 font-semibold" scope="col">
                    {t("status")}
                  </th>
                  <th className="py-2 text-right font-semibold" scope="col">
                    <span className="sr-only">{t("actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {selectedCompany.hosts.map((row) => {
                  const isBusy = busyHostId === row.hostId;
                  const isActive = row.grantState === "active";
                  const unofferedPersonal =
                    !isActive && row.isPersonal && !row.ownerOfferActive;
                  const ownerLabel = !row.isPersonal
                    ? t("ownerShared")
                    : row.ownerOfferActive
                      ? t("ownerPersonalOffered")
                      : t("ownerPersonalUnoffered");
                  const statusLabel = isActive
                    ? t("statusActive", { revision: row.grantRevision })
                    : row.grantState === "revoked"
                      ? t("statusRevoked", { revision: row.grantRevision })
                      : t("statusNone");

                  return (
                    <tr
                      key={row.hostId}
                      data-testid={`company-grant-row-${row.hostId}`}
                    >
                      <td className="py-3 pr-4 font-medium text-ink">
                        {row.displayName}
                      </td>
                      <td className="py-3 pr-4 text-xs text-mute">
                        {ownerLabel}
                      </td>
                      <td className="py-3 pr-4">
                        <StatusChip
                          size="sm"
                          tone={
                            isActive
                              ? "good"
                              : row.grantState === "revoked"
                                ? "attention"
                                : "muted"
                          }
                        >
                          {statusLabel}
                        </StatusChip>
                      </td>
                      <td className="py-3 text-right">
                        <Button
                          ref={(el) => {
                            buttonRefs.current.set(row.hostId, el);
                          }}
                          aria-label={`${isActive ? t("revoke") : t("grant")} · ${row.displayName}`}
                          data-testid={
                            isActive
                              ? `company-grant-revoke-${row.hostId}`
                              : `company-grant-authorize-${row.hostId}`
                          }
                          disabled={isLocked || unofferedPersonal}
                          isPending={isBusy}
                          size="sm"
                          type="button"
                          variant={isActive ? "danger-soft" : "secondary"}
                          onClick={() =>
                            isActive
                              ? setPendingRevoke(row)
                              : void mutateGrant(
                                  row.hostId,
                                  "grant",
                                  row.grantRevision,
                                )
                          }
                        >
                          {isActive ? t("revoke") : t("grant")}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div
          className="mt-5 border-t border-line pt-4"
          data-testid="company-execution-host-preferences"
        >
          <h3 className="m-0 text-sm font-semibold text-ink">
            {t("preferencesTitle")}
          </h3>
          <p className="mt-1 text-xs leading-[1.5] text-mute">
            {t("preferencesSubtitle")}
          </p>
          {prefsStatus ? (
            <p
              className="mt-2 text-sm text-good"
              data-testid="company-preferences-status"
              role={feedback ? undefined : "status"}
            >
              {prefsStatus}
            </p>
          ) : null}
          {prefsError ? (
            <p
              className="mt-2 text-sm text-danger"
              data-testid="company-preferences-error"
              role={feedback ? undefined : "alert"}
            >
              {prefsError}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-end gap-4">
            <div data-testid="company-default-host-field">
              <SelectField
                disabled={isLocked}
                label={t("defaultHostLabel")}
                options={defaultHostOptions}
                value={defaultHostValue}
                onChange={(nextValue) => {
                  setDefaultHostValue(nextValue);
                  if (nextValue !== DEFAULT_HOST_NONE) {
                    setAutoPlacement(false);
                  }
                  setPrefsStatus(null);
                  setPrefsError(null);
                }}
              />
            </div>
            <div className="pb-2">
              <CheckboxField
                isDisabled={isLocked}
                isSelected={autoPlacement}
                testId="company-auto-placement-toggle"
                onChange={(checked) => {
                  setAutoPlacement(checked);
                  if (checked) {
                    setDefaultHostValue(DEFAULT_HOST_NONE);
                  }
                  setPrefsStatus(null);
                  setPrefsError(null);
                }}
              >
                {t("autoPlacementLabel")}
              </CheckboxField>
            </div>
            <Button
              ref={prefsSaveRef}
              data-testid="company-preferences-save"
              disabled={isLocked}
              isPending={prefsBusy}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void savePreferences()}
            >
              {t("savePreferences")}
            </Button>
          </div>
        </div>
      </div>

      {pendingRevoke ? (
        <ConfirmDialog
          body={t("revokeConfirmBody", { host: pendingRevoke.displayName })}
          busy={isLocked}
          cancelLabel={t("cancel")}
          testId={`company-grant-revoke-dialog-${pendingRevoke.hostId}`}
          title={t("revokeConfirmTitle")}
          titleId={`company-grant-revoke-title-${pendingRevoke.hostId}`}
          onClose={() => {
            const targetId = pendingRevoke.hostId;
            setPendingRevoke(null);
            scheduleFocusHost(targetId);
          }}
        >
          <div className="flex justify-end gap-2">
            <Button
              data-testid="company-grant-revoke-cancel"
              disabled={isLocked}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                const targetId = pendingRevoke.hostId;
                setPendingRevoke(null);
                scheduleFocusHost(targetId);
              }}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="company-grant-revoke-confirm"
              disabled={isLocked}
              isPending={busyHostId === pendingRevoke.hostId}
              size="sm"
              type="button"
              variant="danger"
              onClick={() =>
                void mutateGrant(
                  pendingRevoke.hostId,
                  "revoke",
                  pendingRevoke.grantRevision,
                )
              }
            >
              {t("revokeConfirmAction")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
