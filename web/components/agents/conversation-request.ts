import type { previewConversation } from "@/lib/agent-conversations/intake";
import type { readTurnSource } from "@/lib/agent-conversations/citations";

export type Preview = Awaited<ReturnType<typeof previewConversation>>;
export type AuthorizedSource = Awaited<ReturnType<typeof readTurnSource>>;

export function conversationBase(slug: string, agentId: string): string {
  return `/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}`;
}

export function runDiscussionKind(run: {
  completedTask?: boolean;
  executionRole?: "primary" | "auxiliary" | null;
  status: string;
}): "completed_attempt" | "settled_run" {
  return run.completedTask &&
    run.executionRole === "primary" &&
    run.status === "Done"
    ? "completed_attempt"
    : "settled_run";
}

export type ConversationFailure =
  | "blocked"
  | "unavailable"
  | "smaller"
  | "busy"
  | "stale"
  | "threadFull"
  | "unsupported"
  | "uncertain"
  | "failed";

function failure(
  status: number,
  reason: string | undefined,
): ConversationFailure {
  if ([401, 403, 404].includes(status)) return "unavailable";
  if (reason === "thread_limit_exceeded") return "threadFull";
  if (reason === "unsupported_scope") return "unsupported";
  if (
    reason === "context_budget_exceeded" ||
    reason === "selection_limit_exceeded" ||
    status === 413
  )
    return "smaller";
  if (reason === "active_turn_exists" || reason === "host_pressured")
    return "busy";
  if (status === 409) return "stale";
  if (
    status === 422 ||
    (status === 503 &&
      (reason === "execution_host_unavailable" ||
        reason === "native_subagent_prohibition_unproven"))
  )
    return "blocked";

  return status >= 500 ? "uncertain" : "failed";
}

/** Keep protected data and diagnostic messages out of URLs and telemetry. */
export async function conversationCommand<T>(
  endpoint: string,
  body: object,
  signal: AbortSignal,
  options: { key?: string; method?: "POST" | "PATCH" } = {},
): Promise<{ ok: true; value: T } | { ok: false; error: ConversationFailure }> {
  try {
    const response = await fetch(endpoint, {
      method: options.method ?? "POST",
      headers: {
        "Content-Type": "application/json",
        ...(options.key ? { "Idempotency-Key": options.key } : {}),
      },
      signal,
      cache: "no-store",
      body: JSON.stringify(body),
    });

    if (response.ok) return { ok: true, value: await response.json() };
    const error: { details?: { reason?: string } } | null = await response
      .json()
      .catch(() => null);

    return {
      ok: false,
      error: failure(response.status, error?.details?.reason),
    };
  } catch (error) {
    if (
      !signal.aborted &&
      !(error instanceof TypeError || error instanceof SyntaxError)
    )
      throw error;

    return { ok: false, error: "uncertain" };
  }
}
