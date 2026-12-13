import type { Readable, Writable } from "node:stream";
import type { ReadStream } from "node:tty";

export const operatorCommands: readonly string[];
export function readInvitationStdin(input?: Readable & { isTTY?: boolean }, signal?: AbortSignal): Promise<string>;
export function promptInvitation(signal: AbortSignal, input?: ReadStream, output?: Writable): Promise<string>;
