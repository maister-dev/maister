import type { Readable } from "node:stream";

export function readInvitationStdin(input?: Readable & { isTTY?: boolean }): Promise<string>;
export function promptInvitation(signal: AbortSignal): Promise<string>;
