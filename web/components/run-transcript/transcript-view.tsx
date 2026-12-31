"use client";

import type { ReactElement } from "react";
import type { InjectedMemoryBlockView } from "@/components/brain/injected-memory-disclosure";
import type { CompactionMarker } from "@/lib/run-transcript/compaction";
import type { TranscriptOutputRepairTurn } from "@/lib/flows/graph/output-repair";
import type { Components } from "react-markdown";
import type { TranscriptStructuredAsk } from "@/lib/runs/structured-ask-transcript";
import type {
  ParsedScratchMessage,
  ScratchFlowActionResultPayload,
  ScratchToolPayload,
  ScratchToolStatus,
} from "@/lib/run-transcript/transcript";

import { useContext, useMemo, useState } from "react";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { AgentActivityGroup } from "./agent-activity-group";
import { CopyButton } from "./copy-button";
import { readFullTranscriptContent } from "./read-full-content";
import { CompactUserText, UserMessage } from "./user-message";
import { isLongUserText, repeatedUserIds } from "./user-message-presentation";

import { InjectedMemoryDisclosure } from "@/components/brain/injected-memory-disclosure";
import {
  ProductArtifactSelection,
  productArtifactReference,
} from "@/components/product-workspace/artifact-selection";
import { isScratchTranscriptClearCommand } from "@/lib/scratch-runs/commands";
import {
  assistantMessageText,
  parseScratchMessageContent,
} from "@/lib/run-transcript/transcript";
import { StructuredAskCard } from "@/components/hitl/structured-ask-card";
import { RunStructuredAskCard } from "@/components/hitl/run-structured-ask-card";

export type TranscriptMode = "compact" | "detailed";

export type TranscriptRole = "user" | "assistant" | "tool" | "system";

export type TranscriptMessage = {
  id: string;
  role: TranscriptRole;
  content: string;
  createdAt: string;
  attemptId?: string | null;
  outputRepairTurn?: TranscriptOutputRepairTurn;
  delivery?: "queued" | "prompted" | "steered" | null;
  preview?: { originalBytes: number; fullContentHref: string };
  injectedMemory?: InjectedMemoryBlockView | null;
  additionalInjectedMemory?: readonly InjectedMemoryBlockView[];
  structuredAsk?: TranscriptStructuredAsk;
};

export type TranscriptAttachmentBadge = {
  id: string;
  text: string;
};

export type TranscriptLabels = {
  thinking: string;
  rawEvent: string;
  input: string;
  result: string;
  copy: string;
  copied: string;
  toolFailed?: string;
  limitedPreview?: (bytes: number) => string;
  fullContent?: string;
  toolCount: (name: string, count: number) => string;
  clearedHistory?: (count: number) => string;
  // ADR-108 (M40): the scratch in-session guardrail-trip notice. Optional — only
  // the scratch surface emits hook_trip rows (gate-chat sessions never do).
  hookTrip?: (args: { rule: string; disposition: "deny" | "halt" }) => string;
  // ADR-182: the badge of a user row sent while the agent was busy. Optional —
  // only the scratch surface accepts such messages.
  deliveryBadge?: (delivery: "queued" | "steered") => string;
  // ADR-252 (RWS-07): corrective-turn badge on AI output-repair prompts.
  outputRepairTurnBadge?: (turn: TranscriptOutputRepairTurn) => string;
};

function TranscriptLink({
  children,
  href,
}: {
  children: React.ReactNode;
  href?: string;
}) {
  const selectArtifact = useContext(ProductArtifactSelection);
  const revisionId = productArtifactReference(href);

  if (revisionId && selectArtifact)
    return (
      <button
        className="rounded border border-line bg-ivory px-2 py-0.5 text-xs font-semibold text-ink"
        type="button"
        onClick={(event) => selectArtifact(revisionId, event.currentTarget)}
      >
        {children}
      </button>
    );

  return (
    <a
      className="text-amber underline decoration-amber-line underline-offset-2 hover:text-amber-2"
      href={href}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
    </a>
  );
}

const markdownComponents: Components = {
  a: ({ children, href }) => (
    <TranscriptLink href={href}>{children}</TranscriptLink>
  ),
  code: ({ className, children }) => {
    const isBlock = (className ?? "").includes("language-");

    return isBlock ? (
      <code className={className}>{children}</code>
    ) : (
      <code className="rounded bg-ivory px-1 py-px font-mono text-[12px] text-ink">
        {children}
      </code>
    );
  },
  pre: ({ children }) => (
    <pre className="my-2 max-w-full overflow-auto rounded-lg border border-line-soft bg-paper p-3 font-mono text-[12px] leading-[1.5] text-ink-2">
      {children}
    </pre>
  ),
  ul: ({ children }) => <ul className="my-1 list-disc pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-1 list-decimal pl-5">{children}</ol>,
};

function Markdown({ text }: { text: string }): ReactElement {
  return (
    <div className="scratch-markdown min-w-0 max-w-full text-[13px] leading-[1.6] text-ink [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_h1]:mt-3 [&_h1]:text-[15px] [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:text-[14px] [&_h2]:font-semibold [&_p]:my-1.5">
      <ReactMarkdown
        components={markdownComponents}
        remarkPlugins={[remarkGfm]}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function statusDot(status: ScratchToolStatus): string {
  switch (status) {
    case "completed":
      return "bg-accent-4";
    case "in_progress":
      return "bg-amber";
    case "failed":
      return "bg-danger";
    case "pending":
      return "bg-mute";
  }
}

function prettyInput(rawInput: unknown): string {
  if (rawInput == null) return "";
  if (typeof rawInput === "string") return rawInput;

  try {
    return JSON.stringify(rawInput, null, 2);
  } catch {
    return String(rawInput);
  }
}

function PreviewNotice({
  message,
  labels,
}: {
  message: TranscriptMessage;
  labels: TranscriptLabels;
}): ReactElement | null {
  if (!message.preview || !labels.limitedPreview || !labels.fullContent)
    return null;

  return (
    <p
      className="mt-2 text-[11px] text-mute"
      data-testid="peek-bounded-preview"
    >
      {labels.limitedPreview(message.preview.originalBytes)}{" "}
      <a
        download
        className="text-amber underline underline-offset-2"
        href={message.preview.fullContentHref}
      >
        {labels.fullContent}
      </a>
    </p>
  );
}

type TranscriptTool = ScratchToolPayload & { message: TranscriptMessage };
type ToolExpansion = {
  rows: Readonly<Record<string, boolean>>;
  groups: Readonly<Record<string, boolean>>;
  toggleRow: (id: string) => void;
  toggleGroup: (ids: string[], open: boolean) => void;
};

function useGroupExpansion(
  messages: readonly TranscriptMessage[],
): Pick<ToolExpansion, "groups" | "toggleGroup"> {
  const [groups, setGroups] = useState<Record<string, boolean>>({});

  function toggleGroup(ids: readonly string[], open: boolean): void {
    const selected = new Set(ids);

    setGroups((current) =>
      Object.fromEntries(
        messages
          .filter(
            (message) => selected.has(message.id) || message.id in current,
          )
          .map((message) => [
            message.id,
            selected.has(message.id) ? open : current[message.id],
          ]),
      ),
    );
  }

  return { groups, toggleGroup };
}

function ToolRow({
  tool,
  labels,
  expansion,
}: {
  tool: TranscriptTool;
  labels: TranscriptLabels;
  expansion: ToolExpansion;
}): ReactElement {
  const open = expansion.rows[tool.message.id] ?? false;
  const inputText = prettyInput(tool.rawInput);
  const hasDetail = inputText.length > 0 || tool.result.length > 0;

  return (
    <li
      className="group min-w-0 max-w-full overflow-hidden rounded-md border border-line bg-paper"
      data-transcript-message-id={tool.message.id}
    >
      <button
        aria-expanded={hasDetail ? open : undefined}
        className={clsx(
          "flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left font-mono text-[11.5px]",
          hasDetail ? "cursor-pointer" : "cursor-default",
        )}
        disabled={!hasDetail}
        type="button"
        onClick={() => expansion.toggleRow(tool.message.id)}
      >
        <span
          className={clsx(
            "h-1.5 w-1.5 flex-none rounded-full",
            statusDot(tool.status),
          )}
        />
        <span className="max-w-[45%] flex-none truncate font-semibold text-ink">
          {tool.name}
        </span>
        {tool.status === "failed" && labels.toolFailed ? (
          <span className="shrink-0 text-danger">{labels.toolFailed}</span>
        ) : null}
        {tool.arg ? (
          <span className="min-w-0 flex-1 truncate text-mute">{tool.arg}</span>
        ) : (
          <span className="flex-1" />
        )}
        {hasDetail ? (
          <span aria-hidden="true" className="flex-none text-mute">
            {open ? "▾" : "▸"}
          </span>
        ) : null}
      </button>
      <PreviewNotice labels={labels} message={tool.message} />
      {open && hasDetail ? (
        <div className="min-w-0 border-t border-line-soft px-2.5 py-2">
          {inputText ? (
            <div className="group mb-2">
              <div className="mb-1 flex items-center justify-between font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-mute">
                {labels.input}
                <CopyButton labels={labels} text={inputText} />
              </div>
              <pre className="max-w-full overflow-auto rounded border border-line-soft bg-ivory p-2 font-mono text-[11px] leading-[1.5] text-ink-2">
                {inputText}
              </pre>
            </div>
          ) : null}
          {tool.result ? (
            <div className="group">
              <div className="mb-1 flex items-center justify-between font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-mute">
                {labels.result}
                <CopyButton labels={labels} text={tool.result} />
              </div>
              <pre className="max-h-[320px] max-w-full overflow-auto rounded border border-line-soft bg-ivory p-2 font-mono text-[11px] leading-[1.5] text-ink-2">
                {tool.result}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function ToolGroup({
  tools,
  labels,
  autoOpen,
  expansion,
  compact,
}: {
  tools: TranscriptTool[];
  labels: TranscriptLabels;
  autoOpen: boolean;
  expansion: ToolExpansion;
  compact: boolean;
}): ReactElement {
  const counts = useMemo(() => {
    const byName = new Map<string, number>();

    for (const tool of tools)
      byName.set(tool.name, (byName.get(tool.name) ?? 0) + 1);

    return [...byName.entries()];
  }, [tools]);
  // Keep explicit choices by message identity across pagination regrouping.
  const override = tools
    .map((tool) => expansion.groups[tool.message.id])
    .find((value) => value !== undefined);
  const open = override ?? autoOpen;
  const shell =
    "min-w-0 max-w-full overflow-hidden rounded-lg border border-line bg-[color-mix(in_oklab,var(--ivory)_45%,var(--paper))] p-2";

  // Compact activity already supplies the group disclosure.
  if (compact || tools.length === 1) {
    return (
      <div className={shell}>
        <ul className="flex min-w-0 list-none flex-col gap-1 p-0">
          {tools.map((tool) => (
            <ToolRow
              key={tool.message.id}
              expansion={expansion}
              labels={labels}
              tool={tool}
            />
          ))}
        </ul>
      </div>
    );
  }

  // Multiple calls: collapse to the count summary; expand to the rows on click.
  return (
    <div className={shell}>
      {!open
        ? tools.map((tool) => (
            <span
              key={tool.message.id}
              aria-hidden="true"
              className="block h-0"
              data-transcript-message-id={tool.message.id}
            />
          ))
        : null}
      <button
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 px-0.5 text-left"
        type="button"
        onClick={() =>
          expansion.toggleGroup(
            tools.map((tool) => tool.message.id),
            !open,
          )
        }
      >
        <span
          aria-hidden="true"
          className="flex-none font-mono text-[10px] text-mute"
        >
          {open ? "▾" : "▸"}
        </span>
        <span className="flex min-w-0 flex-1 flex-wrap gap-1.5">
          {counts.map(([name, count]) => (
            <span
              key={name}
              className="min-w-0 max-w-full truncate rounded-full border border-line bg-paper px-2 py-px font-mono text-[9.5px] font-semibold uppercase tracking-[0.06em] text-mute"
            >
              {labels.toolCount(name, count)}
            </span>
          ))}
        </span>
      </button>
      {open ? (
        <ul className="mt-1.5 flex min-w-0 list-none flex-col gap-1 p-0">
          {tools.map((tool) => (
            <ToolRow
              key={tool.message.id}
              expansion={expansion}
              labels={labels}
              tool={tool}
            />
          ))}
        </ul>
      ) : null}
      {!open
        ? tools
            .filter((tool) => tool.message.preview)
            .map((tool) => (
              <PreviewNotice
                key={tool.message.id}
                labels={labels}
                message={tool.message}
              />
            ))
        : null}
    </div>
  );
}

function ThoughtBlock({
  text,
  labels,
}: {
  text: string;
  labels: TranscriptLabels;
}): ReactElement {
  const [open, setOpen] = useState(false);

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-lg border border-dashed border-line bg-ivory/40 px-3 py-2">
      <button
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 font-mono text-[10px] uppercase tracking-[0.1em] text-mute"
        type="button"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>{labels.thinking}</span>
      </button>
      {open ? (
        <p className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-[1.55] text-mute">
          {text}
        </p>
      ) : null}
    </div>
  );
}

function LegacyRow({
  text,
  labels,
}: {
  text: string;
  labels: TranscriptLabels;
}): ReactElement {
  const [open, setOpen] = useState(false);

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-md border border-line-soft bg-ivory/30 px-2.5 py-1.5">
      <button
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 font-mono text-[9.5px] uppercase tracking-[0.1em] text-mute"
        type="button"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>{labels.rawEvent}</span>
      </button>
      {open ? (
        <pre className="mt-1 max-h-[240px] max-w-full overflow-auto font-mono text-[10px] leading-[1.4] text-mute">
          {text}
        </pre>
      ) : null}
    </div>
  );
}

type TranscriptBlock =
  | {
      kind: "message";
      message: TranscriptMessage;
      parsed: ParsedScratchMessage;
    }
  | { kind: "tools"; key: string; tools: TranscriptTool[] };

type ActivityBlock = {
  kind: "activity";
  blocks: TranscriptBlock[];
  ids: string[];
};

function groupAgentActivity(
  blocks: readonly TranscriptBlock[],
): (TranscriptBlock | ActivityBlock)[] {
  const grouped: (TranscriptBlock | ActivityBlock)[] = [];

  for (const block of blocks) {
    const activity =
      block.kind === "tools"
        ? block.tools.every((tool) => tool.status !== "failed")
        : !block.message.structuredAsk &&
          (block.parsed.kind === "thought" ||
            block.parsed.kind === "legacy" ||
            (block.parsed.kind === "compaction" &&
              !block.parsed.error &&
              (block.parsed.status === "in_progress" ||
                block.parsed.status === "completed")));

    if (!activity) {
      grouped.push(block);
      continue;
    }
    const ids =
      block.kind === "tools"
        ? block.tools.map((tool) => tool.message.id)
        : [block.message.id];
    const previous = grouped.at(-1);

    if (previous?.kind === "activity") {
      previous.blocks.push(block);
      previous.ids.push(...ids);
    } else {
      grouped.push({ kind: "activity", blocks: [block], ids });
    }
  }

  return grouped;
}

function DefaultFlowActionResultCard({
  payload,
}: {
  payload: ScratchFlowActionResultPayload;
}): ReactElement {
  const tone =
    payload.status === "applied"
      ? "border-accent-3 bg-accent-3-soft text-accent-3"
      : payload.status === "stale"
        ? "border-amber-line bg-amber-soft text-amber"
        : "border-danger-line bg-danger-soft text-danger";

  return (
    <div
      className={clsx(
        "min-w-0 max-w-full overflow-hidden rounded-lg border px-3 py-2 text-[12px] leading-[1.5]",
        tone,
      )}
      data-testid="flow-action-result-card"
    >
      <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em]">
        {payload.status.replace(/_/g, " ")}
      </div>
      <div className="mt-1 font-semibold text-ink">{payload.summary}</div>
      {payload.operations.length > 0 ? (
        <ul className="mt-1.5 list-none space-y-1 p-0 font-mono text-[10.5px]">
          {payload.operations.slice(0, 8).map((operation) => (
            <li key={`${operation.op}:${operation.path}`} className="truncate">
              {operation.op} · {operation.path}
            </li>
          ))}
        </ul>
      ) : null}
      {payload.message ? (
        <p className="mt-1.5 text-[12px] text-current/80">{payload.message}</p>
      ) : null}
    </div>
  );
}

function splitBlocksOnLatestClear(blocks: TranscriptBlock[]): {
  historyBlocks: TranscriptBlock[];
  currentBlocks: TranscriptBlock[];
} {
  const clearIndex = blocks.findLastIndex(
    (block) =>
      block.kind === "message" &&
      block.message.role === "user" &&
      isScratchTranscriptClearCommand(block.message.content),
  );

  if (clearIndex < 0) {
    return { historyBlocks: [], currentBlocks: blocks };
  }

  return {
    historyBlocks: blocks.slice(0, clearIndex + 1),
    currentBlocks: blocks.slice(clearIndex + 1),
  };
}

function historyBlockCount(blocks: readonly TranscriptBlock[]): number {
  return blocks.reduce(
    (count, block) => count + (block.kind === "tools" ? block.tools.length : 1),
    0,
  );
}

function clearedHistoryLabel(labels: TranscriptLabels, count: number): string {
  return labels.clearedHistory?.(count) ?? `Cleared history · ${count}`;
}

function CompactionRow({ marker }: { marker: CompactionMarker }): ReactElement {
  const t = useTranslations("contextUsage");
  const label = t(marker.status);

  return (
    <div className="rounded-lg border border-line-soft px-3 py-2 text-sm text-mute">
      {marker.summary || marker.error ? (
        <details>
          <summary className="cursor-pointer">{label}</summary>
          {marker.summary ? (
            <p className="mt-2 whitespace-pre-wrap break-words">
              {marker.summary}
            </p>
          ) : null}
          {marker.error ? (
            <p className="mt-2 whitespace-pre-wrap break-words">
              {marker.error}
            </p>
          ) : null}
        </details>
      ) : (
        label
      )}
      {marker.before || marker.after ? (
        <p className="mt-1 text-xs">
          {marker.before ? t("beforeTokens", marker.before) : null}
          {marker.before && marker.after ? " · " : null}
          {marker.after ? t("afterTokens", marker.after) : null}
        </p>
      ) : null}
    </div>
  );
}

export function TranscriptView({
  messages,
  labels,
  running = false,
  mode,
  entirePageCleared = false,
  userLabel,
  assistantLabel,
  renderAttachments,
  renderUserMessageAction,
  renderCustomMessage,
  renderFlowActionResult,
  renderMessageFooter,
  renderMessageActions,
  structuredAskActor,
}: {
  messages: TranscriptMessage[];
  labels: TranscriptLabels;
  running?: boolean;
  mode?: TranscriptMode;
  entirePageCleared?: boolean;
  userLabel?: string | null;
  assistantLabel?: string | null;
  renderAttachments?: (messageId: string) => ReactElement | null;
  renderUserMessageAction?: (messageId: string) => ReactElement | null;
  renderCustomMessage?: (messageId: string) => ReactElement | null;
  renderFlowActionResult?: (
    payload: ScratchFlowActionResultPayload,
  ) => ReactElement | null;
  renderMessageFooter?: (message: TranscriptMessage) => ReactElement | null;
  renderMessageActions?: (message: TranscriptMessage) => ReactElement | null;
  structuredAskActor?: {
    userId: string;
    runId: string;
    canAct: boolean;
    refresh: () => void;
  };
}): ReactElement {
  const compact = mode === "compact";
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  const activities = useGroupExpansion(messages);
  const toolGroups = useGroupExpansion(messages);
  const expansion: ToolExpansion = {
    ...toolGroups,
    rows: openRows,
    toggleRow: (id) => {
      setOpenRows((current) =>
        Object.fromEntries(
          messages.map((message) => [
            message.id,
            message.id === id ? !current[id] : (current[message.id] ?? false),
          ]),
        ),
      );
    },
  };
  const blocks = useMemo<TranscriptBlock[]>(() => {
    const result: TranscriptBlock[] = [];

    for (const message of messages) {
      const parsed = parseScratchMessageContent(message.role, message.content);

      // Token usage is surfaced as a header meter, not an inline bubble.
      if (parsed.kind === "usage" && !message.structuredAsk) continue;

      if (parsed.kind === "tool" && !message.structuredAsk) {
        const last = result[result.length - 1];

        if (
          last?.kind === "tools" &&
          (!compact ||
            (parsed.tool.status === "failed") ===
              (last.tools[0].status === "failed"))
        ) {
          last.tools.push({ ...parsed.tool, message });
        } else {
          result.push({
            kind: "tools",
            key: message.id,
            tools: [{ ...parsed.tool, message }],
          });
        }

        continue;
      }

      result.push({ kind: "message", message, parsed });
    }

    return result;
  }, [messages, compact]);
  const repeated = useMemo(() => repeatedUserIds(messages), [messages]);
  const { historyBlocks, currentBlocks } = useMemo(
    () =>
      entirePageCleared
        ? { historyBlocks: blocks, currentBlocks: [] }
        : splitBlocksOnLatestClear(blocks),
    [blocks, entirePageCleared],
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const lastToolGroupKey = useMemo(() => {
    for (let index = currentBlocks.length - 1; index >= 0; index -= 1) {
      const block = currentBlocks[index];

      if (block.kind === "tools") return block.key;
    }

    return null;
  }, [currentBlocks]);

  function renderMessage(
    message: TranscriptMessage,
    parsed: ParsedScratchMessage,
    customMessage: ReactElement | null | undefined,
  ): ReactElement | null {
    const ask = message.structuredAsk;

    if (ask) {
      if (structuredAskActor && !ask.closed)
        return (
          <RunStructuredAskCard
            key={message.id}
            answer={ask.answer}
            assignedContinuation={ask.assignedDisposition}
            canAct={structuredAskActor.canAct}
            canRetryDelivery={ask.canRetryDelivery}
            declarationFingerprint={ask.declarationFingerprint}
            packageAnswerDelivery={ask.packageAnswerDelivery}
            pendingDelivery={ask.pendingDelivery}
            requestId={ask.id}
            runId={structuredAskActor.runId}
            schema={ask.schema}
            title={ask.prompt}
            userId={structuredAskActor.userId}
            onRespond={structuredAskActor.refresh}
          />
        );

      return (
        <StructuredAskCard
          key={message.id}
          answer={ask.answer}
          awaitingDelivery={ask.pendingDelivery}
          closed={ask.closed}
          declarationFingerprint={ask.declarationFingerprint}
          packageAnswerDelivery={ask.packageAnswerDelivery}
          requestKey={ask.id}
          runId={structuredAskActor?.runId}
          schema={ask.schema}
          title={ask.prompt}
          userId={structuredAskActor?.userId ?? ""}
        />
      );
    }
    if (customMessage) return <div key={message.id}>{customMessage}</div>;
    const attachments = renderAttachments?.(message.id) ?? null;

    if (parsed.kind === "thought") {
      return (
        <ThoughtBlock key={message.id} labels={labels} text={parsed.text} />
      );
    }

    if (parsed.kind === "compaction") {
      return <CompactionRow key={message.id} marker={parsed} />;
    }

    if (parsed.kind === "permission") {
      return (
        <div
          key={message.id}
          className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11.5px] text-amber"
        >
          {parsed.prompt}
        </div>
      );
    }

    if (parsed.kind === "hook_trip") {
      return (
        <div
          key={message.id}
          className="rounded-lg border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11.5px] text-danger"
          data-testid="scratch-hook-trip-notice"
        >
          {labels.hookTrip?.({
            rule: parsed.rule,
            disposition: parsed.disposition,
          }) ?? `Guardrail tripped: ${parsed.rule}`}
        </div>
      );
    }

    if (parsed.kind === "flow_action_result") {
      return (
        <div key={message.id}>
          {renderFlowActionResult?.(parsed.payload) ?? (
            <DefaultFlowActionResultCard payload={parsed.payload} />
          )}
        </div>
      );
    }

    if (parsed.kind === "legacy") {
      return <LegacyRow key={message.id} labels={labels} text={parsed.text} />;
    }

    const hasText = parsed.kind === "text" && parsed.text.trim().length > 0;

    if (!hasText && !attachments && !message.preview) return null;

    const bodyText = hasText ? parsed.text : "";
    const useMarkdown = hasText && parsed.markdown;
    const isUser = message.role === "user";

    if (isUser && (message.preview || isLongUserText(message.content))) {
      return (
        <UserMessage
          key={JSON.stringify([
            message.id,
            message.content,
            message.preview?.fullContentHref,
          ])}
          action={renderUserMessageAction?.(message.id)}
          attachments={attachments}
          compact={compact}
          labels={labels}
          message={message}
          repeated={repeated.has(message.id)}
          userLabel={userLabel}
        />
      );
    }
    const fullContentHref = message.preview?.fullContentHref;
    const copyText = fullContentHref
      ? async (signal: AbortSignal) => {
          const original = await readFullTranscriptContent(
            fullContentHref,
            signal,
          );

          return assistantMessageText(original);
        }
      : bodyText;
    const deliveryBadge =
      isUser &&
      (message.delivery === "queued" || message.delivery === "steered") &&
      labels.deliveryBadge
        ? labels.deliveryBadge(message.delivery)
        : null;
    const repairTurnBadge =
      isUser && message.outputRepairTurn
        ? (labels.outputRepairTurnBadge?.(message.outputRepairTurn) ??
          `Repair ${message.outputRepairTurn.round} of ${message.outputRepairTurn.maxTurns}`)
        : null;

    return (
      <article
        key={message.id}
        className={clsx(
          "group max-w-[88%] rounded-lg border px-3 py-2.5",
          "min-w-0 overflow-hidden break-words",
          isUser
            ? "ml-auto border-amber-line bg-amber-soft text-ink"
            : "border-line bg-paper text-ink",
        )}
      >
        <div className="mb-1 flex min-w-0 flex-wrap items-center justify-between gap-3 font-mono text-[10px] uppercase tracking-[0.08em] text-mute">
          <span className="min-w-0 truncate">
            {isUser
              ? (userLabel ?? message.role)
              : (assistantLabel ?? message.role)}
          </span>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {repairTurnBadge ? (
              <span
                className="rounded-full border border-amber-line bg-paper px-2 py-0.5 normal-case tracking-normal text-amber"
                data-repair-mode={message.outputRepairTurn?.sessionMode}
                data-repair-round={message.outputRepairTurn?.round}
                data-testid="transcript-repair-turn-badge"
              >
                {repairTurnBadge}
              </span>
            ) : null}
            {deliveryBadge ? (
              <span
                className="rounded-full border border-amber-line bg-paper px-2 py-0.5 normal-case tracking-normal text-amber"
                data-delivery={message.delivery}
                data-testid="scratch-delivery-badge"
              >
                {deliveryBadge}
              </span>
            ) : null}
            {bodyText || fullContentHref ? (
              <CopyButton
                key={fullContentHref}
                labels={labels}
                text={copyText}
              />
            ) : null}
            {isUser ? renderUserMessageAction?.(message.id) : null}
            {message.createdAt ? (
              <span suppressHydrationWarning>
                {new Date(message.createdAt).toLocaleString()}
              </span>
            ) : null}
          </div>
        </div>
        {bodyText ? (
          useMarkdown ? (
            <Markdown text={bodyText} />
          ) : (
            <p className="whitespace-pre-wrap break-words text-[13px] leading-[1.55]">
              {compact && isUser && bodyText.includes("## Packaged skills") ? (
                <CompactUserText text={bodyText} />
              ) : (
                bodyText
              )}
            </p>
          )
        ) : null}
        {attachments}
      </article>
    );
  }

  function renderAnchoredBlock(block: TranscriptBlock): ReactElement | null {
    if (block.kind === "tools")
      return (
        <ToolGroup
          key={block.key}
          autoOpen={mode === "detailed" || (running && block.key === lastToolGroupKey)}
          compact={compact}
          expansion={expansion}
          labels={labels}
          tools={block.tools}
        />
      );
    const { message } = block;
    const parsed = block.parsed;
    const customMessage = message.structuredAsk
      ? undefined
      : renderCustomMessage?.(message.id);
    const row = renderMessage(message, parsed, customMessage);
    const canRenderActions =
      row &&
      !message.structuredAsk &&
      !customMessage &&
      parsed.kind === "text" &&
      (parsed.text.trim() || message.preview) &&
      !isScratchTranscriptClearCommand(message.content);

    const footer =
      renderMessageFooter?.(block.message) ??
      [
        block.message.injectedMemory,
        ...(block.message.additionalInjectedMemory ?? []),
      ].map((memory) =>
        memory && memory.items.length > 0 ? (
          <InjectedMemoryDisclosure
            key={memory.snapshotId}
            block={memory}
            className={clsx(
              "mt-2 max-w-[88%]",
              block.message.role === "user" && "ml-auto",
            )}
          />
        ) : null,
      );

    return (
      <div
        key={block.message.id}
        className="min-w-0"
        data-transcript-message-id={block.message.id}
      >
        {row}
        <PreviewNotice labels={labels} message={block.message} />
        {footer}
        {canRenderActions ? renderMessageActions?.(message) : null}
      </div>
    );
  }

  function renderRows(rows: TranscriptBlock[]): (ReactElement | null)[] {
    return (compact ? groupAgentActivity(rows) : rows).map((block) => {
      if (block.kind === "activity") {
        const open = block.ids.some((id) => activities.groups[id]);

        return (
          <AgentActivityGroup
            key={block.ids[0]}
            ids={block.ids}
            open={open}
            renderActivity={() => block.blocks.map(renderAnchoredBlock)}
            onToggle={() => activities.toggleGroup(block.ids, !open)}
          />
        );
      }

      return renderAnchoredBlock(block);
    });
  }

  return (
    <div
      className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden px-4 py-4 [&>*]:shrink-0"
      data-transcript-list=""
    >
      {historyBlocks.length > 0 ? (
        <div
          className="rounded-lg border border-dashed border-line bg-ivory/40 px-3 py-2"
          data-testid="scratch-cleared-history"
        >
          <button
            aria-expanded={historyOpen}
            className="flex w-full items-center gap-2 text-left font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-mute"
            type="button"
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <span>{historyOpen ? "▾" : "▸"}</span>
            {clearedHistoryLabel(labels, historyBlockCount(historyBlocks))}
          </button>
          {historyOpen ? (
            <div className="mt-3 flex min-w-0 flex-col gap-3">
              {renderRows(historyBlocks)}
            </div>
          ) : null}
        </div>
      ) : null}
      {renderRows(currentBlocks)}
    </div>
  );
}
