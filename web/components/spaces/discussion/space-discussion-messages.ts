import type {
  SpaceDiscussionMessageDTO,
  SpaceDiscussionTurnDTO,
} from "@/lib/spaces/types";

export function mergeDiscussionMessages(
  current: readonly SpaceDiscussionMessageDTO[],
  incoming: readonly SpaceDiscussionMessageDTO[],
): SpaceDiscussionMessageDTO[] {
  const byId = new Map(current.map((message) => [message.id, message]));

  for (const message of incoming) {
    byId.set(message.id, message);
  }

  return [...byId.values()].sort((a, b) => {
    const aSeq = BigInt(a.seq);
    const bSeq = BigInt(b.seq);

    return aSeq < bSeq ? -1 : aSeq > bSeq ? 1 : 0;
  });
}

export function isRetryableTurnStatus(
  status: SpaceDiscussionTurnDTO["status"],
): boolean {
  return (
    status === "failed" ||
    status === "cancelled" ||
    status === "timed_out" ||
    status === "stale_scope"
  );
}
