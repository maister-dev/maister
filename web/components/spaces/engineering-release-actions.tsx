"use client";

import type { ReactElement } from "react";

import { Button } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type Action = "hold" | "recheck" | "apply_next" | "reconcile";

export function EngineeringReleaseActions({
  releaseId,
  actions,
}: {
  releaseId: string;
  actions: Action[];
}): ReactElement {
  const t = useTranslations("spaces");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<{ action: Action; key: string } | null>(null);
  async function send(action: Action): Promise<void> {
    if (busy) return;
    if (request.current?.action !== action)
      request.current = { action, key: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/release-sets/${releaseId}/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": request.current.key,
        },
        body: JSON.stringify({ action }),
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
            onPress={() => void send(action)}
            size="sm"
            type="button"
            variant={
              action === "apply_next" || action === "reconcile"
                ? "primary"
                : "ghost"
            }
          >
            {t(`release.action.${action}`)}
          </Button>
        ))}
      </div>
      {error ? (
        <p role="alert" className="m-0 text-sm text-danger">
          {t(error)}
        </p>
      ) : null}
    </div>
  );
}
