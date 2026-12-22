import type { WorkspaceAssignmentOwner } from "../../../runtime/workspace-prepare";
import type { BootedHost } from "../../src/__tests__/_fixtures/boot-host";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  envelope,
  postJson,
  waitFor,
} from "../../src/__tests__/_fixtures/boot-host";

export async function materializeEmptyInputs(
  host: BootedHost,
  owner: WorkspaceAssignmentOwner,
  handle: string,
): Promise<
  Readonly<{
    commandId: string;
    manifestDigest: string;
    objectId: string;
    inputDigest: string;
    result: unknown;
  }>
> {
  const inputDigest = "a".repeat(64);
  const content = JSON.stringify({
    version: 1,
    workspaceInputDigest: inputDigest,
    files: [],
  });
  const sha256 = createHash("sha256").update(content).digest("hex");
  const objectId = randomUUID();

  const retainedInput = host.hostState.getWorkspaceExecutionState(handle)?.inputDigest;
  if (retainedInput) assert.equal(retainedInput, inputDigest);
  else host.hostState.recordWorkspaceInput(handle, 1, inputDigest, "ownWorktree");
  const reserve = await postJson(
    host.url + "/runtime-objects",
    envelope("runtime_object.reserve", owner, {
      objectId,
      kind: "capability_profile",
      logicalName: "workspace-inputs.json",
      mimeType: "application/json",
      sizeBytes: Buffer.byteLength(content),
      sha256,
      generation: 1,
      retentionClass: "run",
    }),
  );

  assert.equal(reserve.status, 201, JSON.stringify(reserve.body));
  const upload = await fetch(
    `${host.url}/runtime-objects/${objectId}/content`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        "x-maister-command-id": randomUUID(),
        "x-maister-command-issued-at": new Date().toISOString(),
        "x-maister-assignment-id": owner.assignmentId,
        "x-maister-assignment-epoch": String(owner.assignmentEpoch),
        "x-maister-object-generation": "1",
        "x-maister-sha256": sha256,
      },
      body: content,
    },
  );

  assert.equal(upload.status, 200, await upload.text());
  const commandId = randomUUID();
  const materialized = await host.app.inject({
    method: "POST",
    url: `/v1/workspaces/${handle}/materialization`,
    headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey },
    payload: {
      workspaceProtocol: 1,
      command: {
        id: commandId,
        kind: "workspace.materialize",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        generation: 1,
        manifestDigest: sha256,
        objects: [{ objectId, sha256 }],
      },
    },
  });

  assert.equal(materialized.statusCode, 202, materialized.body);
  await waitFor(() => {
    const receipt = host.hostState.getReceipt(commandId);

    return receipt?.phase === "completed" || receipt?.phase === "rejected";
  }, 5000);
  const receipt = host.hostState.getReceipt(commandId);

  assert.equal(receipt?.phase, "completed", JSON.stringify(receipt?.body));
  assert.equal(
    host.hostState.getWorkspaceExecutionState(handle)?.materializationDigest,
    sha256,
  );

  return {
    commandId,
    manifestDigest: sha256,
    objectId,
    inputDigest,
    result: receipt.body,
  };
}
