import type {
  WorkspaceAssignmentOwner,
  WorkspaceInputObject,
} from "../../runtime/workspace-prepare";
import type { AppendRuntimeEventInput, HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectPublicMetadata, RuntimeObjectRegistry } from "./runtime-objects";

import { createHash, randomUUID } from "node:crypto";

import { WORKSPACE_MEDIA_OBJECT_NAME, WORKSPACE_PREVIEW_TTL_MS } from "../../runtime/workspace-change-preview";

type WorkspaceOutput = Readonly<{
  objectId?: string;
  logicalName: string;
  mimeType: string;
  bytes: Buffer;
  source:
    | { workspaceWorkloadCommandId: string }
    | { workspacePreserveCommandId: string }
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
      }
    | {
        workspaceDeclaredOutput: {
          handle: string;
          generation: number;
          attemptId: string;
          promptOrdinal: number;
          artifactId: string;
        };
      };
}>;

/** Seal and immediately publish an ordinary workspace output. */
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
  output: WorkspaceOutput,
): Promise<WorkspaceInputObject> {
  const sealed = await stageWorkspaceOutput(services, owner, output);
  services.state.appendRuntimeEvent(sealed.event);

  return sealed.reference;
}

/** Stage bounded bytes without announcing their catalogue entry. */
export async function stageWorkspaceOutput(
  services: Readonly<{
    objects: RuntimeObjectRegistry;
    events: RuntimeEventPublisher;
  }>,
  owner: Pick<
    WorkspaceAssignmentOwner,
    "runId" | "assignmentId" | "assignmentEpoch"
  >,
  output: WorkspaceOutput,
): Promise<Readonly<{ reference: WorkspaceInputObject; event: AppendRuntimeEventInput }>> {
  const objectId = output.objectId ?? randomUUID();
  const metadata = await sealWorkspaceOutputBytes(services.objects, owner, { ...output, objectId });
  const event = services.events.runtimeObjectInput({ ...owner, metadata });
  return {
    reference: { objectId, sha256: metadata.sha256 },
    event: {
      ...event,
      draft: {
        ...event.draft,
        payload: { ...event.draft.payload, ...output.source },
      },
    },
  };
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
        ? { retentionClass: "ephemeral" as const, expiresAt: new Date(Date.now() + WORKSPACE_PREVIEW_TTL_MS).toISOString() }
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
