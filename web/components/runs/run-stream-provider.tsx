"use client";

import type { ReactNode } from "react";
import type { UseRunStreamResult } from "@/lib/use-run-stream";

import { createContext, useContext, useMemo } from "react";

import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { useRunStream } from "@/lib/use-run-stream";

type RunStreamContextValue = {
  runId: string;
  stream: UseRunStreamResult;
};

export const InspectorVisibilityContext = createContext(true);

/** Only content-free isolation ticks are shared across assignment Runs. */
export const SharedIsolationStreamContext = createContext<{
  runIds: readonly string[];
  stream: UseRunStreamResult;
  onRetired: (runId: string) => void;
} | null>(null);

const RunStreamContext = createContext<RunStreamContextValue | null>(null);

export function RunStreamProvider({
  children,
  runId,
  runStatus,
}: {
  children: ReactNode;
  runId: string;
  runStatus: string;
}): ReactNode {
  const stream = useRunStream(isLiveRunStatus(runStatus) ? runId : null, {
    retain: false,
    inspector: true,
  });

  return (
    <RunStreamValueProvider runId={runId} stream={stream}>
      {children}
    </RunStreamValueProvider>
  );
}

export function RunStreamValueProvider({
  runId,
  stream,
  children,
}: {
  runId: string;
  stream: UseRunStreamResult;
  children: ReactNode;
}): ReactNode {
  const value = useMemo(() => ({ runId, stream }), [runId, stream]);

  return (
    <RunStreamContext.Provider value={value}>
      {children}
    </RunStreamContext.Provider>
  );
}

export function useRunPageStream(
  runId: string,
  live: boolean,
  options?: { inspector?: boolean },
): UseRunStreamResult {
  const context = useContext(RunStreamContext);
  const fallback = useRunStream(
    context?.runId === runId ? null : live ? runId : null,
    {
      retain: false,
      inspector: options?.inspector,
    },
  );

  if (context?.runId === runId) return context.stream;

  return fallback;
}
