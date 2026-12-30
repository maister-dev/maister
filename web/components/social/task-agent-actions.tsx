"use client";

import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { readApiError } from "@/lib/api-error";
import { TaskAgentLaunchControl } from "@/components/agents/task-agent-launch-control";

export interface TaskAgentActionsLabels {
  runAgent: string;
  sendToTriage: string;
  busy: string;
  errorGeneric: string;
  agentPickerLabel: string;
}

export interface TaskAgentActionsProps {
  slug: string;
  taskId: string;
  taskNumber: number;
  showSendToTriage: boolean;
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

// M34 (ADR-089 D11/D13): manual task-bound agent launch + the
// task.triage_requeued emitter trigger ("Send to triage").
export function TaskAgentActions({
  slug,
  taskId,
  taskNumber,
  showSendToTriage,
  agents,
  labels,
}: TaskAgentActionsProps): ReactElement {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentId, setAgentId] = useState(agents[0]?.id ?? "");

  async function post(url: string, body?: unknown): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

      if (!res.ok) {
        setError(await readApiError(res, () => labels.errorGeneric));

        return;
      }

      startTransition(() => router.refresh());
    } catch {
      setError(labels.errorGeneric);
    } finally {
      setBusy(false);
    }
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
            onChange={(nextValue) => setAgentId(nextValue)}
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
        <Button
          disabled={busy}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() =>
            void post(
              `/api/projects/${slug}/tasks/${taskNumber}/send-to-triage`,
            )
          }
        >
          {busy ? labels.busy : labels.sendToTriage}
        </Button>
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
