export type WaitHeadObservationRequest = {
  waitId: string;
  workspaceGeneration: number;
  register?: true;
};

export function isWaitHeadRequest(
  value: unknown,
): value is WaitHeadObservationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return (
    typeof body.waitId === "string" &&
    /^[0-9a-f]{64}$/.test(body.waitId) &&
    typeof body.workspaceGeneration === "number" &&
    Number.isSafeInteger(body.workspaceGeneration) &&
    body.workspaceGeneration > 0 &&
    (Object.hasOwn(body, "register")
      ? body.register === true && Object.keys(body).length === 3
      : Object.keys(body).length === 2)
  );
}

export type WaitHeadObservation = { headSha: string };

export const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
