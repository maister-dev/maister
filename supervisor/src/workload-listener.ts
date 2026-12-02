import type { FastifyInstance } from "fastify";

import { fstatSync } from "node:fs";

const activationFd = 3;
const activationName = "maister-workload";

export function inheritedWorkloadSocket(): number {
  const { LISTEN_PID, LISTEN_FDS, LISTEN_FDNAMES } = process.env;
  if (
    LISTEN_PID !== String(process.pid) ||
    LISTEN_FDS !== "1" ||
    LISTEN_FDNAMES !== activationName ||
    !fstatSync(activationFd).isSocket()
  ) {
    throw new Error(
      "Workload mode requires one inherited maister-workload socket",
    );
  }
  delete process.env.LISTEN_PID;
  delete process.env.LISTEN_FDS;
  delete process.env.LISTEN_FDNAMES;
  return activationFd;
}

export async function listenOnWorkloadSocket(
  app: FastifyInstance,
  fd: number,
): Promise<void> {
  await app.ready();
  // Use the native listener because Fastify's address logger requires a socket
  // path, which Node cannot report for an inherited Unix descriptor.
  const { server } = app;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      if (server.address() !== null) {
        server.close();
        reject(
          new Error(
            "The inherited maister-workload socket must be Unix domain",
          ),
        );
        return;
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ fd });
  });
}
