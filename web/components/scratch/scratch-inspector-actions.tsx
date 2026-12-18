"use client";

import type { WorkbenchLifecycleActionId } from "@/lib/workbench-lifecycle/policy";
import type { ReactElement } from "react";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { WorkbenchLifecycleActions } from "@/components/workbench/lifecycle-actions";
import { githubPrErrorText } from "@/lib/runs/promotion-operation";
import { errorText } from "@/lib/scratch-runs/dialog";

export interface ScratchInspectorActionsProps {
  runId: string;
  lifecycleActions: WorkbenchLifecycleActionId[];
  promoteTargetBranch: string | null;
  stopLabel?: string;
}

// The scratch run's interactive action group inside the shared inspector
// (M35 T3.4): the derived lifecycle actions plus a local-merge promote, both
// calling the existing run routes. Replaces the former conversation sidebar's
// action block.
type PromoteMode = "local_merge" | "rebase_merge" | "pull_request";

export function ScratchInspectorActions({
  runId,
  lifecycleActions,
  promoteTargetBranch,
  stopLabel,
}: ScratchInspectorActionsProps): ReactElement {
  const t = useTranslations("scratch");
  const tGit = useTranslations("workbenchGit.errors");
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [mode, setMode] = useState<PromoteMode>("local_merge");

  async function promote(): Promise<void> {
    setPending(true);
    setError(null);
    setDone(false);

    try {
      const response = await fetch(`/api/runs/${runId}/promote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          targetBranch: promoteTargetBranch,
        }),
      });

      if (!response.ok) {
        const failure = await response.json().catch(() => null);

        setError(
          githubPrErrorText(failure, {
            authRequired: tGit("github_auth_required"),
            cliFailed: tGit("github_cli_failed"),
          }) ?? t(errorText(failure)),
        );

        return;
      }
      // A web-tier merge emits no ACP session/update, so the live conversation
      // SSE won't refresh on its own — re-fetch the server layout to reflect the
      // promoted state (status fact, lifecycle actions) and confirm to the user.
      setDone(true);
      router.refresh();
    } catch {
      setError(t("errorGeneric"));
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="flex flex-col gap-2"
      data-testid="scratch-inspector-actions"
    >
      {lifecycleActions.length > 0 ? (
        <WorkbenchLifecycleActions
          actions={lifecycleActions}
          className="rounded-[6px] border border-line bg-paper p-2"
          runId={runId}
          runKind="scratch"
          stopLabel={stopLabel ?? t("stopRun")}
          variant="detail"
        />
      ) : null}
      {promoteTargetBranch !== null ? (
      <div className="flex flex-col gap-1.5 rounded-[6px] border border-line bg-paper p-2">
        <SelectField
          aria-label={t("promoteMode")}
          disabled={pending}
          options={[
            { value: "local_merge", label: t("promoteModeLocalMerge") },
            { value: "rebase_merge", label: t("promoteModeRebaseMerge") },
            { value: "pull_request", label: t("promoteModePullRequest") },
          ]}
          size="sm"
          testId="scratch-promote-mode"
          value={mode}
          onChange={(nextValue) => setMode(nextValue as PromoteMode)}
        />
        <span className="font-mono text-[10px] text-mute">
          {t("promoteInto", { branch: promoteTargetBranch })}
        </span>
        <Button
          data-testid="scratch-promote"
          disabled={pending}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void promote()}
        >
          {pending ? t("pendingAction", { action: "promote" }) : t("promote")}
        </Button>
      </div>
      ) : null}
      {error ? (
        <p className="font-mono text-[10.5px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {done && !error ? (
        <p className="font-mono text-[10.5px] text-accent-4" role="status">
          {t("promoted")}
        </p>
      ) : null}
    </section>
  );
}
