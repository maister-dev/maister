import type { Logger } from "pino";
import type { OwnedDarwinSessionProcess } from "../../session-process";
import type {
  DarwinOwnedScopeRegistration,
  DarwinOwnedSessionTransport,
} from "../../session-process-transport";

import { Socket } from "node:net";

import { createOwnedDarwinSessionProcess } from "../../session-process";

/** Storage fixtures model a registered transport with no OS retirement observation. */
export function fixtureOwnedDarwinSession(
  registration: DarwinOwnedScopeRegistration,
  hostSessionId: string,
  logger: Logger,
): OwnedDarwinSessionProcess {
  const io = new Socket();
  const stderr = new Socket();
  const transport: DarwinOwnedSessionTransport = {
    registration,
    io,
    stderr,
    stop() {},
    waitForRetirement: () => new Promise(() => {}),
    async dispose() {
      io.destroy();
      stderr.destroy();
    },
  };

  return createOwnedDarwinSessionProcess(
    transport,
    hostSessionId,
    logger,
    registration.reservation.driver,
  );
}
