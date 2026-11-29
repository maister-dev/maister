"use client";

import type { ReactElement } from "react";

import {
  ArrowPathIcon,
  BackwardIcon,
  PlayIcon,
  StopIcon,
} from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { TextareaField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";

export type NodeInterruptOptionId =
  "resume" | "restart_node" | "restart_from" | "stop";

export type NodeInterruptWorkspacePolicy =
  "keep" | "rewind-to-node-checkpoint" | "fresh-attempt";

export interface NodeInterruptControlsProps {
  interruptedNodeId: string;
  // Server-owned. The client renders what it is given and never re-derives
  // which options are available.
  options: Array<{
    optionId: NodeInterruptOptionId;
    enabled: boolean;
    disabledReason: string | null;
  }>;
  defaultOptionId: NodeInterruptOptionId;
  // Ledger-derived: nodes with >= 1 prior attempt in THIS run.
  restartTargets: Array<{ nodeId: string; recommended: boolean }>;
  canAct: boolean;
  // Presentational: the host owns the request, the busy flag, and the error, so
  // this widget answers through the SAME respond path as every other HITL kind
  // instead of keeping a second copy of it.
  onRespond: (payload: Record<string, unknown>) => void;
  busy?: boolean;
  error?: string | null;
  // ADR-183: a node the execution host paused under outbox pressure resumes
  // on its own; the card says so instead of "you interrupted".
  cause?: "operator" | "host_pressure";
}

const ICONS: Record<NodeInterruptOptionId, typeof PlayIcon> = {
  resume: PlayIcon,
  restart_node: ArrowPathIcon,
  restart_from: BackwardIcon,
  stop: StopIcon,
};

export function NodeInterruptControls({
  interruptedNodeId,
  options,
  defaultOptionId,
  restartTargets,
  canAct,
  onRespond,
  busy = false,
  error = null,
  cause = "operator",
}: NodeInterruptControlsProps): ReactElement {
  const t = useTranslations("nodeInterrupt");
  const [correction, setCorrection] = useState("");
  const [workspacePolicy, setWorkspacePolicy] =
    useState<NodeInterruptWorkspacePolicy>("keep");
  const [showRestartFrom, setShowRestartFrom] = useState(false);
  const [targetNodeId, setTargetNodeId] = useState(
    restartTargets[0]?.nodeId ?? "",
  );

  const disabled = busy || !canAct;
  const [pendingConfirm, setPendingConfirm] =
    useState<NodeInterruptOptionId | null>(null);

  // `stop` terminalizes the run; a restart under a non-`keep` policy runs
  // `reset --hard` + `git clean -fd` against the target's checkpoint. Both are
  // irreversible from the UI, so they go through the shared confirmation
  // instead of firing on a single misclick. `resume` and a `keep` restart
  // change nothing the operator cannot undo, and stay one-click.
  function isIrreversible(optionId: NodeInterruptOptionId): boolean {
    if (optionId === "stop") return true;

    return (
      (optionId === "restart_node" || optionId === "restart_from") &&
      workspacePolicy !== "keep"
    );
  }

  function requestRespond(optionId: NodeInterruptOptionId): void {
    if (isIrreversible(optionId)) {
      setPendingConfirm(optionId);

      return;
    }

    respond(optionId);
  }

  function respond(optionId: NodeInterruptOptionId): void {
    setPendingConfirm(null);
    onRespond({
      optionId,
      ...(optionId === "restart_node" || optionId === "restart_from"
        ? {
            workspacePolicy,
            ...(correction.trim().length > 0
              ? { correction: correction.trim() }
              : {}),
          }
        : {}),
      ...(optionId === "restart_from" ? { targetNodeId } : {}),
    });
  }

  const byId = Object.fromEntries(options.map((o) => [o.optionId, o]));

  // The server's default is the primary button (ADR-183 amendment 2026-09-28:
  // `resume` for a host-paused node).
  function optionButton(
    optionId: NodeInterruptOptionId,
    label: string,
  ): ReactElement {
    const opt = byId[optionId];
    const off = disabled || opt?.enabled === false;
    const Icon = ICONS[optionId];

    return (
      <Button
        aria-label={label}
        disabled={off}
        size="sm"
        title={opt?.disabledReason ?? undefined}
        type="button"
        variant={optionId === defaultOptionId ? "primary" : "secondary"}
        onClick={() => requestRespond(optionId)}
      >
        <Icon aria-hidden className="size-4" />
        {label}
        {optionId === defaultOptionId ? (
          <span className="ml-1 rounded-[4px] border border-current px-1 text-[9px]">
            {t("default")}
          </span>
        ) : null}
      </Button>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p
        className="font-mono text-[11px] text-mute"
        data-testid="node-interrupt-lead"
      >
        {cause === "host_pressure"
          ? t("hostPaused", { node: interruptedNodeId })
          : t("interrupted", { node: interruptedNodeId })}
      </p>

      <TextareaField
        label={t("correctionLabel")}
        maxLength={4000}
        placeholder={t("correctionPlaceholder")}
        size="sm"
        value={correction}
        onChange={(nextValue) => setCorrection(nextValue)}
      />

      <SelectField
        label={t("workspacePolicyLabel")}
        options={[
          { value: "keep", label: t("policyKeep") },
          { value: "rewind-to-node-checkpoint", label: t("policyRewind") },
          { value: "fresh-attempt", label: t("policyFresh") },
        ]}
        size="sm"
        value={workspacePolicy}
        onChange={(nextValue) =>
          setWorkspacePolicy(nextValue as NodeInterruptWorkspacePolicy)
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        {optionButton("restart_node", t("restartNode"))}
        {optionButton("resume", t("resume"))}
        {optionButton("stop", t("stop"))}
      </div>

      {/* Progressive disclosure: the rarer jump-back lives behind a toggle so
          the one-click default stays the obvious action. */}
      {byId.restart_from?.enabled && restartTargets.length > 0 ? (
        <div className="flex flex-col gap-2">
          <Button
            className="w-max"
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => setShowRestartFrom((v) => !v)}
          >
            {showRestartFrom ? t("hideRestartFrom") : t("showRestartFrom")}
          </Button>
          {showRestartFrom ? (
            <div className="flex flex-wrap items-center gap-2">
              <SelectField
                aria-label={t("targetLabel")}
                options={[
                  ...restartTargets.map((target) => ({
                    value: String(target.nodeId),
                    label: target.recommended
                      ? t("targetRecommended", { node: target.nodeId })
                      : target.nodeId,
                  })),
                ]}
                size="sm"
                value={targetNodeId}
                onChange={(nextValue) => setTargetNodeId(nextValue)}
              />
              {optionButton("restart_from", t("restartFrom"))}
            </div>
          ) : null}
        </div>
      ) : null}

      {options
        .filter((o) => !o.enabled && o.disabledReason)
        .map((o) => (
          <p key={o.optionId} className="font-mono text-[11px] text-mute">
            {o.disabledReason}
          </p>
        ))}

      {error ? (
        <p className="font-mono text-[12px] text-danger">{error}</p>
      ) : null}

      {pendingConfirm ? (
        <ConfirmDialog
          body={
            pendingConfirm === "stop"
              ? t("confirmStopBody", { node: interruptedNodeId })
              : t("confirmRestartBody", {
                  node:
                    pendingConfirm === "restart_from"
                      ? targetNodeId
                      : interruptedNodeId,
                  policy: t(
                    workspacePolicy === "fresh-attempt"
                      ? "policyFresh"
                      : "policyRewind",
                  ),
                })
          }
          busy={busy}
          cancelLabel={t("confirmCancel")}
          testId="node-interrupt-confirm"
          title={
            pendingConfirm === "stop"
              ? t("confirmStopTitle")
              : t("confirmRestartTitle")
          }
          titleId="node-interrupt-confirm-title"
          onClose={() => setPendingConfirm(null)}
        >
          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setPendingConfirm(null)}
            >
              {t("confirmCancel")}
            </Button>
            <Button
              data-testid="node-interrupt-confirm-accept"
              disabled={busy}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => respond(pendingConfirm)}
            >
              {t("confirmAccept")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
