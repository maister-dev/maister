import { join } from "node:path";
import { parseArgs } from "node:util";

import { withSqliteFileLock } from "../sqlite-file-lock";

import { enrollConnector, prepareConnectorConversion } from "./enrollment";
import { rotateConnectorCredential } from "./rotation";
import { unpairConnector } from "./unpair";
import {
  connectorDirectory,
  readConnectorState,
  saveConnectorState,
  slotCount,
} from "./state";

async function stdinInvitation(): Promise<string> {
  if (process.stdin.isTTY)
    throw new Error(
      "Supply the invitation to --invitation-stdin using a pipe or file",
    );
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > 514)
      throw new Error("Enrollment invitation exceeds the stdin limit");
    chunks.push(data);
  }
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/u, "");
}

function output(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function canonicalEnrollmentOrigin(input: string): string {
  try {
    const url = new URL(input);
    if (
      url.protocol === "https:" &&
      !url.port &&
      (input === url.origin || input === url.origin + "/")
    )
      return url.origin;
  } catch {
    // Do not retain the URL parser error because it includes the input.
  }
  throw new Error("Enrollment requires a canonical HTTPS origin on port 443");
}

export async function runConnectorCommand(args: string[]): Promise<void> {
  process.umask(0o077);
  const [command, ...options] = args;
  const directory = await connectorDirectory();
  if (command === "status" && options.length === 0) {
    const { enrollment, slots, paused, unpaired } =
      await readConnectorState(directory);
    output({
      enrollment: unpaired
        ? "unpaired"
        : enrollment?.credential
          ? "enrolled"
          : enrollment
            ? "pending"
            : "unenrolled",
      instance: unpaired?.origin ?? enrollment?.origin,
      hostId: unpaired?.hostId ?? enrollment?.credential?.hostId,
      slots,
      paused,
    });
    return;
  }
  if (command === "enroll") {
    const { values } = parseArgs({
      args: options,
      options: {
        instance: { type: "string" },
        "invitation-stdin": { type: "boolean" },
        slots: { type: "string" },
      },
    });
    const slots = slotCount.safeParse(Number(values.slots));
    if (!values.instance || !values["invitation-stdin"] || !slots.success)
      throw new Error(
        "Usage: maister-supervisor enroll --instance HTTPS_ORIGIN --invitation-stdin --slots 1",
      );
    const origin = canonicalEnrollmentOrigin(values.instance);
    const invitation = await stdinInvitation();
    const credential = await withSqliteFileLock(
      join(directory, "connector"),
      () => enrollConnector(directory, origin, invitation, slots.data),
    );
    output(credential);
    return;
  }
  if (command === "prepare-conversion") {
    const { values } = parseArgs({ args: options, options: { instance: { type: "string" } } });
    if (!values.instance)
      throw new Error("Usage: maister-supervisor prepare-conversion --instance HTTPS_ORIGIN");
    const origin = canonicalEnrollmentOrigin(values.instance);
    output(await withSqliteFileLock(join(directory, "connector"), () => prepareConnectorConversion(directory, origin)));
    return;
  }
  if (command === "rotate" && options.length === 0) {
    const credential = await withSqliteFileLock(
      join(directory, "connector"),
      () => rotateConnectorCredential(directory),
    );
    output(credential);
    return;
  }
  if (command === "unpair" && options.length === 0) {
    output(
      await withSqliteFileLock(join(directory, "connector"), () =>
        unpairConnector(directory),
      ),
    );
    return;
  }
  if ((command === "pause" || command === "resume") && options.length === 0) {
    const paused = command === "pause";
    await withSqliteFileLock(join(directory, "connector"), async () => {
      const state = await readConnectorState(directory);
      await saveConnectorState(directory, { ...state, paused });
    });
    output({ paused });
    return;
  }
  if (command === "set-slots" && options.length === 1) {
    const slots = slotCount.safeParse(Number(options[0]));
    if (!slots.success)
      throw new Error("Set the number of workload slots from 1 through 1024");
    await withSqliteFileLock(join(directory, "connector"), async () => {
      const state = await readConnectorState(directory);
      await saveConnectorState(directory, { ...state, slots: slots.data });
    });
    output({ slots: slots.data });
    return;
  }
  throw new Error(
    "Usage: maister-supervisor enroll|prepare-conversion|rotate|unpair|status|pause|resume|set-slots",
  );
}
