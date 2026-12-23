export type RunStreamLifecycleKind =
  "connecting" | "live" | "reconnecting" | "disconnected" | "closed";

export interface RunStreamLifecycle {
  kind: RunStreamLifecycleKind;
  retryAttempt: number;
}

export type RunStreamLifecycleEvent =
  "opened" | "unexpected_close" | "retrying" | "manual_reconnect" | "terminal";

export const initialRunStreamLifecycle: RunStreamLifecycle = {
  kind: "connecting",
  retryAttempt: 0,
};

export function runStreamCursor(
  frame: { type: string; runSequence?: string },
  eventId: string,
): string | null {
  return frame.runSequence === eventId && /^(0|[1-9][0-9]*)$/.test(eventId)
    ? eventId
    : null;
}

const MAX_RETRY_ATTEMPTS = 3;
const INITIAL_RECONNECT_DELAY_MS = 500;

export function reconnectDelayMs(
  retryAttempt: number,
  lifecycleKind?: RunStreamLifecycleKind,
): number | null {
  if (
    lifecycleKind === "closed" ||
    lifecycleKind === "disconnected" ||
    retryAttempt >= MAX_RETRY_ATTEMPTS
  ) {
    return null;
  }

  return INITIAL_RECONNECT_DELAY_MS * 2 ** retryAttempt;
}

export interface BuildRunStreamUrlOptions {
  context?: boolean;
  inspector?: boolean;
  isolation?: boolean;
}

export function buildRunStreamUrl(
  origin: string,
  runId: string,
  lastEventId: string | number | null,
  replay: boolean,
  options?: BuildRunStreamUrlOptions,
): string {
  const url = new URL(`/api/runs/${encodeURIComponent(runId)}/stream`, origin);

  if (lastEventId !== null) {
    url.searchParams.set("lastEventId", String(lastEventId));
  }
  if (!replay) {
    url.searchParams.set("replay", "0");
  }
  if (options?.context) {
    url.searchParams.set("context", "1");
  }
  if (options?.inspector) {
    url.searchParams.set("inspector", "1");
  }
  if (options?.isolation) {
    url.searchParams.set("isolation", "1");
  }

  return url.toString();
}

export function advanceRunStreamLifecycle(
  lifecycle: RunStreamLifecycle,
  event: RunStreamLifecycleEvent,
): RunStreamLifecycle {
  if (event === "terminal") {
    return { kind: "closed", retryAttempt: 0 };
  }
  if (event === "opened") {
    return { kind: "live", retryAttempt: 0 };
  }
  if (event === "manual_reconnect") {
    return { kind: "connecting", retryAttempt: 0 };
  }
  if (event === "retrying") {
    return { kind: "connecting", retryAttempt: lifecycle.retryAttempt };
  }
  if (lifecycle.retryAttempt >= MAX_RETRY_ATTEMPTS) {
    return { kind: "disconnected", retryAttempt: lifecycle.retryAttempt };
  }

  return {
    kind: "reconnecting",
    retryAttempt: lifecycle.retryAttempt + 1,
  };
}
