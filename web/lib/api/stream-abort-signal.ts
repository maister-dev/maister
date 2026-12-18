import "server-only";

// Both Fetch's request follower and AbortSignal.any can use weak references.
// A response may outlive its Request. Keep the source signals reachable for
// exactly the lifetime of the combined signal, without adding abort listeners.
const streamSources = new WeakMap<AbortSignal, readonly AbortSignal[]>();

export function streamAbortSignal(first: AbortSignal, second: AbortSignal): AbortSignal {
  const sources = [first, second];
  const signal = AbortSignal.any(sources);

  streamSources.set(signal, sources);

  return signal;
}
