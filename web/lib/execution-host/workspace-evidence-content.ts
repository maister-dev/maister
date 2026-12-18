import "server-only";

import type { Db } from "./db";
import type { WorkspaceInputObject } from "../../../runtime/workspace-prepare";
import type { RetainedWorkspaceRead } from "./workspace-read-authority";

import { MaisterError } from "@/lib/errors";
import { validWorkspacePreviewLifetime } from "./workspace-git-evidence";
import { runEventWakeBus } from "./events/run-wake";
import { getRuntimeObjectForRun, readRuntimeObjectContent } from "./runtime-objects";

export type WorkspaceRepresentation = Readonly<{
  logicalName: string;
  mimeType: string;
  maxBytes: number;
  pendingReason: string;
}>;

export async function readWorkspaceEvidence(
  input: { db: Db; workspace: RetainedWorkspaceRead; signal: AbortSignal },
  reference: WorkspaceInputObject,
  recheck: () => Promise<void>,
  expected: WorkspaceRepresentation,
): Promise<Uint8Array> {
  const { db, workspace } = input;
  const runId = workspace.runId;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
  while (!signal.aborted) {
    const record = await getRuntimeObjectForRun({
      db,
      runId,
      objectId: reference.objectId,
    });
    if (record && record.object.state !== "pending") {
      const object = record.object;
      if (
        object.executionHostId !== workspace.executionHostId ||
        !validWorkspacePreviewLifetime(object) ||
        object.generation !== 1 ||
        object.sha256 !== reference.sha256 ||
        object.mimeType !== expected.mimeType ||
        object.logicalName !== expected.logicalName ||
        object.kind !== "diagnostic" ||
        object.sizeBytes === null ||
        object.sizeBytes > expected.maxBytes
      )
        throw new MaisterError(
          "ACP_PROTOCOL",
          "The sealed evidence does not match the addressed workspace reference",
        );
      const authorizeWindow = async () => {
        await recheck();
        if (object.expiresAt && object.expiresAt.getTime() <= Date.now())
          throw new MaisterError("PRECONDITION", "The workspace representation expired during transfer", {
            details: { reason: "runtime_object_expired" },
          });
      };
      const { content } = await readRuntimeObjectContent({
        db,
        runId,
        objectId: reference.objectId,
        expected: record,
        signal,
        authorizeWindow,
      });

      await authorizeWindow();
      signal.throwIfAborted();
      return content.bytes;
    }
    await runEventWakeBus.wait(runId, 2_000, signal);
  }

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The selected host's evidence has not been applied",
    {
      details: { reason: expected.pendingReason },
    },
  );
}
