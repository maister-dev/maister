import { getEventListeners } from "node:events";

import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { librarianStreamFrames } from "@/lib/librarian/stream";

describe("Librarian stream cancellation before the first snapshot", () => {
  const db = drizzle.mock({ schema });

  it("skips subscription and reads for an already-aborted request", async () => {
    const signal = AbortSignal.abort();
    const subscribe = vi.fn();
    const frames = librarianStreamFrames({
      db,
      ownerId: "owner",
      cursor: null,
      signal,
      subscribe,
    });

    expect(await frames.next()).toEqual({ done: true, value: undefined });
    expect(subscribe).not.toHaveBeenCalled();
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("releases a subscription acquired after the request was cancelled", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const release = vi.fn(async () => {});
    const frames = librarianStreamFrames({
      db,
      ownerId: "owner",
      cursor: null,
      signal: controller.signal,
      subscribe: async () => {
        started.resolve();
        await ready.promise;

        return release;
      },
    });
    const opening = frames.next();

    await started.promise;
    controller.abort();
    ready.resolve();
    expect(await opening).toEqual({ done: true, value: undefined });
    expect(release).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
