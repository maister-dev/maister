import type { SupervisorEvent } from "@/lib/supervisor-client";

type StreamQueue = {
  scripted: boolean;
  push: (event: SupervisorEvent) => void;
  close: () => void;
  next: (signal?: AbortSignal) => Promise<SupervisorEvent | null>;
};

function createStreamQueue(): StreamQueue {
  const events: SupervisorEvent[] = [];
  const waiters = new Set<() => void>();
  let closed = false;

  function wake(): void {
    for (const waiter of waiters) waiter();
  }

  return {
    scripted: false,
    push(event) {
      events.push(event);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async next(signal) {
      for (;;) {
        const event = events.shift();

        if (event) return event;
        if (closed || signal?.aborted) return null;
        const ready = Promise.withResolvers<void>();

        const resume = (): void => ready.resolve();

        waiters.add(resume);
        signal?.addEventListener("abort", resume, { once: true });
        try {
          await ready.promise;
        } finally {
          waiters.delete(resume);
          signal?.removeEventListener("abort", resume);
        }
      }
    },
  };
}

export function createSessionStreams(): (sessionId: string) => StreamQueue {
  const streams = new Map<string, StreamQueue>();

  return (sessionId) => {
    const existing = streams.get(sessionId);

    if (existing) return existing;
    const queue = createStreamQueue();

    streams.set(sessionId, queue);

    return queue;
  };
}
