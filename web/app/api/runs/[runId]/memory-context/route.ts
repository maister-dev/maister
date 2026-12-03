import "server-only";

import { randomUUID } from "node:crypto";

import { type NextRequest, type NextResponse } from "next/server";

import { privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import {
  authorizeRunMemoryContextAccess,
  loadRunInjectedMemoryForViewer,
} from "@/lib/brain/injected-memory-read";
import { getDb } from "@/lib/db/client";
import { parsePeekRunId, peekFailure } from "@/lib/runs/peek-http";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const requestId = randomUUID();

  try {
    const user = await requireActiveSession();
    const { runId } = await context.params;
    const validRunId = parsePeekRunId(runId);

    await authorizeRunMemoryContextAccess(getDb(), user.id, validRunId);

    const body = await loadRunInjectedMemoryForViewer(
      getDb(),
      user.id,
      validRunId,
    );

    await authorizeRunMemoryContextAccess(getDb(), user.id, validRunId);
    return privateJson(body);
  } catch (error) {
    return peekFailure(error, {
      requestId,
      operation: "run_memory_context",
    });
  }
}
