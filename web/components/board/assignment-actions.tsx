"use client";

import type { Assignment } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";
import { useIsClient } from "@/lib/use-is-client";

export interface AssignmentActionLabels {
  claim: string;
  release: string;
  takeOver: string;
}

export interface AssignmentActionsProps {
  assignmentId: string | null;
  status: Assignment["status"] | null;
  assigneeUserId: string | null;
  currentUserId: string;
  canAct: boolean;
  labels: AssignmentActionLabels;
}

type AssignmentAction = "claim" | "release" | "take-over";

function actionForStatus(args: {
  status: Assignment["status"] | null;
  assigneeUserId: string | null;
  currentUserId: string;
}): AssignmentAction | null {
  if (args.status === "open") return "claim";
  if (args.status !== "claimed") return null;

  return args.assigneeUserId === args.currentUserId ? "release" : "take-over";
}

function labelForAction(
  action: AssignmentAction,
  labels: AssignmentActionLabels,
): string {
  if (action === "claim") return labels.claim;
  if (action === "release") return labels.release;

  return labels.takeOver;
}

export function AssignmentActions({
  assignmentId,
  status,
  assigneeUserId,
  currentUserId,
  canAct,
  labels,
}: AssignmentActionsProps): ReactElement | null {
  const router = useRouter();
  const isClient = useIsClient();
  const tApiErrors = useTranslations("apiErrors");
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (assignmentId === null) return null;

  const action = actionForStatus({ status, assigneeUserId, currentUserId });

  if (action === null) return null;

  async function postAction(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(`/api/assignments/${assignmentId}/${action}`, {
        method: "POST",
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

  return (
    <div className="flex flex-none items-center gap-1.5">
      {error ? (
        <span
          className="self-center font-mono text-[10px] font-bold uppercase text-danger"
          role="alert"
        >
          {error}
        </span>
      ) : null}
      <Button
        disabled={disabled}
        size="sm"
        type="button"
        variant={action === "take-over" ? "primary" : "secondary"}
        onClick={() => void postAction()}
      >
        {labelForAction(action, labels)}
      </Button>
    </div>
  );
}
