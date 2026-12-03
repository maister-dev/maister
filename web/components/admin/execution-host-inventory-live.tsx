"use client";

import type { ReactElement, ReactNode } from "react";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

export function ExecutionHostInventoryLive({ children, initialRevision }: { children: ReactNode; initialRevision?: string }): ReactElement {
  const router = useRouter();
  const t = useTranslations("adminExecutionHost");
  const [authorized, setAuthorized] = useState(true);
  useEffect(() => {
    const source = new EventSource("/api/admin/execution-hosts/stream");
    let revision = initialRevision;
    source.onmessage = (event: MessageEvent<string>) => {
      const status = JSON.parse(event.data) as { type: string; reason?: string; revision?: string };
      if (status.type === "executionHostInventoryReset" && status.reason === "scope_changed") {
        setAuthorized(false);
        source.close();
        router.refresh();
      } else if (status.type === "executionHostInventoryChanged" && status.revision && status.revision !== revision) {
        router.refresh();
        revision = status.revision;
      }
    };
    return () => source.close();
  }, [initialRevision, router]);
  return authorized ? <>{children}</> : <p role="alert">{t("panelUnavailable")}</p>;
}
