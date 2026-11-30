"use client";

import type { ReactElement } from "react";

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type Action = "hold" | "recheck" | "apply_next" | "reconcile" | "restore";

export function EngineeringReleaseActions({
  releaseId,
  actions,
  restore,
}: {
  releaseId: string;
  actions: Action[];
  restore?: { stepId: string; revision: number; targetRef: string };
}): ReactElement {
  const t = useTranslations("spaces");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<{ action: Action; key: string } | null>(null);

  async function send(action: Action): Promise<void> {
    if (busy || (action === "restore" && !restore)) return;
    if (request.current?.action !== action)
      request.current = { action, key: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      const recovery = action === "restore" ? restore : undefined;
      const endpoint = `/api/release-sets/${releaseId}`;
      const path = recovery ? `/steps/${recovery.stepId}/recover` : "/actions";
      const response = await fetch(`${endpoint}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": request.current.key,
          ...(recovery ? { "If-Match": String(recovery.revision) } : {}),
        },
        body: JSON.stringify(
          recovery
            ? { mode: "restore", targetRef: recovery.targetRef }
            : { action },
        ),
      });

      if (!response.ok) {
        setError((await readSpaceApiErrorKey(response)).key);

        return;
      }
      request.current = null;
      router.refresh();
    } catch {
      setError("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        {actions.map((action) => (
          <Button
            key={action}
            isDisabled={busy}
            size="sm"
            type="button"
            variant={
              action === "apply_next" || action === "reconcile"
                ? "primary"
                : "ghost"
            }
            onClick={() => void send(action)}
          >
            {t(`release.action.${action}`)}
          </Button>
        ))}
      </div>
      {error ? (
        <p className="m-0 text-sm text-danger" role="alert">
          {t(error)}
        </p>
      ) : null}
    </div>
  );
}
