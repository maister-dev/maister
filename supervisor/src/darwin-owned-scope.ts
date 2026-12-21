import type { Socket } from "node:net";
import type {
  IsolationRegistration,
  IsolationReservation,
} from "./isolation-store";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { once } from "node:events";

import { workspaceIsolationKey } from "./isolation-store";
import { verifyWorkspaceFileRoot } from "./workspace-file-root";

export type DarwinOwnedScopeRegistration = Readonly<{
  reservation: IsolationReservation;
  registration: Omit<IsolationRegistration, "witness"> & {
    witness: Extract<
      IsolationRegistration["witness"],
      { driver: "darwin_seatbelt" }
    >;
  };
  workerPid: number;
}>;

export type DarwinVerifiedScopeRetirement = Readonly<{
  scope: DarwinOwnedScopeRegistration;
  terminal:
    | Readonly<{ exitCode: 0 | 137; signal: null }>
    | Readonly<{ exitCode: null; signal: "SIGKILL" }>;
  authorizationSent: boolean;
}>;

export type DarwinOwnedScopeLifecycle = Readonly<{
  requestRetirement: () => void;
  recordVerifiedRetirement: (retirement: DarwinVerifiedScopeRetirement) => void;
  holdUncertainRetirement: () => void;
}>;

export type DarwinOwnedScopeOwner = Readonly<{
  reservation: IsolationReservation;
  workspace: WorkspaceFileRoot;
  registerScope: (scope: DarwinOwnedScopeRegistration) => Promise<void>;
  assertCurrent: () => Promise<void>;
  lifecycle?: DarwinOwnedScopeLifecycle;
}>;

export function assertDarwinOwnedScopeOwner(
  owner: DarwinOwnedScopeOwner,
): void {
  const { reservation, workspace } = owner;

  if (
    reservation.driver !== "darwin_seatbelt" ||
    reservation.owner.kind !== "acp_session" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
      reservation.executionId,
    ) ||
    !reservation.workspace ||
    !reservation.physical ||
    reservation.workspace.generation !== reservation.physical.generation ||
    reservation.physical.key !== workspaceIsolationKey(workspace.realPath)
  ) {
    throw new Error("Invalid Darwin scope owner or physical generation");
  }
}

function readRegistration(
  frame: Buffer,
  reservation: IsolationReservation,
): DarwinOwnedScopeRegistration {
  const match =
    /^R ([1-9][0-9]{0,9}) ([1-9][0-9]{0,9}) ([1-9][0-9]{0,19})\n$/u.exec(
      frame.toString("latin1"),
    );

  if (!match) throw new Error("Invalid Darwin native scope registration");
  const [, monitorText, workerText, scopeKey] = match;
  const monitorPid = Number(monitorText);
  const workerPid = Number(workerText);

  if (
    monitorPid < 2 ||
    workerPid < 2 ||
    monitorPid > 2147483647 ||
    workerPid > 2147483647 ||
    monitorPid === workerPid ||
    BigInt(scopeKey) <= 1n ||
    BigInt(scopeKey) > 18446744073709551615n
  ) {
    throw new Error("Invalid Darwin native scope identity");
  }

  return {
    reservation,
    registration: {
      executionId: reservation.executionId,
      capabilityDigest: reservation.capabilityDigest,
      policyDigest: reservation.policyDigest,
      requestDigest: reservation.requestDigest,
      witness: { driver: "darwin_seatbelt", scopeKey, monitorPid },
    },
    workerPid,
  };
}

async function readControl(
  socket: Socket,
  signal: AbortSignal,
  limit: number,
): Promise<Buffer> {
  signal.throwIfAborted();
  const chunk: unknown = socket.read();

  if (Buffer.isBuffer(chunk)) {
    if (chunk.length > limit)
      throw new Error("Darwin native control frame exceeds its bound");

    return chunk;
  }
  if (chunk !== null || socket.readableEnded || socket.destroyed)
    throw new Error("Darwin native control lease closed");
  await once(socket, "readable", { signal });

  return readControl(socket, signal, limit);
}

async function readRegistrationFrame(
  socket: Socket,
  signal: AbortSignal,
): Promise<Buffer> {
  const buffers: Buffer[] = [];
  let remaining = 64;

  while (remaining > 0) {
    const chunk = await readControl(socket, signal, remaining);

    buffers.push(chunk);
    remaining -= chunk.length;
    if (chunk.includes(10)) return Buffer.concat(buffers);
  }
  throw new Error("Darwin native scope registration exceeds its bound");
}

/** Release a native worker only after the caller has durably registered its exact scope. */
export async function authorizeDarwinOwnedScope(
  control: Socket,
  owner: DarwinOwnedScopeOwner,
  recheckExecutable: () => Promise<unknown>,
  deadline: AbortSignal,
): Promise<DarwinOwnedScopeRegistration> {
  assertDarwinOwnedScopeOwner(owner);
  const lost = new AbortController();
  const close = () =>
    lost.abort(
      new Error(
        "Darwin native control lease closed before authorization finished",
      ),
    );

  control.once("close", close);
  control.once("end", close);
  const signal = AbortSignal.any([deadline, lost.signal]);
  let rejectCancelled: (reason: unknown) => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectCancelled = reject;
  });

  void cancelled.catch(() => {});
  const abort = () => {
    control.destroy();
    rejectCancelled(signal.reason);
  };

  signal.addEventListener("abort", abort, { once: true });
  try {
    if (control.destroyed || control.readableEnded) close();
    const scope = readRegistration(
      await readRegistrationFrame(control, signal),
      owner.reservation,
    );

    signal.throwIfAborted();
    await Promise.race([owner.registerScope(scope), cancelled]);
    signal.throwIfAborted();
    await Promise.race([owner.assertCurrent(), cancelled]);
    await Promise.race([verifyWorkspaceFileRoot(owner.workspace), cancelled]);
    await Promise.race([recheckExecutable(), cancelled]);
    signal.throwIfAborted();
    if (control.destroyed || control.readableEnded || !control.writable)
      throw new Error("Darwin native control lease is no longer writable");
    control.write("A");
    const applied = await readControl(control, signal, 1);

    if (applied.length !== 1 || applied[0] !== 67)
      throw new Error("Invalid Darwin application witness");

    return scope;
  } catch (error) {
    control.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    control.off("close", close);
    control.off("end", close);
  }
}
