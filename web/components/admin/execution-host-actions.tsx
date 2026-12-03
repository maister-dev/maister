"use client";

import type { ReactElement } from "react";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";

export function ExecutionHostActions({ id, revision, draining, copy }: {
  id: string;
  revision: string;
  draining: boolean;
  copy: Readonly<Record<"drain" | "resume" | "revoke" | "confirmRevoke" | "confirm" | "back" | "actionFailed", string>>;
}): ReactElement {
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
      <p className="w-full text-xs" role="status">{copy.confirmRevoke}</p>
      <Button ref={confirmRevoke} type="button" disabled={busy} onClick={() => void change("revoke")}>{copy.confirm}</Button>
      <Button type="button" disabled={busy} onClick={() => {
        setConfirm(false);
        requestAnimationFrame(() => revoke.current?.focus());
      }}>{copy.back}</Button>
    </> : <>
      <Button type="button" disabled={busy} onClick={() => void change(draining ? "resume" : "drain")}>
        {draining ? copy.resume : copy.drain}
      </Button>
      <Button ref={revoke} type="button" disabled={busy} onClick={() => {
        setConfirm(true);
        requestAnimationFrame(() => confirmRevoke.current?.focus());
      }}>{copy.revoke}</Button>
    </>}
    {failure ? <p className="w-full text-xs text-danger" role="alert">{copy.actionFailed}</p> : null}
  </div>;
}
