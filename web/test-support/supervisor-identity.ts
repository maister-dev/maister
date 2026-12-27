import assert from "node:assert/strict";

import { CAPABILITY_PROFILE_HEADER } from "../../runtime/execution-host-address";
import { parseExecutionHostCapabilities } from "../../runtime/structured-ask-capability";

export async function readFixtureSupervisorIdentity(
  url: string,
): Promise<Readonly<{ hostKey: string; storeId: string; bootId: string }>> {
  const response = await fetch(new URL("/capabilities", url), {
    headers: { [CAPABILITY_PROFILE_HEADER]: "2" },
    signal: AbortSignal.timeout(10_000),
  });

  assert.equal(response.status, 200, "Supervisor capabilities request failed");
  const parsed = parseExecutionHostCapabilities(await response.json());

  if (!parsed.ok)
    throw new Error(`Invalid supervisor capabilities: ${parsed.reason}`);
  const { hostKey, storeId, bootId } = parsed.value;

  assert(hostKey && storeId && bootId, "Incomplete supervisor identity");

  return { hostKey, storeId, bootId };
}
