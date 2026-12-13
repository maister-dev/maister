import type { Readable } from "node:stream";

export const operatorCommands: readonly string[];
export function readInvitationStdin(input?: Readable & { isTTY?: boolean }, signal?: AbortSignal): Promise<string>;
export function promptInvitation(signal: AbortSignal): Promise<string>;
