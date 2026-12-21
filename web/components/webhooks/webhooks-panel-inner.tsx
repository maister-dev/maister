"use client";

import type { PingOutcome } from "@/components/webhooks/deliveries-drawer";
import type {
  SubscriptionModalValue,
  WebhookMethod,
} from "@/components/webhooks/subscription-modal";
import type {
  DeliveryDto,
  WebhookSubscriptionDto,
} from "@/lib/webhooks/subscriptions";
import type { ReactElement } from "react";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { AddButton } from "@/components/settings/add-button";
import { DeliveriesDrawer } from "@/components/webhooks/deliveries-drawer";
import { SubscriptionModal } from "@/components/webhooks/subscription-modal";
import { SubscriptionsTable } from "@/components/webhooks/subscriptions-table";
import { readApiError } from "@/lib/api-error";

export interface WebhooksPanelInnerProps {
  // Scope API base WITHOUT a trailing slash, e.g. `/api/admin/webhooks` or
  // `/api/projects/<slug>/webhooks`. Every CRUD/ping/deliveries/replay call is
  // derived from this — that single value is what makes the panel scope-agnostic.
  apiBase: string;
  canWrite: boolean;
  // Present ONLY for the platform scope. When set, the global kill-switch is
  // rendered and wired to GET/PATCH `{enabled}` on this endpoint. The project
  // scope passes it undefined → no switch.
  settingsApiBase?: string;
}

// Map the DTO row → the modal's edit value. A secret VALUE is never present on
// the DTO (only the env:NAME reference), so the modal can only ever see refs.
function toModalValue(sub: WebhookSubscriptionDto): SubscriptionModalValue {
  return {
    name: sub.name,
    url: sub.url,
    method: sub.method as WebhookMethod,
    headers: sub.headers,
    event_types: sub.event_types,
    signing_secret_ref: sub.signing_secret_ref,
    secondary_signing_secret_ref: sub.secondary_signing_secret_ref,
    enabled: sub.enabled,
  };
}

export function WebhooksPanelInner({
  apiBase,
  canWrite,
  settingsApiBase,
}: WebhooksPanelInnerProps): ReactElement {
  const t = useTranslations("webhooks");
  const tApiErrors = useTranslations("apiErrors");

  const [subscriptions, setSubscriptions] = useState<WebhookSubscriptionDto[]>(
    [],
  );
  const [error, setError] = useState<string | null>(null);

  const [modalMode, setModalMode] = useState<"create" | "edit" | null>(null);
  const [editing, setEditing] = useState<WebhookSubscriptionDto | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [deliveriesFor, setDeliveriesFor] =
    useState<WebhookSubscriptionDto | null>(null);
  const [deliveries, setDeliveries] = useState<DeliveryDto[]>([]);
  const [pingResult, setPingResult] = useState<PingOutcome | null>(null);

  const [globalEnabled, setGlobalEnabled] = useState<boolean | null>(null);
  const [globalBusy, setGlobalBusy] = useState(false);

  const activeSubIdRef = useRef<string | null>(null);
  const deliveriesAbortRef = useRef<AbortController | null>(null);
  const pingAbortRef = useRef<AbortController | null>(null);
  const togglingIdsRef = useRef<Set<string>>(new Set());
  const pingingIdsRef = useRef<Set<string>>(new Set());
  const replayingIdsRef = useRef<Set<string>>(new Set());

  useEffect(
    () => () => {
      activeSubIdRef.current = null;
      deliveriesAbortRef.current?.abort();
      pingAbortRef.current?.abort();
    },
    [],
  );

  const refresh = useCallback(
    (): Promise<void> =>
      Promise.resolve()
        .then(async () => {
          const res = await fetch(apiBase, { cache: "no-store" });

          if (!res.ok) {
            setError(t("loadError"));

            return;
          }

          const body = (await res.json()) as {
            subscriptions: WebhookSubscriptionDto[];
          };

          setSubscriptions(body.subscriptions);
          setError(null);
        })
        .catch(() => {
          setError(t("loadError"));
        }),
    [apiBase, t],
  );

  const loadSettings = useCallback(
    (): Promise<void> =>
      Promise.resolve()
        .then(async () => {
          if (!settingsApiBase) return;

          const res = await fetch(settingsApiBase, { cache: "no-store" });

          if (!res.ok) return;

          const body = (await res.json()) as { enabled: boolean };

          setGlobalEnabled(body.enabled);
        })
        .catch(() => {
          // Kill-switch read is best-effort; the table still renders without it.
        }),
    [settingsApiBase],
  );

  useEffect(() => {
    void refresh();
    void loadSettings();
  }, [refresh, loadSettings]);

  async function submit(value: SubscriptionModalValue): Promise<void> {
    if (submitting) return;
    setSubmitting(true);
    setModalError(null);
    try {
      const isCreate = modalMode === "create";
      const url = isCreate ? apiBase : `${apiBase}/${editing?.id ?? ""}`;
      const res = await fetch(url, {
        method: isCreate ? "POST" : "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });

      if (!res.ok) {
        setModalError(await readApiError(res, tApiErrors));

        return;
      }

      setModalMode(null);
      setEditing(null);
      setModalError(null);
      setError(null);
      await refresh();
    } catch {
      setModalError(t("actionFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  async function loadDeliveries(sub: WebhookSubscriptionDto): Promise<void> {
    deliveriesAbortRef.current?.abort();
    const controller = new AbortController();

    deliveriesAbortRef.current = controller;

    try {
      const res = await fetch(`${apiBase}/${sub.id}/deliveries`, {
        cache: "no-store",
        signal: controller.signal,
      });

      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }

      if (!res.ok) {
        setDeliveries([]);
        setError(await readApiError(res, tApiErrors));

        return;
      }

      const body = (await res.json()) as { deliveries: DeliveryDto[] };

      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }

      setDeliveries(body.deliveries);
    } catch {
      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }
      setDeliveries([]);
      setError(t("actionFailed"));
    }
  }

  async function ping(sub: WebhookSubscriptionDto): Promise<void> {
    if (pingingIdsRef.current.has(sub.id)) return;
    pingingIdsRef.current.add(sub.id);
    activeSubIdRef.current = sub.id;
    setDeliveriesFor(sub);
    setDeliveries([]);
    setPingResult(null);
    setError(null);

    pingAbortRef.current?.abort();
    const controller = new AbortController();

    pingAbortRef.current = controller;

    try {
      await loadDeliveries(sub);

      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }

      const res = await fetch(`${apiBase}/${sub.id}/ping`, {
        method: "POST",
        signal: controller.signal,
      });

      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }

      if (!res.ok) {
        setPingResult({ ok: false });
        setError(await readApiError(res, tApiErrors));

        return;
      }

      const body = (await res.json()) as { ok: boolean; httpStatus?: number };

      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }

      setPingResult({ ok: body.ok, httpStatus: body.httpStatus });
    } catch {
      if (controller.signal.aborted || activeSubIdRef.current !== sub.id) {
        return;
      }
      setPingResult({ ok: false });
      setError(t("actionFailed"));
    } finally {
      pingingIdsRef.current.delete(sub.id);
    }
  }

  async function toggleEnabled(sub: WebhookSubscriptionDto): Promise<void> {
    if (togglingIdsRef.current.has(sub.id)) return;
    togglingIdsRef.current.add(sub.id);

    try {
      const res = await fetch(`${apiBase}/${sub.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !sub.enabled }),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setError(null);
      await refresh();
    } catch {
      setError(t("actionFailed"));
    } finally {
      togglingIdsRef.current.delete(sub.id);
    }
  }

  function showDeliveries(sub: WebhookSubscriptionDto): void {
    activeSubIdRef.current = sub.id;
    pingAbortRef.current?.abort();
    setDeliveriesFor(sub);
    setDeliveries([]);
    setPingResult(null);
    void loadDeliveries(sub);
  }

  async function replay(deliveryId: string): Promise<void> {
    const sub = deliveriesFor;

    if (!sub || replayingIdsRef.current.has(deliveryId)) return;
    replayingIdsRef.current.add(deliveryId);

    try {
      const res = await fetch(
        `${apiBase}/${sub.id}/deliveries/${deliveryId}/replay`,
        { method: "POST" },
      );

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setError(null);
      if (activeSubIdRef.current === sub.id) {
        await loadDeliveries(sub);
      }
    } catch {
      setError(t("actionFailed"));
    } finally {
      replayingIdsRef.current.delete(deliveryId);
    }
  }

  async function toggleGlobal(): Promise<void> {
    if (!settingsApiBase || globalEnabled === null || globalBusy) return;

    const next = !globalEnabled;

    setGlobalBusy(true);
    try {
      const res = await fetch(settingsApiBase, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setGlobalEnabled(next);
      setError(null);
    } catch {
      setError(t("actionFailed"));
    } finally {
      setGlobalBusy(false);
    }
  }

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-4">
        <h2 className="m-0 font-sans text-base font-bold tracking-[-0.01em] text-ink">
          {t("sectionTitle")}
        </h2>
        <div className="flex items-center gap-3">
          <span className="font-mono text-[10.5px] tracking-[0.02em] text-mute">
            {t("count", { count: subscriptions.length })}
          </span>
          {canWrite ? (
            <AddButton
              label={t("add")}
              onClick={() => {
                setEditing(null);
                setModalError(null);
                setModalMode("create");
              }}
            />
          ) : null}
        </div>
      </div>

      {settingsApiBase && globalEnabled !== null ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-4 py-3">
          <div className="flex flex-col gap-0.5">
            <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
              {t("globalToggleLabel")}
            </span>
            <span className="text-[11.5px] leading-[1.4] text-mute">
              {t("globalToggleHint")}
            </span>
          </div>
          <Button
            aria-pressed={globalEnabled}
            disabled={globalBusy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void toggleGlobal()}
          >
            {globalEnabled ? t("globalOn") : t("globalOff")}
          </Button>
        </div>
      ) : null}

      {error ? (
        <div
          aria-live="assertive"
          className="mb-4 rounded-lg border border-[color-mix(in_oklab,var(--danger)_35%,var(--line))] bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
          role="alert"
        >
          {error}
        </div>
      ) : null}

      <SubscriptionsTable
        canWrite={canWrite}
        subscriptions={subscriptions}
        onEdit={(sub) => {
          setEditing(sub);
          setModalError(null);
          setModalMode("edit");
        }}
        onPing={(sub) => void ping(sub)}
        onShowDeliveries={showDeliveries}
        onToggleEnabled={(sub) => void toggleEnabled(sub)}
      />

      {modalMode ? (
        <SubscriptionModal
          key={editing?.id ?? "create"}
          open
          busy={submitting}
          error={modalError}
          initial={editing ? toModalValue(editing) : undefined}
          mode={modalMode}
          onClose={() => {
            if (submitting) return;
            setModalMode(null);
            setEditing(null);
            setModalError(null);
          }}
          onSubmit={(value) => void submit(value)}
        />
      ) : null}

      {deliveriesFor ? (
        <DeliveriesDrawer
          canWrite={canWrite}
          deliveries={deliveries}
          pingResult={pingResult}
          onClose={() => {
            activeSubIdRef.current = null;
            deliveriesAbortRef.current?.abort();
            pingAbortRef.current?.abort();
            setDeliveriesFor(null);
            setDeliveries([]);
            setPingResult(null);
          }}
          onReplay={(deliveryId) => void replay(deliveryId)}
        />
      ) : null}
    </section>
  );
}
