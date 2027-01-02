import type {
  WorkspacePrepareInput,
  WorkspacePrepareReceipt,
} from "../../../../runtime/workspace-prepare";
import type { BootedHost } from "./boot-host";

import { createHash, randomUUID } from "node:crypto";

import { expect, vi } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../../runtime/execution-host-address";
import { envelope, postJson } from "./boot-host";

export async function sealInput(
  host: BootedHost,
  owner: WorkspacePrepareReceipt["owner"],
  kind: "capability_profile" | "capability_instructions" | "attachment",
  content: string,
  logicalName = kind === "capability_profile"
    ? "workspace-inputs.json"
    : "instructions.md",
): Promise<{ objectId: string; sha256: string }> {
  const objectId = randomUUID();
  const sha256 = createHash("sha256").update(content).digest("hex");
  const fence = {
    hostKey: owner.hostKey,
    runId: owner.runId,
    assignmentId: owner.assignmentId,
    assignmentEpoch: owner.assignmentEpoch,
  };
  const result = await postJson(
    host.url + "/runtime-objects",
    envelope("runtime_object.reserve", fence, {
      objectId,
      kind,
      logicalName,
      mimeType:
        kind === "capability_profile" ? "application/json" : "text/markdown",
      sizeBytes: Buffer.byteLength(content),
      sha256,
      generation: 1,
      retentionClass: "run",
    }),
  );
  expect(result.status).toBe(201);
  const upload = await fetch(
    `${host.url}/runtime-objects/${objectId}/content`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(Buffer.byteLength(content)),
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
  expect(upload.status).toBe(200);
  await upload.body?.cancel();
  return { objectId, sha256 };
}

export function addressedRequest(
  host: BootedHost,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(host.url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function prepareAndRead(
  host: BootedHost,
  payload: WorkspacePrepareInput,
  runId = randomUUID(),
): Promise<WorkspacePrepareReceipt> {
  const id = randomUUID();
  const response = await addressedRequest(host, "/v1/workspaces/prepare", {
    workspaceProtocol: 1,
    command: {
      id,
      kind: "workspace.prepare",
      issuedAt: new Date().toISOString(),
    },
    owner: {
      kind: "assignment",
      hostKey: host.hostState.hostKey,
      runId,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    },
    payload,
  });
  expect(response.status).toBe(202);
  await response.body?.cancel();

  return (await waitForWorkspaceReceipt(host, id)) as WorkspacePrepareReceipt;
}

export async function waitForWorkspaceReceipt(
  host: BootedHost,
  id: string,
): Promise<unknown> {
  return vi.waitFor(
    async () => {
      const record = await addressedRequest(host, `/v1/commands/${id}`);
      expect(record.status).toBe(200);
      const receipt = (await record.json()) as { phase: string };
      expect(receipt.phase).not.toBe("accepted");
      return receipt;
    },
    { timeout: 10_000 },
  );
}

export async function materializeEmptyDirectory(host: BootedHost) {
  const inputDigest = "a".repeat(64);
  const prepared = await prepareAndRead(host, {
    mode: "emptyDirectory",
    inputDigest,
  });
  if (prepared.phase !== "completed")
    throw new Error("Empty workspace was not prepared");
  const { handle, generation } = prepared.result.workspace;
  const manifest = await sealInput(
    host,
    prepared.owner,
    "capability_profile",
    JSON.stringify({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [],
    }),
  );
  const issuedAt = new Date().toISOString();
  const id = randomUUID();
  const materialized = await addressedRequest(
    host,
    `/v1/workspaces/${handle}/materialization`,
    {
      workspaceProtocol: 1,
      command: { id, kind: "workspace.materialize", issuedAt },
      owner: prepared.owner,
      payload: {
        generation,
        manifestDigest: manifest.sha256,
        objects: [manifest],
      },
    },
  );
  expect(materialized.status).toBe(202);
  await materialized.body?.cancel();
  expect(await waitForWorkspaceReceipt(host, id)).toMatchObject({
    phase: "completed",
  });

  return {
    handle,
    generation,
    assignment: prepared.owner,
    manifest,
    materializeId: id,
  };
}
