"use client";

import type { ReactElement } from "react";

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { readApiError } from "@/lib/api-error";
import { TaskAgentLaunchControl } from "@/components/agents/task-agent-launch-control";

export interface TaskAgentActionsLabels {
  runAgent: string;
  sendToTriage: string;
  allowReassignment?: string;
  allowReassignmentHint?: string;
  busy: string;
  errorGeneric: string;
  agentPickerLabel: string;
}

export interface TaskTriageReassignmentContext {
  hasProtectedTarget: boolean;
  expectedInputRevision: number;
  expectedTargetRevision: number;
}

export interface TaskAgentActionsProps {
  slug: string;
  taskId: string;
  taskNumber: number;
  showSendToTriage: boolean;
  triageReassignment?: TaskTriageReassignmentContext;
  // Attached agents with the `manual` trigger — the "Run agent" candidates.
  agents: Array<{
    id: string;
    name: string;
    flowRef: string | null;
    kind: "code_delivery" | "operational";
    workspace: "none" | "repo_read" | "worktree";
  }>;
  labels: TaskAgentActionsLabels;
}

function generateIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }

  return `triage-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

// M34 (ADR-089 D11/D13) + ADR-255 (F15): manual task-bound agent launch + the
// task.triage_requeued emitter trigger ("Send to triage") with explicit
// revision-bound, idempotent reassignment consent when a protected target exists.
export function TaskAgentActions({
  slug,
  taskId,
  taskNumber,
  showSendToTriage,
  triageReassignment,
  agents,
  labels,
}: TaskAgentActionsProps): ReactElement {
  const router = useRouter();
  const tApiErrors = useTranslations("apiErrors");
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState(agents[0]?.id ?? "");
  const agentId = agents.some((agent) => agent.id === selectedAgentId)
    ? selectedAgentId
    : (agents[0]?.id ?? "");
  const [consent, setConsent] = useState<{
    taskId: string;
    expectedInputRevision: number;
    expectedTargetRevision: number;
    idempotencyKey: string;
  } | null>(null);
  // A refresh can replace the target or input while retaining client state.
  const allowReassignment =
    consent !== null &&
    consent.taskId === taskId &&
    triageReassignment?.hasProtectedTarget === true &&
    consent.expectedInputRevision === triageReassignment.expectedInputRevision &&
    consent.expectedTargetRevision === triageReassignment.expectedTargetRevision;

  async function post(url: string, body: Record<string, unknown>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setConsent(null);
      startTransition(() => router.refresh());
    } catch {
      setError(labels.errorGeneric);
    } finally {
      setBusy(false);
    }
  }

  function handleSendToTriage(): void {
    const url = `/api/projects/${encodeURIComponent(slug)}/tasks/${taskNumber}/send-to-triage`;

    if (allowReassignment) {
      void post(url, {
        allowReassignment: true,
        expectedInputRevision: consent.expectedInputRevision,
        expectedTargetRevision: consent.expectedTargetRevision,
        idempotencyKey: consent.idempotencyKey,
      });

      return;
    }
    void post(url, {});
  }

  const selectedAgent = agents.find((agent) => agent.id === agentId);

  return (
    <div className="flex flex-wrap items-center gap-2">
      {agents.length > 0 ? (
        <div className="inline-flex items-start gap-1.5">
          <SelectField
            aria-label={labels.agentPickerLabel}
            options={agents.map((agent) => ({
              value: agent.id,
              label: agent.name,
            }))}
            size="sm"
            value={agentId}
            onChange={(nextValue) => setSelectedAgentId(nextValue)}
          />
          {selectedAgent?.kind === "code_delivery" ? (
            <TaskAgentLaunchControl
              key={selectedAgent.id}
              agentId={selectedAgent.id}
              label={labels.runAgent}
              slug={slug}
              target={
                selectedAgent.flowRef
                  ? { kind: "flow" }
                  : { kind: "agent", workspace: selectedAgent.workspace }
              }
              taskId={taskId}
            />
          ) : (
            <Button
              disabled={busy || agentId === ""}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() =>
                void post(
                  `/api/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/launch`,
                  {
                    taskId,
                  },
                )
              }
            >
              {busy ? labels.busy : labels.runAgent}
            </Button>
          )}
        </div>
      ) : null}
      {showSendToTriage ? (
        <div className="flex flex-col gap-1">
          {triageReassignment?.hasProtectedTarget && labels.allowReassignment ? (
            <CheckboxField
              disabled={busy}
              isSelected={allowReassignment}
              testId="send-to-triage-allow-reassignment"
              onChange={(checked) => {
                setConsent(
                  checked
                    ? {
                        taskId,
                        expectedInputRevision: triageReassignment.expectedInputRevision,
                        expectedTargetRevision: triageReassignment.expectedTargetRevision,
                        idempotencyKey: generateIdempotencyKey(),
                      }
                    : null,
                );
              }}
            >
              {labels.allowReassignment}
            </CheckboxField>
          ) : null}
          {allowReassignment &&
          triageReassignment?.hasProtectedTarget &&
          labels.allowReassignmentHint ? (
            <span className="max-w-[260px] text-[10.5px] leading-snug text-mute">
              {labels.allowReassignmentHint}
            </span>
          ) : null}
          <div>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={handleSendToTriage}
            >
              {busy ? labels.busy : labels.sendToTriage}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <span
          aria-live="polite"
          className="font-mono text-[10.5px] text-danger"
          role="alert"
        >
          {error}
        </span>
      ) : null}
    </div>
  );
}
