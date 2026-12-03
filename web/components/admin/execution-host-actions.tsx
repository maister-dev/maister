"use client";

import type { ReactElement } from "react";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

export function ExecutionHostActions({ id, hostKey, label, revision, draining }: {
  id: string; hostKey: string; label: string; revision: string; draining: boolean;
}): ReactElement {
  const t = useTranslations("adminExecutionHost.hosts");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [failure, setFailure] = useState(false);
  const revoke = useRef<HTMLButtonElement | null>(null);
  const confirmRevoke = useRef<HTMLButtonElement | null>(null);

  async function change(decision: "drain" | "resume" | "revoke"): Promise<void> {
    setBusy(true);
    setFailure(false);
    try {
      const response = await fetch(`/api/admin/execution-hosts/${encodeURIComponent(id)}/${decision}`, {
        method: "POST", headers: { "If-Match": `"${revision}"` },
      });
      if (!response.ok) {
        setFailure(true);
        return;
      }
      setConfirm(false);
    } catch {
      setFailure(true);
    } finally {
      router.refresh();
      setBusy(false);
    }
  }

  return <div className="mt-2 flex flex-wrap gap-1.5">
    {confirm ? <>
      <p className="w-full text-xs" role="status">{t("confirmRevoke", { label, hostKey })}</p>
      <Button ref={confirmRevoke} type="button" disabled={busy} onClick={() => void change("revoke")}>{t("confirm")}</Button>
      <Button type="button" disabled={busy} onClick={() => {
        setConfirm(false);
        requestAnimationFrame(() => revoke.current?.focus());
      }}>{t("back")}</Button>
    </> : <>
      <Button type="button" disabled={busy} onClick={() => void change(draining ? "resume" : "drain")}>
        {t(draining ? "resume" : "drain")}
      </Button>
      <Button ref={revoke} type="button" disabled={busy} onClick={() => {
        setConfirm(true);
        requestAnimationFrame(() => confirmRevoke.current?.focus());
      }}>{t("revoke")}</Button>
    </>}
    {failure ? <p className="w-full text-xs text-danger" role="alert">{t("actionFailed")}</p> : null}
  </div>;
}
