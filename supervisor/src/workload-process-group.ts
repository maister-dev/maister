import type { ProcessGroupObservation } from "../../runtime/process-group";

import * as posix from "../../runtime/process-group";

import { windowsJobState } from "./windows-process-job";

export type { ProcessGroupObservation };

export function processGroupAbsent(
  group: number,
  ownerToken?: string,
): boolean | null {
  if (process.platform !== "win32")
    return ownerToken === undefined ? posix.processGroupAbsent(group) : null;
  const state = windowsJobState(ownerToken);

  return state === "unavailable" ? null : state === "retired";
}

export async function inspectProcessGroup(
  group: number,
  timeoutMs = 5_000,
  ownerToken?: string,
): Promise<ProcessGroupObservation> {
  if (process.platform !== "win32")
    return ownerToken === undefined
      ? posix.inspectProcessGroup(group, timeoutMs)
      : { state: "unavailable" };
  if (!Number.isSafeInteger(group) || group <= 0)
    return { state: "unavailable" };
  const state = windowsJobState(ownerToken, timeoutMs);

  return state === "active" ? { state, states: ["job"] } : { state };
}
