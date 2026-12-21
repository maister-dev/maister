import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { CapabilityCompanionKind } from "../../runtime/runtime-object-identity";
import type { HostState } from "./host-state";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { StartSessionRequest } from "./types";

import { capabilityCompanionObjectId } from "../../runtime/runtime-object-identity";

import { SupervisorError } from "./types";

const verifiedPair = Symbol("verified capability companions");
const companionMetadata = {
  capability_profile: {
    mimeType: "application/json",
    suffix: "-capability-profile.json",
  },
  capability_instructions: {
    mimeType: "text/markdown",
    suffix: "-capability-instructions.md",
  },
} as const;

type SealedCompanion = Readonly<{
  objectId: string;
  path: string;
  sha256: string;
  dev: string;
  ino: string;
}>;

export type ProtectedCapabilityCompanions = Readonly<{
  [verifiedPair]: string;
  profile: SealedCompanion;
  instructions: SealedCompanion;
}>;

function companionConflict(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "Capability companions do not match the accepted Flow attempt",
    {
      details: { reason: "command_invariant_conflict" },
    },
  );
}

export function assertProtectedCapabilityCompanions(
  request: StartSessionRequest,
  companions: ProtectedCapabilityCompanions | undefined,
): void {
  if (
    request.capabilityProfileObjectId !== companions?.profile.objectId ||
    request.capabilityInstructionsObjectId !==
      companions?.instructions.objectId ||
    (companions &&
      (!request.nodeAttemptId ||
        companions[verifiedPair] !== request.nodeAttemptId))
  )
    companionConflict();
}

type AcceptedCompanionOwner = Extract<
  IsolationIntent["owner"],
  { kind: "acp_session" }
>;

type CompanionResolution = Readonly<{
  state: HostState;
  objects: RuntimeObjectRegistry;
  owner: AcceptedCompanionOwner;
  request: StartSessionRequest;
}>;

async function resolveCompanion(
  input: CompanionResolution & Readonly<{ nodeAttemptId: string }>,
  objectId: string,
  expectedKind: CapabilityCompanionKind,
): Promise<SealedCompanion> {
  const { state, objects, owner, request } = input;
  const { metadata, path } = await objects.resolvePromptReference({
    objectId,
    runId: owner.runId,
    assignmentId: owner.assignmentId,
    assignmentEpoch: owner.assignmentEpoch,
    expectedKind,
    expectedGeneration: 1,
  });
  const row = state.getRuntimeObject(objectId);
  const { mimeType, suffix } = companionMetadata[expectedKind];

  if (
    !row ||
    row.state !== "available" ||
    row.kind !== expectedKind ||
    row.runId !== owner.runId ||
    row.assignmentId !== owner.assignmentId ||
    row.assignmentEpoch !== owner.assignmentEpoch ||
    row.generation !== 1 ||
    row.retentionClass !== "run" ||
    row.expiresAt !== null ||
    row.mimeType !== mimeType ||
    row.logicalName !== request.stepId + suffix ||
    row.producerPath !== null ||
    row.hostSessionId !== null ||
    !row.sealedAt ||
    !row.sha256 ||
    !row.sealedDevice ||
    !row.sealedInode ||
    metadata.sha256 !== row.sha256 ||
    metadata.sizeBytes !== row.sizeBytes ||
    row.privatePath !== path ||
    capabilityCompanionObjectId({
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      sourceId: input.nodeAttemptId,
      kind: expectedKind,
      sha256: row.sha256,
    }) !== objectId
  )
    companionConflict();

  return Object.freeze({
    objectId,
    path,
    sha256: row.sha256,
    dev: row.sealedDevice,
    ino: row.sealedInode,
  });
}

/** Resolve only the exact inert objects published for the accepted Flow attempt. */
export async function resolveProtectedCapabilityCompanions(
  input: CompanionResolution,
): Promise<ProtectedCapabilityCompanions | undefined> {
  const {
    capabilityProfileObjectId,
    capabilityInstructionsObjectId,
    nodeAttemptId,
  } = input.request;

  if (
    capabilityProfileObjectId === undefined &&
    capabilityInstructionsObjectId === undefined
  )
    return undefined;
  if (
    !capabilityProfileObjectId ||
    !capabilityInstructionsObjectId ||
    !nodeAttemptId ||
    capabilityProfileObjectId === capabilityInstructionsObjectId
  )
    companionConflict();
  const attempt = { ...input, nodeAttemptId };
  const [profile, instructions] = await Promise.all([
    resolveCompanion(attempt, capabilityProfileObjectId, "capability_profile"),
    resolveCompanion(
      attempt,
      capabilityInstructionsObjectId,
      "capability_instructions",
    ),
  ]);

  return Object.freeze({
    [verifiedPair]: nodeAttemptId,
    profile,
    instructions,
  });
}

export async function recheckProtectedCapabilityCompanions(
  input: CompanionResolution,
  retained: ProtectedCapabilityCompanions,
): Promise<void> {
  const current = await resolveProtectedCapabilityCompanions(input);

  if (!current || current[verifiedPair] !== retained[verifiedPair])
    companionConflict();
  for (const kind of ["profile", "instructions"] as const) {
    const now = current[kind];
    const before = retained[kind];

    if (
      now.objectId !== before.objectId ||
      now.path !== before.path ||
      now.sha256 !== before.sha256 ||
      now.dev !== before.dev ||
      now.ino !== before.ino
    )
      companionConflict();
  }
}
