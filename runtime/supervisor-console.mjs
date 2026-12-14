import { stdin, stderr } from "node:process";
import { addAbortSignal } from "node:stream";

import { invitationIds } from "./enrollment-invitation.mjs";

export const operatorCommands = Object.freeze(["pause", "resume", "rotate", "unpair"]);

/** Write the verification code only to an interactive terminal. */
export function showHostBrowserAuthorization(presentation, origin, output = stderr) {
  if (!output.isTTY) throw new Error("An interactive terminal is required to display the verification code.");
  const fingerprint = presentation.fingerprint.match(/.{1,4}/gu)?.join(" ");
  output.write([
    "",
    `Connect ${presentation.label} (${presentation.platform}/${presentation.arch}) to ${origin}`,
    `Key fingerprint ${fingerprint}`,
    `Verification page ${origin}/connect-computer`,
    `Confirmation code ${presentation.userCode}, expires ${presentation.expiresAt}`,
    "Only approve a request you started here. Waiting for authorization. Press Ctrl-C to cancel.",
    "",
  ].join("\n"));
}

export function showHostBrowserProgress(state, output = stderr) {
  if (!output.isTTY) return;
  if (state === "approved") output.write("Approved. Confirming registration…\n");
  if (state === "registered") output.write("Computer registered. Connecting to MAIster…\n");
}

const maxInvitationBytes = 514;

function invitationText(data) {
  // TextDecoder consumes a leading UTF-8 BOM from Windows PowerShell.
  const result = new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/\r?\n$/u, "");
  if (!invitationIds(result))
    throw new Error("Expected a versioned MAIster invitation");
  return result;
}

export async function readInvitationStdin(input = stdin, signal) {
  if (input.isTTY) throw new Error("Supply --invitation-stdin from a pipe or file");
  const data = Buffer.alloc(maxInvitationBytes);
  let bytes = 0;
  signal?.throwIfAborted();
  try {
    for await (const chunk of signal ? addAbortSignal(signal, input) : input) {
      const length = Buffer.byteLength(chunk);
      if (bytes + length > maxInvitationBytes) throw new Error("Enrollment invitation exceeds the stdin limit");
      if (typeof chunk === "string") data.write(chunk, bytes);
      else data.set(chunk, bytes);
      bytes += length;
    }
    return invitationText(data.subarray(0, bytes));
  } finally {
    data.fill(0);
  }
}

export async function promptInvitation(signal, input = stdin, output = stderr) {
  if (!input.isTTY) throw new Error("Open a terminal to enter an invitation, or use --invitation-stdin");
  signal.throwIfAborted();
  const previouslyRaw = input.isRaw;
  const data = Buffer.alloc(maxInvitationBytes);
  let bytes = 0;
  input.setRawMode(true);
  try {
    output.write("Paste the one-time MAIster invitation (hidden), then press Enter: ");
    return await new Promise((resolve, reject) => {
      function finish(error) {
        input.off("data", onData);
        input.off("end", onEnd);
        input.off("error", finish);
        signal.removeEventListener("abort", onAbort);
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(invitationText(data.subarray(0, bytes)));
        } catch (invalid) {
          reject(invalid);
        }
      }
      const onAbort = () => finish(signal.reason);
      const onEnd = () => finish(new Error("No invitation was entered"));
      function onData(chunk) {
        for (const byte of Buffer.from(chunk)) {
          if (byte === 3) {
            const error = new Error("Invitation prompt interrupted");
            error.code = "ABORT_ERR";
            finish(error);
            return;
          }
          if (byte === 4) return onEnd();
          if (byte === 10 || byte === 13) return finish();
          if (byte === 127 || byte === 8) {
            if (bytes > 0) data[--bytes] = 0;
          } else {
            if (bytes === data.length) return finish(new Error("Enrollment invitation exceeds the input limit"));
            data[bytes++] = byte;
          }
        }
      }
      input.on("data", onData);
      input.once("end", onEnd);
      input.once("error", finish);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    data.fill(0);
    input.pause();
    input.setRawMode(previouslyRaw);
    output.write("\n");
  }
}
