"use client";

import type {
  ProjectFlow,
  ProjectTaskAgentOption,
} from "@/lib/queries/project";
import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField, TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";

export interface NewTaskModalLabels {
  trigger: string;
  title: string;
  titleLabel: string;
  titlePlaceholder: string;
  promptLabel: string;
  promptPlaceholder: string;
  flowLabel: string;
  flowNone: string;
  agentLabel?: string;
  agentNone?: string;
  noEnabledFlow: string;
  managePackages: string;
  create: string;
  cancel: string;
}

export interface NewTaskModalProps {
  slug: string;
  flows: ProjectFlow[];
  taskAgents?: ProjectTaskAgentOption[];
  labels: NewTaskModalLabels;
  packagesHref: string;
}

export function NewTaskModal({
  slug,
  flows,
  taskAgents = [],
  labels,
  packagesHref,
}: NewTaskModalProps): ReactElement {
  const router = useRouter();
  const tApiErrors = useTranslations("apiErrors");
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  // M34: flow is optional — "" creates a simple-intent task that the triager
  // (or a human via the card popover) configures later.
  const [flowId, setFlowId] = useState("");
  const [agentLinkId, setAgentLinkId] = useState("");
  const launchableFlows = flows.filter((flow) => flow.launchable === true);
  const eligibleTaskAgents = taskAgents.filter((agent) => agent.eligible);

  function reset(): void {
    setTitle("");
    setPrompt("");
    setFlowId("");
    setAgentLinkId("");
    setError(null);
  }

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(`/api/projects/${slug}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title,
          prompt,
          ...(agentLinkId !== ""
            ? { executionTarget: { kind: "agent", attachmentId: agentLinkId } }
            : flowId !== ""
              ? { flowId }
              : {}),
        }),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setOpen(false);
      reset();
      startTransition(() => router.refresh());
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  const disabled =
    busy || pending || title.trim() === "" || prompt.trim() === "";

  return (
    <>
      <Button
        aria-expanded={open}
        aria-haspopup="dialog"
        size="sm"
        variant="primary"
        onPress={() => setOpen(true)}
      >
        <PlusIcon aria-hidden="true" className="size-3" />
        {labels.trigger}
      </Button>
      <ModalSurface
        bodyClassName="space-y-4"
        busy={busy}
        closeLabel={labels.cancel}
        footer={
          <>
            <Button
              disabled={busy}
              size="sm"
              variant="secondary"
              onPress={() => setOpen(false)}
            >
              {labels.cancel}
            </Button>
            <Button
              disabled={disabled}
              size="sm"
              variant="primary"
              onPress={() => void submit()}
            >
              {labels.create}
            </Button>
          </>
        }
        isOpen={open}
        size="md"
        title={labels.title}
        onClose={() => setOpen(false)}
      >
        <TextField
          // eslint-disable-next-line jsx-a11y-x/no-autofocus -- The user opens this dialog to enter a task title.
          autoFocus
          disabled={busy}
          font="sans"
          label={labels.titleLabel}
          placeholder={labels.titlePlaceholder}
          value={title}
          onChange={setTitle}
        />
        <TextareaField
          disabled={busy}
          label={labels.promptLabel}
          placeholder={labels.promptPlaceholder}
          value={prompt}
          onChange={setPrompt}
        />
        <SelectField
          disabled={busy}
          label={labels.flowLabel}
          options={[
            { value: "", label: labels.flowNone },
            ...launchableFlows.map((flow) => ({
              value: flow.id,
              label: flow.ref,
            })),
          ]}
          value={flowId}
          onChange={(nextFlowId) => {
            setFlowId(nextFlowId);
            if (nextFlowId !== "") setAgentLinkId("");
          }}
        />
        {eligibleTaskAgents.length > 0 ? (
          <SelectField
            disabled={busy}
            label={labels.agentLabel ?? "Assigned agent"}
            options={[
              { value: "", label: labels.agentNone ?? "— no assigned agent" },
              ...eligibleTaskAgents.map((agent) => ({
                value: agent.linkId,
                label: `${agent.name} (${agent.packageName})`,
              })),
            ]}
            value={agentLinkId}
            onChange={(nextAgentLinkId) => {
              setAgentLinkId(nextAgentLinkId);
              if (nextAgentLinkId !== "") setFlowId("");
            }}
          />
        ) : null}
        {launchableFlows.length === 0 && eligibleTaskAgents.length === 0 ? (
          <p className="m-0 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-amber">
            {labels.noEnabledFlow}{" "}
            <Link
              className="font-semibold underline underline-offset-2"
              href={packagesHref}
            >
              {labels.managePackages}
            </Link>
          </p>
        ) : null}
        {error ? (
          <div
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
            role="alert"
          >
            {error}
          </div>
        ) : null}
      </ModalSurface>
    </>
  );
}
