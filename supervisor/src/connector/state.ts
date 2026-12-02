import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { z } from "zod";

export const slotCount = z.number().int().min(1).max(1024);
export const credentialShape = z.strictObject({
  instanceId: z.uuid(),
  hostId: z.string().min(1).max(128),
  credentialId: z.string().min(1).max(128),
  credentialGeneration: z.string().regex(/^[1-9][0-9]{0,18}$/u),
});
export const pendingRotationShape = z.strictObject({
  kind: z.literal("pending"),
  attemptId: z.uuid(),
  credentialId: z.string().min(1).max(128),
  credentialGeneration: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  expiresAt: z.iso.datetime(),
});

const stateShape = z.strictObject({
  version: z.literal(1),
  slots: slotCount,
  paused: z.boolean(),
  unpaired: z
    .strictObject({
      origin: z.string().url(),
      hostId: z.string().min(1).max(128),
    })
    .optional(),
  rotation: z
    .strictObject({
      attemptId: z.uuid(),
      publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
      privateKey: z.string().regex(/^[A-Za-z0-9_-]{64}$/u),
      pending: pendingRotationShape.optional(),
    })
    .optional(),
  enrollment: z
    .strictObject({
      origin: z.string().url(),
      instanceId: z.uuid(),
      invitationDigest: z.string().regex(/^[a-f0-9]{64}$/u),
      attemptId: z.uuid(),
      hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
      storeId: z.string().min(1).max(128),
      publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
      privateKey: z.string().regex(/^[A-Za-z0-9_-]{64}$/u),
      credential: credentialShape.optional(),
    })
    .optional(),
});

export type ConnectorState = z.infer<typeof stateShape>;
export type Enrollment = NonNullable<ConnectorState["enrollment"]>;

export async function connectorDirectory(): Promise<string> {
  const directory = process.env.MAISTER_CONNECTOR_STATE_DIRECTORY;
  if (!directory || !isAbsolute(directory))
    throw new Error(
      "Set MAISTER_CONNECTOR_STATE_DIRECTORY to the installed connector state directory",
    );
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Error(
      "Connector state directory must be private and owned by the connector account",
    );
  return directory;
}

export async function readConnectorState(
  directory: string,
): Promise<ConnectorState> {
  let handle: FileHandle;
  try {
    handle = await open(
      join(directory, "state.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, slots: 1, paused: false };
    throw error;
  }
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > 4096
    )
      throw new Error("Connector state must be an owner-only regular file");
    let value: unknown;
    const contents = await handle.readFile("utf8");
    try {
      value = JSON.parse(contents);
    } catch {
      throw new Error(
        "Connector state is malformed. Preserve it for recovery.",
      );
    }
    const parsed = stateShape.safeParse(value);
    if (!parsed.success)
      throw new Error("Connector state is invalid. Preserve it for recovery.");
    return parsed.data;
  } finally {
    await handle.close();
  }
}

export async function saveConnectorState(
  directory: string,
  state: ConnectorState,
): Promise<void> {
  const temp = join(directory, ".state-" + randomUUID());
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(state) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, join(directory, "state.json"));
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(temp, { force: true });
  }
}
