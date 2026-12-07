"use client";

import type { ReactElement } from "react";

import clsx from "clsx";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import {
  MessageImageAttachments,
  type DialogueAttachmentSummary,
} from "@/components/attachments/message-image-attachments";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { TextareaField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import {
  ScratchTranscript,
  type TranscriptLabels,
  type TranscriptMessage,
} from "@/components/scratch/scratch-transcript";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { readApiError } from "@/lib/api-error";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";

// M30 (ADR-078): answer-only gate-chat at a human/form HITL pause. Chat never
// resolves the gate; an unavailable state renders an explanatory empty state
// (DD2); the first idle question surfaces the ~$0.28 respawn cost; a turn the
// L3 sensor reverted carries a notice.

type GateChatTranscriptLabels = Omit<TranscriptLabels, "toolCount"> & {
  toolCount: string;
};

export interface GateChatLabels {
  title: string;
  placeholder: string;
  send: string;
  sending: string;
  unavailable: string;
  idleCostWarning: string;
  revertNotice: string;
  agentLabel: string;
  error: string;
  transcript: GateChatTranscriptLabels;
}

export interface ChatMessage {
  id: string;
  role: "user" | "agent";
  authorLabel: string;
  body: string;
  seq: number;
  mutationReverted: boolean;
  createdAt: string;
  attachments?: DialogueAttachmentSummary[];
}

interface ChatState {
  availability: { available: boolean; reason?: string } | null;
  idleResumeCost: boolean;
  messages: ChatMessage[];
}

function toTranscriptMessage(message: ChatMessage): TranscriptMessage {
  return {
    id: message.id,
    role: message.role === "agent" ? "assistant" : "user",
    content: message.body,
    createdAt: message.createdAt,
  };
}

function formatToolCount(
  template: string,
  name: string,
  count: number,
): string {
  return template.replace("{name}", name).replace("{count}", String(count));
}

export function GateChatTranscript({
  messages,
  labels,
  running = false,
}: {
  messages: ChatMessage[];
  labels: GateChatLabels;
  running?: boolean;
}): ReactElement {
  const userLabel =
    messages.find((message) => message.role === "user")?.authorLabel ?? null;
  const transcriptLabels: TranscriptLabels = {
    ...labels.transcript,
    toolCount: (name, count) =>
      formatToolCount(labels.transcript.toolCount, name, count),
  };
  const revertedByMessageId = new Set(
    messages
      .filter((message) => message.mutationReverted)
      .map((message) => message.id),
  );
  const attachmentsByMessageId = new Map(
    messages
      .filter((message) => (message.attachments?.length ?? 0) > 0)
      .map((message) => [message.id, message.attachments!]),
  );

  return (
    <ScratchTranscript
      assistantLabel={labels.agentLabel}
      labels={transcriptLabels}
      messages={messages.map(toTranscriptMessage)}
      renderAttachments={(messageId) => {
        const items = attachmentsByMessageId.get(messageId);
        const reverted = revertedByMessageId.has(messageId);

        if (!items && !reverted) return null;

        return (
          <>
            {items ? <MessageImageAttachments attachments={items} /> : null}
            {reverted ? (
              <div
                className="mt-2 rounded-md border border-amber-line bg-paper px-2 py-1 font-mono text-[10px] text-amber"
                data-testid="gate-chat-revert-notice"
              >
                {labels.revertNotice}
              </div>
            ) : null}
          </>
        );
      }}
      running={running}
      userLabel={userLabel}
    />
  );
}

export function GateChatPanel(props: {
  runId: string;
  hitlRequestId: string;
  canAct: boolean;
  labels: GateChatLabels;
}): ReactElement {
  const tApiErrors = useTranslations("apiErrors");
  const [state, setState] = useState<ChatState>({
    availability: null,
    idleResumeCost: false,
    messages: [],
  });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composerContainerRef = useRef<HTMLDivElement>(null);
  const scopeGenerationRef = useRef(0);
  const sendAbortRef = useRef<AbortController | null>(null);
  const paste = useImagePaste({ disabled: busy });
  const { clearFiles: clearPastedFiles, clearError: clearPasteError } = paste;

  useEffect(() => {
    scopeGenerationRef.current += 1;
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    setState({
      availability: null,
      idleResumeCost: false,
      messages: [],
    });
    setBusy(false);
    setDraft("");
    setError(null);
    clearPastedFiles();
    clearPasteError();

    return () => {
      scopeGenerationRef.current += 1;
      sendAbortRef.current?.abort();
      sendAbortRef.current = null;
    };
  }, [props.runId, props.hitlRequestId, clearPastedFiles, clearPasteError]);

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      try {
        const res = await fetch(
          `/api/runs/${props.runId}/hitl/${props.hitlRequestId}/chat`,
        );

        if (!res.ok) return;
        const body = (await res.json()) as ChatState;

        if (!cancelled) {
          setState({
            availability: body.availability,
            idleResumeCost: body.idleResumeCost,
            messages: body.messages ?? [],
          });
        }
      } catch {
        /* panel stays in its initial state */
      }
    }

    void load();

    return () => {
      cancelled = true;
    };
  }, [props.runId, props.hitlRequestId]);

  useEffect(() => {
    listRef.current?.scrollTo?.({ top: listRef.current.scrollHeight });
  }, [state.messages.length]);

  async function send(): Promise<void> {
    const message = draft.trim();
    const stagedFiles = paste.files;

    if ((message === "" && stagedFiles.length === 0) || busy) return;
    const scopeGeneration = scopeGenerationRef.current;
    const controller = new AbortController();

    sendAbortRef.current?.abort();
    sendAbortRef.current = controller;
    setBusy(true);
    setError(null);
    paste.clearError();
    try {
      const res = await fetch(
        `/api/runs/${props.runId}/hitl/${props.hitlRequestId}/chat`,
        {
          ...buildMultipartOrJsonInit({ message }, stagedFiles),
          signal: controller.signal,
        },
      );

      if (scopeGenerationRef.current !== scopeGeneration) return;
      if (!res.ok) {
        const messageText = await readApiError(res, tApiErrors);

        if (scopeGenerationRef.current === scopeGeneration) {
          setError(messageText);
        }

        return;
      }
      const body = (await res.json()) as {
        userMessage: ChatMessage;
        agentMessage: ChatMessage;
        resumed: boolean;
      };

      if (scopeGenerationRef.current !== scopeGeneration) return;
      setState((prev) => ({
        ...prev,
        // A resumed pause is live again — the cost warning applied once.
        idleResumeCost: prev.idleResumeCost && !body.resumed,
        messages: [...prev.messages, body.userMessage, body.agentMessage],
      }));
      setDraft("");
      paste.clearFiles();
    } catch {
      if (scopeGenerationRef.current === scopeGeneration) {
        setError(tApiErrors("requestFailed"));
      }
    } finally {
      if (sendAbortRef.current === controller) {
        sendAbortRef.current = null;
      }
      if (scopeGenerationRef.current === scopeGeneration) {
        setBusy(false);
      }
    }
  }

  if (state.availability && !state.availability.available) {
    return (
      <section
        className="mb-4 rounded-[10px] border border-line bg-paper p-4"
        data-testid="gate-chat-empty"
      >
        <h3 className="mb-1 font-sans text-[13px] font-bold text-ink">
          {props.labels.title}
        </h3>
        <p className="font-mono text-[11px] text-mute">
          {props.labels.unavailable}
          {state.availability.reason ? ` — ${state.availability.reason}` : ""}
        </p>
      </section>
    );
  }

  return (
    <section
      className="mb-4 rounded-[10px] border border-line bg-paper p-4"
      data-testid="gate-chat-panel"
    >
      <h3 className="mb-2 font-sans text-[13px] font-bold text-ink">
        {props.labels.title}
      </h3>
      {state.idleResumeCost ? (
        <p
          className="mb-2 rounded-md border border-amber-line bg-ivory px-2 py-1 font-mono text-[10.5px] text-amber"
          data-testid="gate-chat-idle-cost"
        >
          {props.labels.idleCostWarning}
        </p>
      ) : null}
      {state.messages.length > 0 ? (
        <div
          ref={listRef}
          className="mb-3 max-h-[320px] overflow-auto rounded-md border border-line bg-ivory"
          data-testid="gate-chat-transcript"
        >
          <GateChatTranscript
            labels={props.labels}
            messages={state.messages}
            running={busy}
          />
        </div>
      ) : null}
      {props.canAct ? (
        <div
          ref={composerContainerRef}
          className={clsx(
            "space-y-2",
            paste.isDragging && "rounded-lg ring-2 ring-inset ring-amber-line",
          )}
          onDragLeave={paste.handleDragLeave}
          onDragOver={paste.handleDragOver}
          onDrop={paste.handleDrop}
          onPaste={paste.handlePaste}
        >
          <PastedImageStrip
            disabled={busy}
            errorReason={paste.errorReason}
            files={paste.files}
            previews={paste.previews}
            returnFocusContainerRef={composerContainerRef}
            onDismissError={paste.clearError}
            onRemove={paste.removeFile}
          />
          <div className="flex gap-2">
            <TextareaField
              aria-label={props.labels.title}
              className="min-w-0 flex-1"
              disabled={busy}
              inputClassName="min-h-[60px]"
              placeholder={props.labels.placeholder}
              testId="gate-chat-input"
              value={draft}
              onChange={(nextValue) => {
                setDraft(nextValue);
                setError(null);
                paste.clearError();
              }}
            />
            <div className="flex items-end gap-1.5">
              <ImageAttachButton
                disabled={busy}
                onFiles={(incoming) => void paste.addFiles(incoming, "picker")}
              />
              <Button
                data-testid="gate-chat-send"
                disabled={
                  busy || (draft.trim() === "" && paste.files.length === 0)
                }
                size="sm"
                type="button"
                variant="primary"
                onClick={() => void send()}
              >
                {busy ? props.labels.sending : props.labels.send}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="mt-2 font-mono text-[11px] text-danger" role="alert">
          {props.labels.error}: {error}
        </p>
      ) : null}
    </section>
  );
}
