import type { KeyObject } from "node:crypto";
import type { ExecutionHostControl } from "../../../runtime/execution-host-control";
import type { ExecutionDeliveryScope } from "../../../runtime/execution-host-http-proof";

import { join } from "node:path";

import { deliveryAuthorization, deliveryRequestPaths } from "../../../runtime/execution-host-http-proof";
import { LOCAL_SLOT_CLAIMS_CAPABILITY, readSlotReleaseReply } from "../../../runtime/execution-host-slot-claims";
import { withSqliteFileLock } from "../sqlite-file-lock";
import { readConnectorReply } from "./enrollment";
import { assertConnectorPreparationCapacity, readConnectorState, readLocalSlotClaims, saveLocalSlotClaims } from "./state";

export type SlotAdmission = (command: ExecutionHostControl, signal: AbortSignal) => Promise<void>;

type CapacityScope = ExecutionDeliveryScope & Readonly<{
  effectiveOperations: readonly string[];
  serverTime: string;
}>;

function startingAssignment(command: ExecutionHostControl): string | undefined {
  if (command.operation === "createSession") return command.arguments[0].fence.assignmentId;
  if (command.operation === "sendWorkspacePreparation") return command.arguments[0].owner.assignmentId;
  if (command.operation === "sendWorkspaceWorkload") return command.arguments[1].owner.assignmentId;
  return undefined;
}

export function createLocalSlotAdmission(input: Readonly<{
  directory: string;
  hostId: string;
  origin: string;
  advertisedSlots: number;
  active: CapacityScope;
  privateKey: KeyObject;
}>): SlotAdmission {
  const { active, directory, hostId, origin, privateKey } = input;
  const hostClockOffset = Date.parse(active.serverTime) - performance.now();
  const scope = { sessionId: active.sessionId, generation: active.generation };

  async function readReleased(held: readonly string[], signal: AbortSignal): Promise<ReadonlySet<string>> {
    const request = { ...scope, held };
    const authorization = deliveryAuthorization(scope, "slotReleases", hostClockOffset + performance.now(), request, privateKey);
    const response = await fetch(new URL(deliveryRequestPaths.slotReleases, origin), {
      method: "POST", redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(request),
    });
    const reply = await readConnectorReply(response);
    if (!response.ok) throw new Error(`Web refused slot reconciliation (HTTP ${response.status})`);
    const witness = readSlotReleaseReply(reply);
    if (!witness || witness.sessionId !== scope.sessionId || witness.generation !== scope.generation ||
      witness.released.some((assignmentId) => !held.includes(assignmentId)))
      throw new Error("Slot release proof does not match the active generation and requested claims");
    return new Set(witness.released);
  }

  async function reserve(assignmentId: string, released: ReadonlySet<string>, signal: AbortSignal): Promise<readonly string[] | null> {
    return withSqliteFileLock(join(directory, "connector"), async () => {
      signal.throwIfAborted();
      const state = await readConnectorState(directory);
      if (state.enrollment?.credential?.hostId !== hostId || state.unpaired)
        throw new Error("Local slot ownership belongs to another enrollment");
      const claims = await readLocalSlotClaims(directory, hostId);
      if (claims.held.includes(assignmentId)) return null;
      if (state.paused) throw new Error("The supervisor owner paused new work");
      const held = claims.held.filter((id) => !released.has(id));
      if (held.length >= state.slots) return held;
      await saveLocalSlotClaims(directory, { ...claims, held: [...held, assignmentId] });
      return null;
    });
  }

  return async (command, signal) => {
    const assignmentId = startingAssignment(command);
    if (!assignmentId) return;
    if (!active.effectiveOperations.includes(LOCAL_SLOT_CLAIMS_CAPABILITY)) {
      if (command.operation === "sendWorkspacePreparation")
        await assertConnectorPreparationCapacity(directory, input.advertisedSlots);
      return;
    }
    const held = await reserve(assignmentId, new Set(), signal);
    if (!held) return;
    const released = await readReleased(held, signal);
    if (await reserve(assignmentId, released, signal))
      throw new Error("All of this supervisor's durable slots are occupied");
  };
}
