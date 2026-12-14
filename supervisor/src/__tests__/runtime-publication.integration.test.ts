import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { expect, it } from "vitest";

import { openHostState } from "../host-state";
import { sealObjectFile } from "../runtime-object-files";
import { RuntimeObjectRegistry } from "../runtime-objects";
import { sealWorkspaceOutputBytes } from "../workspace-output-object";

it("publishes workload and ACP bytes and verifies them after reopening the host", async () => {
  const stateDir = await realpath(
    await mkdtemp(join(tmpdir(), "native publication ")),
  );
  const root = join(stateDir, "runtime-objects");
  const owner = {
    runId: randomUUID(),
    assignmentId: randomUUID(),
    assignmentEpoch: 1,
  };
  let state = openHostState({ stateDir });

  try {
    const objects = new RuntimeObjectRegistry(state, root);
    const stdout = await sealWorkspaceOutputBytes(objects, owner, {
      objectId: randomUUID(),
      logicalName: "stdout.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("verified"),
    });
    const transcript = objects.captureSessionContent({
      ...owner,
      hostSessionId: randomUUID(),
      funding: { kind: "regular" },
      payload: { line: "hello" },
    });
    const destinationPath = join(root, randomUUID() + ".1");
    const path = destinationPath + ".producer";

    await writeFile(path, "output");
    await sealObjectFile({
      path,
      destinationPath,
      temporaryPath: destinationPath + ".1.partial",
      maxBytes: 64,
    });
    expect(await readFile(destinationPath, "utf8")).toBe("output");
    await rm(destinationPath);
    await rm(path);
    state.close();
    state = openHostState({ stateDir });
    const restarted = new RuntimeObjectRegistry(state, root);

    expect(await text((await restarted.read(stdout.objectId)).stream)).toBe(
      "verified",
    );
    expect(
      JSON.parse(
        await text((await restarted.read(transcript.objectId)).stream),
      ),
    ).toEqual({ line: "hello" });
    expect(
      (
        await restarted.resolvePromptReference({
          ...owner,
          objectId: stdout.objectId,
          expectedKind: "diagnostic",
        })
      ).path,
    ).toBe(join(root, stdout.objectId + ".1"));
  } finally {
    state.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
