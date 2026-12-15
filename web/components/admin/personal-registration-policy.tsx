"use client";

import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { useIsClient } from "@/lib/use-is-client";

type Policy = { enabled: boolean; policyRevision: string };
type PolicyError = "conflict" | "reloadFailed" | "refused" | "failure";
const resource = "/api/admin/execution-hosts/personal-registration";

export function PersonalRegistrationPolicy({
  initial,
}: {
  initial: Policy;
}): ReactElement {
  const t = useTranslations("adminExecutionHost.personalRegistration");
  const router = useRouter();
  const feedback = useFeedback();
  const ready = useIsClient();
  const [policy, setPolicy] = useState(initial);
  const [error, setError] = useState<PolicyError | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const requiresReload = error === "conflict" || error === "reloadFailed";
  const disabled = !ready || busy || error === "refused";

  async function apply(request: RequestInit): Promise<Policy | null> {
    if (disabled || inFlight.current) return null;
    const changing = request.method === "PUT";

    inFlight.current = true;
    setBusy(true);
    try {
      const response = await fetch(resource, request);

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          setError("refused");
          router.refresh();
        } else {
          setError(
            response.status === 412
              ? "conflict"
              : changing
                ? "failure"
                : "reloadFailed",
          );
        }

        return null;
      }
      const data: Policy = await response.json();

      setPolicy(data);
      setError(null);

      return data;
    } catch {
      setError(changing ? "failure" : "reloadFailed");

      return null;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function update(): Promise<void> {
    if (requiresReload) return;
    const updated = await apply({
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "If-Match": `"${policy.policyRevision}"`,
      },
      body: JSON.stringify({ enabled: !policy.enabled }),
    });

    if (updated)
      feedback.success({
        message: t("policySaved"),
        mutationId: `personal-host-registration:${updated.policyRevision}`,
      });
  }

  const errorMessages: Record<PolicyError, string> = {
    conflict: t("policyConflict"),
    reloadFailed: t("policyReloadFailed"),
    refused: t("policyRefused"),
    failure: t("policySaveFailed"),
  };

  return (
    <section className="space-y-2 rounded-[14px] border border-line bg-paper p-4">
      <h2 className="text-sm font-semibold">{t("policyTitle")}</h2>
      <p className="text-sm text-mute" role="status">
        <StatusChip casing="normal" tone={policy.enabled ? "good" : "neutral"}>
          {t(policy.enabled ? "policyEnabled" : "policyDisabled")}
        </StatusChip>
      </p>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {errorMessages[error]}
        </p>
      )}
      {requiresReload ? (
        <Button
          isDisabled={disabled}
          isPending={busy}
          onClick={() => void apply({ cache: "no-store" })}
        >
          {t("reloadPolicy")}
        </Button>
      ) : (
        <Button
          isDisabled={disabled}
          isPending={busy}
          onClick={() => void update()}
        >
          {t(policy.enabled ? "disablePolicy" : "enablePolicy")}
        </Button>
      )}
    </section>
  );
}
