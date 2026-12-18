import type { ProjectObject } from "../../runtime/execution-host-project-operation";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { privateDirectory } from "./prepare-owned-workspace";
import { SupervisorError } from "./types";

export async function readProjectInput(
  root: string,
  descriptor: ProjectObject,
): Promise<Buffer> {
  const input = join(
    await privateDirectory(root, "project-inputs"),
    descriptor.objectId,
  );
  const handle = await open(
    input,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== descriptor.byteLength)
      throw new SupervisorError("CONFLICT", "Managed project input changed");
    const bytes = Buffer.alloc(descriptor.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (bytesRead === 0)
        throw new SupervisorError("CONFLICT", "Managed project input changed");
      offset += bytesRead;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== descriptor.sha256)
      throw new SupervisorError("CONFLICT", "Managed project input changed");
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Publish an immutable input atomically. Redelivery can only recover the same bytes. */
export async function stageProjectInput(
  root: string,
  descriptor: ProjectObject,
  bytes: Buffer,
): Promise<void> {
  const dir = await privateDirectory(root, "project-inputs");
  const staging = join(dir, ".upload-" + randomUUID());
  try {
    await writeFile(staging, bytes, { mode: 0o600, flag: "wx", flush: true });
    try {
      await link(staging, join(dir, descriptor.objectId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await readProjectInput(root, descriptor);
    }
  } finally {
    await rm(staging, { force: true });
  }
}
