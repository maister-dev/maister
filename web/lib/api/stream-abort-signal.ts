import "server-only";

type StreamSources = [Request, AbortSignal] | [AbortSignal, Request];

// On Node 24 the Request owns Fetch's follower controller. Retaining its
// signal alone lets GC sever disconnect propagation before the stream ends.
// Keep both owners reachable through the combined signal without listeners.
const streamSources = new WeakMap<AbortSignal, StreamSources>();

export function streamAbortSignal(...sources: StreamSources): AbortSignal {
  const signal = AbortSignal.any(
    sources.map((source) => ("signal" in source ? source.signal : source)),
  );

  streamSources.set(signal, sources);

  return signal;
}
