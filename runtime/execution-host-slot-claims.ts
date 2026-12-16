import type { ExecutionDeliveryScope } from "./execution-host-http-proof";

import { connectorCapabilities } from "./execution-host-profile";

export const LOCAL_SLOT_CLAIMS_CAPABILITY = connectorCapabilities.slots;
export const MAX_LOCAL_SLOT_CLAIMS = 1024;
export const LOCAL_SLOT_PROOF_MAX_BYTES = 96 * 1024;

export type SlotReleaseRequest = ExecutionDeliveryScope & Readonly<{ held: readonly string[] }>;
type SlotReleaseReply = ExecutionDeliveryScope & Readonly<{ released: readonly string[] }>;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const generation = /^[1-9][0-9]{0,18}$/u;

function validateSlotIds<Key extends "held" | "released">(value: unknown, key: Key): Readonly<{
  scope: ExecutionDeliveryScope;
  ids: readonly string[];
}> | null {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, key) || Object.keys(value).length !== 3 ||
    !("sessionId" in value) || !("generation" in value)) return null;
  const { sessionId, generation: revision } = value;
  const ids: unknown = Reflect.get(value, key);
  if (typeof sessionId !== "string" || !uuid.test(sessionId) || typeof revision !== "string" || !generation.test(revision) ||
    !Array.isArray(ids) || ids.length > MAX_LOCAL_SLOT_CLAIMS || new Set(ids).size !== ids.length ||
    !ids.every((id): id is string => typeof id === "string" && uuid.test(id))) return null;
  return { scope: { sessionId, generation: revision }, ids };
}

export function readSlotReleaseRequest(value: unknown): SlotReleaseRequest | null {
  const result = validateSlotIds(value, "held");
  return result && { ...result.scope, held: result.ids };
}

export function readSlotReleaseReply(value: unknown): SlotReleaseReply | null {
  const result = validateSlotIds(value, "released");
  return result && { ...result.scope, released: result.ids };
}
