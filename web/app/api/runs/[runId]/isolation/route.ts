import { getDb } from "@/lib/db/client";
import { readRunIsolationProjectionForViewer } from "@/lib/execution-isolation/run-projection-access";
import { parsePeekRunId, peekResponse } from "@/lib/runs/peek-http";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<Response> {
  return peekResponse("snapshot", async (userId) => ({
    isolation: await readRunIsolationProjectionForViewer(
      getDb(),
      userId,
      parsePeekRunId((await params).runId),
    ),
  }));
}
