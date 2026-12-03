import "server-only";

import type {
  ExecutionHostTransport,
  RuntimeObjectContentStream,
} from "./contracts";
import type { ImmutableObjectReference } from "../../../runtime/command-evidence";

import { setTimeout as delay } from "node:timers/promises";

import pino from "pino";

import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "runtime-object-content",
  level: process.env.LOG_LEVEL ?? "info",
});

export const OBJECT_CONTENT_READ_ATTEMPTS = 5;
const BUSY_READ_BACKOFF_MS = 100;

/** Retry immutable object GETs refused by a bounded host or relay lane. */
export async function openRuntimeObjectContent(input: {
  transport: ExecutionHostTransport;
  objectId: string;
  context: { eventId: string } | { commandId: string };
  signal: AbortSignal;
  expectedReference?: ImmutableObjectReference;
}): Promise<RuntimeObjectContentStream> {
  const { transport, objectId, context, signal, expectedReference } = input;

  return retryBusyRuntimeObjectRead(
    () => transport.openRuntimeObjectContent(objectId, { signal, expectedReference }),
    { ...context, objectId },
    signal,
  );
}

export async function retryBusyRuntimeObjectRead<T>(
  read: () => Promise<T>,
  context: { objectId: string } & ({ eventId: string } | { commandId: string } | { runId: string }),
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      signal?.throwIfAborted();
      return await read();
    } catch (error) {
      if (
        signal?.aborted ||
        !isMaisterError(error) ||
        (error.details?.reason !== "command_in_progress" &&
          error.details?.reason !== "execution_host_read_pressure")
      )
        throw error;
      log.warn(
        {
          ...context,
          attempt,
          reason: error.details.reason,
          exhausted: attempt >= OBJECT_CONTENT_READ_ATTEMPTS,
        },
        "runtime-object-content-read-busy",
      );
      if (attempt >= OBJECT_CONTENT_READ_ATTEMPTS)
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "runtime object read capacity remained busy after bounded retries",
          {
            cause: error,
            details: {
              ...context,
              reason: "runtime_object_read_busy",
              attempts: attempt,
              causeCode: error.code,
              causeReason: error.details.reason,
              causeMessage: error.message,
              causeDetails: error.details,
            },
          },
        );
      await delay(BUSY_READ_BACKOFF_MS * attempt, undefined, { signal });
    }
  }
}
