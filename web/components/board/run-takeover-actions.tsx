"use client";

import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { CheckoutContext } from "@/components/runs/checkout-context";
import { readApiError } from "@/lib/api-error";
import { useIsClient } from "@/lib/use-is-client";

export interface RunTakeoverActionsProps {
  runId: string;
  // "claimable" → NeedsInput review node offering the takeover decision.
  // "working" → run is HumanWorking; show checkout context + Return.
  mode: "claimable" | "working";
  worktreePath: string | null;
  displayWorktreePath?: string;
  addressedCheckout?: Readonly<{ hostName: string; handle: string }>;
  branch: string;
  // Whether the current session user owns the active claim (gates Return).
  isOwner: boolean;
  canAct: boolean;
}

export function RunTakeoverActions({
  runId,
  mode,
  worktreePath,
  displayWorktreePath,
  addressedCheckout,
  branch,
  isOwner,
  canAct,
}: RunTakeoverActionsProps): ReactElement {
  const t = useTranslations("run");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const isClient = useIsClient();
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(path: "claim" | "return"): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(`/api/runs/${runId}/takeover/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      startTransition(() => router.refresh());
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  const disabled = !isClient || busy || pending || !canAct;

  if (mode === "claimable") {
    return (
      <div className="flex flex-col gap-2">
        <Button
          className="w-max border-accent-4 bg-accent-4-soft text-accent-4"
          disabled={disabled}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void post("claim")}
        >
          {t("takeOver")}
        </Button>
        {error ? (
          <p className="font-mono text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {addressedCheckout ? (
        <div className="min-w-0 space-y-2 rounded-lg border border-line bg-ivory px-3 py-2">
          <p className="text-sm font-medium text-ink">
            {t("takeoverSupervisor", { name: addressedCheckout.hostName })}
          </p>
          <TextField
            readOnly
            label={t("takeoverWorkspaceHandle")}
            size="sm"
            value={addressedCheckout.handle}
            onFocus={(event) => event.currentTarget.select()}
          />
          <p className="text-xs text-mute">{t("takeoverCommitOnSupervisor")}</p>
        </div>
      ) : worktreePath ? (
        <CheckoutContext
          branch={branch}
          displayWorktreePath={displayWorktreePath}
          worktreePath={worktreePath}
        />
      ) : null}

      {isOwner ? (
        <Button
          className="w-max"
          disabled={disabled}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => void post("return")}
        >
          {t("return")}
        </Button>
      ) : (
        <p className="font-mono text-[11px] text-mute">{t("returnNotOwner")}</p>
      )}
      {error ? (
        <p className="font-mono text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
