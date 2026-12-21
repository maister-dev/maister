import "server-only";

import type { Db } from "./db";
import type { PromptOwner } from "./prompt-owner-contract";
import type { CommandApplicationError } from "./types";
import type { ExecutionCommand, ExecutionEvent } from "@/lib/db/schema";

import { PromptOwnerInvariantError } from "./prompt-owner-errors";

import { MaisterError } from "@/lib/errors";

export type PromptOwnerDisposition = "applied" | "superseded";
export type PromptOwnerOutcome =
  | {
      state: "succeeded";
      response: Readonly<Record<string, unknown>>;
      events: AsyncIterable<ExecutionEvent>;
    }
  | {
      state: "failed" | "fenced";
      error: Readonly<Record<string, unknown>>;
    };

export type PreparedPromptOwner = Readonly<{
  /** DB-only: lock the domain authority in its usual order and recheck its
   * exact generation before writing. Persist any successor readiness here.
   * The application marker is committed by the caller in this transaction.
   */
  apply: (tx: Db) => Promise<PromptOwnerDisposition>;
  /** Optional cleanup hint after commit. Durable domain/GC state must also
   * recover this work if the process dies before the hint runs. */
  afterCommit?: () => Promise<void>;
}>;

type Preparation<O extends PromptOwner> = Readonly<{
  db: Db;
  owner: O;
  command: Readonly<ExecutionCommand>;
  outcome: PromptOwnerOutcome;
  signal: AbortSignal;
  onProgress?: (stage: string) => void;
}>;

export type PromptOwnerFailurePreparation<O extends PromptOwner = PromptOwner> =
  Readonly<{
    db: Db;
    owner: O;
    command: Readonly<ExecutionCommand>;
    error: CommandApplicationError;
    signal: AbortSignal;
    onProgress?: (stage: string) => void;
  }>;

export type PromptOwnerAdapter = Readonly<{
  kind: PromptOwner["kind"];
  prepare: (input: Preparation<PromptOwner>) => Promise<PreparedPromptOwner>;
  prepareFailure?: (
    input: PromptOwnerFailurePreparation,
  ) => Promise<PreparedPromptOwner>;
}>;
export type PromptOwnerRegistry = ReadonlyMap<
  PromptOwner["kind"],
  PromptOwnerAdapter
>;

/** Application modules register typed adapters here without loading
 * the command output and transport layer. */
export function definePromptOwnerAdapter<K extends PromptOwner["kind"]>(
  kind: K,
  prepare: (
    input: Preparation<Extract<PromptOwner, { kind: K }>>,
  ) => Promise<PreparedPromptOwner>,
  prepareFailure?: (
    input: PromptOwnerFailurePreparation<Extract<PromptOwner, { kind: K }>>,
  ) => Promise<PreparedPromptOwner>,
): PromptOwnerAdapter {
  return {
    kind,
    ...(prepareFailure
      ? {
          prepareFailure: (input: PromptOwnerFailurePreparation) => {
            if (input.owner.kind !== kind)
              throw new PromptOwnerInvariantError("adapter_kind");

            return prepareFailure({
              ...input,
              owner: input.owner as Extract<PromptOwner, { kind: K }>,
            });
          },
        }
      : {}),
    prepare: (input) => {
      if (input.owner.kind !== kind)
        throw new PromptOwnerInvariantError("adapter_kind");

      return prepare({
        ...input,
        // The runtime discriminator above narrows the generic family.
        owner: input.owner as Extract<PromptOwner, { kind: K }>,
      });
    },
  };
}

export function createPromptOwnerRegistry(
  adapters: readonly PromptOwnerAdapter[],
): PromptOwnerRegistry {
  const registry = new Map(adapters.map((adapter) => [adapter.kind, adapter]));

  if (registry.size !== adapters.length)
    throw new MaisterError("CONFIG", "prompt owner adapters must be unique");

  return registry;
}
