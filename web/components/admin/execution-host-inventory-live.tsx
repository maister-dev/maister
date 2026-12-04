"use client";

import type { ReactElement, ReactNode } from "react";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

export function ExecutionHostInventoryLive({ children, initialRevision }: { children: ReactNode; initialRevision?: string }): ReactElement {
  const router = useRouter();
  const t = useTranslations("adminExecutionHost");
  const [authorized, setAuthorized] = useState(true);
  const [disconnected, setDisconnected] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  useEffect(() => {
    const lifetime = new AbortController();
    let source: EventSource | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let revision = initialRevision;
    let hasOpened = false;
    let wasDisconnected = false;
    let pendingCheck: Promise<void> | null = null;
    const close = () => {
      lifetime.abort();
      source?.close();
      clearTimeout(reconnect);
    };
    const endAccess = () => {
      close();
      setAuthorized(false);
      router.refresh();
    };
    const opened = () => {
      if (hasOpened || wasDisconnected) router.refresh();
      hasOpened = true;
      wasDisconnected = false;
      setDisconnected(false);
    };
    const interrupted = () => {
      if (lifetime.signal.aborted) return;
      source?.close();
      clearTimeout(reconnect);
      reconnect = setTimeout(connect, 3_000);
      wasDisconnected = true;
      setDisconnected(true);
      if (pendingCheck) return;
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
      pendingCheck = fetch("/api/admin/execution-hosts?limit=1", { cache: "no-store", signal })
        .then(async (response) => {
          if (lifetime.signal.aborted) return;
          if (response.status === 401 || response.status === 403) endAccess();
          await response.body?.cancel();
        }).catch(() => {
          if (!lifetime.signal.aborted) setDisconnected(true);
        }).finally(() => { pendingCheck = null; });
    };
    const changed = (event: MessageEvent<string>) => {
      const status = JSON.parse(event.data) as { type: string; reason?: string; revision?: string };
      if (status.type === "executionHostInventoryReset") {
        if (status.reason === "scope_changed") endAccess();
        else router.refresh();
      } else if (status.type === "executionHostInventoryChanged" && status.revision && status.revision !== revision) {
        router.refresh();
        revision = status.revision;
      }
    };
    function connect() {
      if (lifetime.signal.aborted) return;
      source = new EventSource("/api/admin/execution-hosts/stream");
      source.onopen = opened;
      source.onerror = interrupted;
      source.onmessage = changed;
    }
    connect();
    return close;
  }, [initialRevision, router, connectionAttempt]);
  return authorized ? <>
    {disconnected ? <div className="flex items-center gap-2">
      <p role="status">{t("inventoryDisconnected")}</p>
      <Button type="button" size="sm" variant="secondary"
        onClick={() => setConnectionAttempt((current) => current + 1)}>{t("inventoryReconnect")}</Button>
    </div> : null}
    {children}
  </> : <p role="alert">{t("panelUnavailable")}</p>;
}
