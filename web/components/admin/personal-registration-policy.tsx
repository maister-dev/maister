"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

type Policy = { enabled: boolean; policyRevision: string };
const resource = "/api/admin/execution-hosts/personal-registration";

export function PersonalRegistrationPolicy({
  initial,
}: {
  initial: Policy;
}): ReactElement {
  const t = useTranslations("connectComputer");
  const [policy, setPolicy] = useState(initial);
  const [error, setError] = useState<"conflict" | "failure" | null>(null);
  const [busy, setBusy] = useState(false);

  async function update(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch(resource, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "If-Match": `"${policy.policyRevision}"`,
        },
        body: JSON.stringify({ enabled: !policy.enabled }),
      });

      if (!response.ok) {
        setError(response.status === 412 ? "conflict" : "failure");

        return;
      }
      const data: Policy = await response.json();

      setPolicy(data);
      setError(null);
    } catch {
      setError("failure");
    } finally {
      setBusy(false);
    }
  }

  async function reload(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch(resource, { cache: "no-store" });

      if (!response.ok) throw new Error("Policy is unavailable");
      const data: Policy = await response.json();

      setPolicy(data);
      setError(null);
    } catch {
      setError("failure");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2 rounded-xl border border-line bg-paper p-4">
      <h2 className="text-sm font-semibold">{t("policyTitle")}</h2>
      <p className="text-sm text-mute" role="status">
        {t(policy.enabled ? "policyEnabled" : "policyDisabled")}
      </p>
      {error && (
        <p className="text-sm" role="alert">
          {t(error === "conflict" ? "policyConflict" : "policySaveFailed")}
        </p>
      )}
      {error === "conflict" ? (
        <Button isDisabled={busy} onClick={() => void reload()}>
          {t("reloadPolicy")}
        </Button>
      ) : (
        <Button isDisabled={busy} onClick={() => void update()}>
          {t(policy.enabled ? "disablePolicy" : "enablePolicy")}
        </Button>
      )}
    </section>
  );
}
