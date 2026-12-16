import type {
  WorkspaceAssignmentOwner,
  WorkspaceInputObject,
} from "../../runtime/workspace-prepare";
import type { HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectPublicMetadata, RuntimeObjectRegistry } from "./runtime-objects";

import { createHash, randomUUID } from "node:crypto";

import { WORKSPACE_MEDIA_OBJECT_NAME } from "../../runtime/workspace-change-preview";

// A preview is never a publication. Allow projection and transfer, then let the catalogue reclaim it.
const PREVIEW_TTL_MS = 5 * 60_000;

/** Seal bounded bytes under their workspace assignment and announce catalogue evidence. */
export async function sealWorkspaceOutput(
  services: Readonly<{
    objects: RuntimeObjectRegistry;
    events: RuntimeEventPublisher;
    state: HostState;
  }>,
  owner: Pick<
    WorkspaceAssignmentOwner,
    "runId" | "assignmentId" | "assignmentEpoch"
  >,
  output: Readonly<{
    logicalName: string;
    mimeType: string;
    bytes: Buffer;
    source:
      | { workspaceWorkloadCommandId: string }
      | { workspaceGitMedia: { handle: string; generation: number; base: string; sourceWitness: string } }
      | {
          workspaceGitDiff: {
            handle: string;
            generation: number;
            base: string;
            head: string | null;
            format?: "review";
          };
        }
      | {
          workspaceGitLog: {
            handle: string;
            generation: number;
            head: string;
            base?: string;
          };
        };
  }>,
): Promise<WorkspaceInputObject> {
  const objectId = randomUUID();
  const metadata = await sealWorkspaceOutputBytes(services.objects, owner, { ...output, objectId });
  const event = services.events.runtimeObjectInput({ ...owner, metadata });
  services.state.appendRuntimeEvent({
    ...event,
    draft: {
      ...event.draft,
      payload: { ...event.draft.payload, ...output.source },
    },
  });

  return { objectId, sha256: metadata.sha256 };
}

export async function sealWorkspaceOutputBytes(
  objects: RuntimeObjectRegistry,
  owner: Pick<WorkspaceAssignmentOwner, "runId" | "assignmentId" | "assignmentEpoch">,
  output: Readonly<{ objectId: string; logicalName: string; mimeType: string; bytes: Buffer }>,
): Promise<RuntimeObjectPublicMetadata & { sha256: string; sizeBytes: number }> {
  const { objectId, bytes, logicalName, mimeType } = output;
  const generation = 1;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await objects.reserve({
    ...owner,
    payload: {
      objectId,
      kind: "diagnostic",
      logicalName,
      mimeType,
      ...(logicalName === WORKSPACE_MEDIA_OBJECT_NAME
        ? { retentionClass: "ephemeral" as const, expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString() }
        : { retentionClass: "run" as const }),
      generation,
      sizeBytes: bytes.byteLength,
      sha256,
    },
  });
  const sealed = await objects.upload({
    objectId,
    assignmentId: owner.assignmentId,
    assignmentEpoch: owner.assignmentEpoch,
    generation,
    sha256,
    sizeBytes: bytes.byteLength,
    chunks: (async function* () {
      yield bytes;
    })(),
  });

  return { ...sealed, sha256, sizeBytes: bytes.byteLength };
}
