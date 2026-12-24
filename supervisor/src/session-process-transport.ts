import type { Socket } from "node:net";
import type {
  IsolationRegistration,
  IsolationReservation,
} from "./isolation-store";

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

export type DarwinOwnedCommandExit =
  | Readonly<{
      exitCode: number;
      signal: null;
      workerExit: true;
    }>
  | Readonly<{
      exitCode: null;
      signal: NodeJS.Signals;
      workerExit: true;
    }>;

export type DarwinOwnedSessionRetirement =
  Readonly<{ exitCode: 0 | 137; signal: null }> | DarwinOwnedCommandExit;

export type DarwinOwnedSessionTransport = Readonly<{
  registration: DarwinOwnedScopeRegistration;
  io: Socket;
  stderr: Socket;
  stop: () => void;
  waitForRetirement: () => Promise<DarwinOwnedSessionRetirement>;
  dispose: () => Promise<void>;
}>;
