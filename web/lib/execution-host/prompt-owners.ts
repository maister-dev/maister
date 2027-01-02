import "server-only";

import type { Db } from "./db";
import type {
  PreparedPromptOwner,
  PromptOwnerAdapter,
  PromptOwnerOutcome,
  PromptOwnerRegistry,
} from "./prompt-owner-adapter";
import type { ExecutionCommand, ExecutionEvent } from "@/lib/db/schema";

import { eq } from "drizzle-orm";

import { commandStreamLost } from "./events/stream-health";
import { isConversationPromptOwner, PromptOwnerSchema } from "./prompt-owner-contract";
import { readPromptOutput } from "./prompt-output";
import {
  PromptOwnerDeferred,
  PromptOwnerInvariantError,
} from "./prompt-owner-errors";

import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

export {
  PromptOwnerDeferred,
  PromptOwnerInvariantError,
} from "./prompt-owner-errors";

export {
  createPromptOwnerRegistry,
  definePromptOwnerAdapter,
  type PreparedPromptOwner,
  type PromptOwnerAdapter,
  type PromptOwnerDisposition,
  type PromptOwnerFailurePreparation,
  type PromptOwnerOutcome,
  type PromptOwnerRegistry,
} from "./prompt-owner-adapter";

/** ADR-167 D5 amendment (D-B9): absence is never proof. A turn settled from
 * the host's span has no canonical terminal row until the canonical event
 * confirms it; a check that reads that row waits instead of reading "none". */
export function assertTerminalEventConfirmed(
  command: Readonly<{
    terminalEventId: string | null;
    settledFrom: string | null;
  }>,
): void {
  if (command.terminalEventId === null && command.settledFrom === "host_span")
    throw new PromptOwnerDeferred("terminal_event_unconfirmed");
}

/** The Run marker decides authority before looking at caller-supplied adapters.
 * Both successful and exhausted claims take the same private application path.
 */
export async function promptOwnerForCommand(
  db: Db,
  command: ExecutionCommand,
  registry: PromptOwnerRegistry,
): Promise<PromptOwnerAdapter | undefined> {
  if (!command.ownerKind) return undefined;
  const [run] = await db.select({ conversationId: runs.agentConversationId })
    .from(runs).where(eq(runs.id, command.runId));

  if (!run) return undefined;
  if (run.conversationId !== null) {
    const owner = PromptOwnerSchema.safeParse({ kind: command.ownerKind, ref: command.ownerRef });

    if (!owner.success || !isConversationPromptOwner(owner.data, command.logicalOperationKey))
      return undefined;
  }

  return registry.get(command.ownerKind);
}

/** ADR-167 D5 amendment: a turn settled from the host's span can reach its
 * owner before canonical ingest reaches the terminal event, and the span may
 * be unreadable by then. That output is late, not failed, while the stream can
 * still deliver it — so it defers without counting. Once the stream is lost
 * nothing will deliver it, and the refusal counts toward poisoning: that is the
 * bound. */
async function frontierDeferral(
  db: Db,
  commandId: string,
  error: unknown,
): Promise<unknown> {
  if (
    isMaisterError(error) &&
    error.details?.reason === "required_output_incomplete" &&
    error.details?.causeCode === "event_frontier" &&
    !(await commandStreamLost({ db, commandId }))
  )
    return new PromptOwnerDeferred("event_frontier_pending");

  return error;
}

/** Network reads and full output verification happen before the DB apply
 * transaction. Returning after a prefix of the event iterator cannot apply.
 */
export async function preparePromptOwner(input: {
  db: Db;
  command: ExecutionCommand;
  registry: PromptOwnerRegistry;
  signal: AbortSignal;
  onProgress?: (stage: string) => void;
}): Promise<PreparedPromptOwner> {
  const { db, command, signal } = input;
  const parsed = PromptOwnerSchema.safeParse({
    kind: command.ownerKind,
    ref: command.ownerRef,
  });

  if (!parsed.success) throw new PromptOwnerInvariantError("owner_shape");
  const owner = parsed.data;
  const adapter = await promptOwnerForCommand(db, command, input.registry);

  if (!adapter) throw new PromptOwnerInvariantError("adapter_missing");
  let outputComplete = command.state !== "succeeded";
  let outputEvents: AsyncGenerator<ExecutionEvent> | null = null;
  let outcome: PromptOwnerOutcome;

  if (command.state === "succeeded") {
    input.onProgress?.("output");
    const output = await readPromptOutput({
      db,
      commandId: command.id,
      signal,
    }).catch(async (error: unknown) => {
      throw await frontierDeferral(db, command.id, error);
    });
    const events = async function* (): AsyncGenerator<ExecutionEvent> {
      try {
        for await (const event of output.events) {
          signal.throwIfAborted();
          input.onProgress?.("output");
          yield event;
        }
      } catch (error) {
        throw await frontierDeferral(db, command.id, error);
      }
      outputComplete = true;
    };

    outputEvents = events();
    outcome = {
      state: "succeeded",
      response: output.response,
      events: outputEvents,
    };
  } else if (command.state === "failed" || command.state === "fenced") {
    if (!command.lastError)
      throw new PromptOwnerInvariantError("terminal_error_missing");
    outcome = { state: command.state, error: command.lastError };
  } else throw new PromptOwnerInvariantError("terminal_missing");
  try {
    input.onProgress?.("owner_prepare");
    const prepared = await adapter.prepare({
      db,
      command,
      owner,
      outcome,
      signal,
      onProgress: input.onProgress,
    });

    signal.throwIfAborted();
    if (!outputComplete)
      throw new PromptOwnerInvariantError("output_not_consumed");

    return prepared;
  } finally {
    if (!outputComplete && outputEvents) await outputEvents.return(undefined);
  }
}
