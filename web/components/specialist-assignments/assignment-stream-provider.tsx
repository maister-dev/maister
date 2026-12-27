"use client";

import type { ReactNode } from "react";

import { useCallback, useState } from "react";

import {
  RunStreamValueProvider,
  SharedIsolationStreamContext,
} from "@/components/runs/run-stream-provider";
import { useRunWorkbenchStream } from "@/lib/use-run-workbench-stream";

type Props = {
  assignmentId: string;
  liveRunId: string | null;
  retirementRunIds: readonly string[];
  children: ReactNode;
};

export function AssignmentStreamProvider({
  assignmentId,
  liveRunId,
  retirementRunIds,
  children,
}: Props): ReactNode {
  const [retired, setRetired] = useState<readonly string[]>([]);
  const pending = retirementRunIds.filter((id) => !retired.includes(id));
  const anchor = liveRunId ?? pending[0] ?? null;
  const { main } = useRunWorkbenchStream(anchor, null, {
    inspector: false,
    isolation: true,
    isolationAssignment: assignmentId,
  });
  const onRetired = useCallback((runId: string) => {
    setRetired((current) =>
      current.includes(runId) ? current : [...current, runId],
    );
  }, []);

  return (
    <RunStreamValueProvider runId={liveRunId ?? ""} stream={main}>
      <SharedIsolationStreamContext.Provider
        value={{ runIds: pending, stream: main, onRetired }}
      >
        {children}
      </SharedIsolationStreamContext.Provider>
    </RunStreamValueProvider>
  );
}
