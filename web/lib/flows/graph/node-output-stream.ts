import type { RawNodeOutputPayload } from "@/lib/flows/graph/cli-output-path";

import { extractSentinelBlock } from "./node-output";

const OPEN = "```json maister:output";
const CLOSE = "```";

export type SentinelOutput = Readonly<{
  openMatch: number;
  closeMatch: number;
  line: string | null;
  inBlock: boolean;
  block: string | null;
  blockHasLine: boolean;
  blockCount: number;
  payload: RawNodeOutputPayload;
  assistantMessageId: string | null;
}>;

export function emptySentinelOutput(): SentinelOutput {
  return {
    openMatch: 0,
    closeMatch: 0,
    line: "",
    inBlock: false,
    block: "",
    blockHasLine: false,
    blockCount: 0,
    payload: { kind: "absent" },
    assistantMessageId: null,
  };
}

// Match the existing whole-line fence grammar without retaining arbitrarily
// long whitespace. Position length + 1 means a final optional carriage return.
function advanceFence(position: number, marker: string, char: string): number {
  if (position < 0 || position > marker.length) return -1;
  if (position < marker.length)
    return char === marker[position] ? position + 1 : -1;
  if (char === " " || char === "\t") return position;

  return char === "\r" ? position + 1 : -1;
}

function appendBounded(
  current: string | null,
  part: string | null,
  maxBytes: number,
): string | null {
  // UTF-16 code units never exceed their UTF-8 byte length. This bounds storage
  // before allocation; the existing parser enforces the precise UTF-8 limit.
  return current !== null &&
    part !== null &&
    current.length + part.length <= maxBytes
    ? current + part
    : null;
}

function finishLine(state: SentinelOutput, maxBytes: number): SentinelOutput {
  const reset = { ...state, line: "", openMatch: 0, closeMatch: 0 };

  if (!state.inBlock) {
    return state.openMatch >= OPEN.length
      ? { ...reset, inBlock: true, block: "", blockHasLine: false }
      : reset;
  }
  if (state.closeMatch >= CLOSE.length) {
    const blockCount = state.blockCount + 1;
    const payload: RawNodeOutputPayload =
      state.block === null
        ? {
            kind: "invalid",
            reason: `maister:output block exceeds MAISTER_NODE_OUTPUT_MAX_BYTES (${maxBytes})`,
          }
        : extractSentinelBlock(`${OPEN}\n${state.block}\n${CLOSE}`, maxBytes);

    return {
      ...reset,
      inBlock: false,
      block: "",
      blockHasLine: false,
      blockCount,
      payload,
    };
  }

  return {
    ...reset,
    block: appendBounded(
      state.block,
      state.line === null
        ? null
        : `${state.blockHasLine ? "\n" : ""}${state.line}`,
      maxBytes,
    ),
    blockHasLine: true,
  };
}

/** Consume original semantic text, independently of the stdout preview. Only
 * the current bounded line/block and last complete result are retained. An
 * oversized final block is invalid; an unterminated block cannot replace the
 * last complete one. Chunk boundaries do not change fence or JSON semantics.
 */
export function appendSentinelOutput(
  previous: SentinelOutput,
  chunk: string,
  maxBytes: number,
): SentinelOutput {
  let state = previous;
  let start = 0;
  let openMatch = state.openMatch;
  let closeMatch = state.closeMatch;

  for (let index = 0; index < chunk.length; index += 1) {
    const char = chunk[index];

    if (char !== "\n") {
      openMatch = advanceFence(openMatch, OPEN, char);
      closeMatch = advanceFence(closeMatch, CLOSE, char);
      continue;
    }
    state = finishLine(
      {
        ...state,
        openMatch,
        closeMatch,
        line: appendBounded(state.line, chunk.slice(start, index), maxBytes),
      },
      maxBytes,
    );
    openMatch = 0;
    closeMatch = 0;
    start = index + 1;
  }

  return {
    ...state,
    openMatch,
    closeMatch,
    line: appendBounded(state.line, chunk.slice(start), maxBytes),
  };
}

export function finishSentinelOutputWithCount(
  state: SentinelOutput,
  maxBytes: number,
): Readonly<{ payload: RawNodeOutputPayload; blockCount: number }> {
  const finished = finishLine(state, maxBytes);

  return { payload: finished.payload, blockCount: finished.blockCount };
}

export function finishSentinelOutput(
  state: SentinelOutput,
  maxBytes: number,
): RawNodeOutputPayload {
  return finishLine(state, maxBytes).payload;
}

/** Preserve ACP message boundaries when parsing a fence in streamed assistant content. */
export function appendAssistantSentinelOutput(
  previous: SentinelOutput,
  update: unknown,
  text: string,
  maxBytes: number,
): SentinelOutput {
  if (text.length === 0) return previous;
  const id =
    typeof update === "object" &&
    update !== null &&
    "messageId" in update &&
    typeof update.messageId === "string" &&
    update.messageId.length > 0
      ? update.messageId
      : null;

  if (id === null || id === previous.assistantMessageId)
    return appendSentinelOutput(previous, text, maxBytes);
  const flushed = finishLine(previous, maxBytes);
  const next: SentinelOutput = {
    ...emptySentinelOutput(),
    blockCount: flushed.blockCount,
    payload: flushed.payload,
    assistantMessageId: id,
  };

  return appendSentinelOutput(next, text, maxBytes);
}
