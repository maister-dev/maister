import {
  discoveryReceipt,
  readDiscoveryPreview,
} from "../../../runtime/execution-host-registration";
import type { KeyObject } from "node:crypto";
import type { ExecutionHostControl } from "../../../runtime/execution-host-control";
import type { ExecutionDeliveryScope } from "../../../runtime/execution-host-http-proof";

import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type {
  ProjectReceipt,
  ProjectSettlement as ProjectSettlementKey,
} from "../../../runtime/execution-host-project-operation";
import {
  projectLookup,
  readProjectReceipt,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { join } from "node:path";

import {
  deliveryAuthorization,
  deliveryRequestPaths,
} from "../../../runtime/execution-host-http-proof";
import {
  LOCAL_SLOT_CLAIMS_CAPABILITY,
  readSlotReleaseReply,
} from "../../../runtime/execution-host-slot-claims";
import { withSqliteFileLock } from "../sqlite-file-lock";
import { readConnectorReply } from "./enrollment";
import { executeWorkloadControl } from "./read-dispatch";
import {
  localClaimsCount,
  assertConnectorPreparationCapacity,
  readConnectorState,
  readLocalSlotClaims,
  saveLocalSlotClaims,
} from "./state";

type LocalSlotClaims = Awaited<ReturnType<typeof readLocalSlotClaims>>;

type ProjectReceiptLookup = (
  key: ProjectSettlementKey,
) => Promise<ExecutionHostReadResult>;
type ProjectSettlement = (
  result: ExecutionHostReadResult,
  settleMissing?: ProjectReceiptLookup,
) => Promise<void>;
export type SlotAdmission = (
  command: ExecutionHostControl,
  signal: AbortSignal,
) => Promise<void | ProjectSettlement>;

function projectSettlementKey(
  command: ExecutionHostControl,
): ProjectSettlementKey | undefined {
  switch (command.operation) {
    case "inspectRegistrationSource": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "registration_inspect",
        ownerId: arg.intentId,
        authorityDigest: arg.authorityDigest,
      };
    }
    case "manageProjectRemotes": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "remote_mutation",
        ownerId: arg.projectId,
        authorityDigest: arg.authorityDigest,
      };
    }
    case "disposeProjectCheckout": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "checkout_disposal",
        ownerId: arg.projectId,
        authorityDigest: arg.authorityDigest,
      };
    }
    case "probeProjectMcp": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "mcp_probe",
        ownerId: arg.projectId,
        authorityDigest: arg.authorityDigest,
      };
    }
    case "runProjectSetup": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "dependency_setup",
        ownerId: arg.projectId,
        authorityDigest: arg.authorityDigest,
        ...(arg.isolationIntent ? { setupRequest: { ...arg, isolationIntent: arg.isolationIntent } } : {}),
      };
    }
    case "persistProjectConfig": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "config_commit",
        ownerId: arg.projectId,
        authorityDigest: arg.authorityDigest,
      };
    }
    case "pushProjectConfig": {
      const arg = command.arguments[0];
      return {
        ...projectLookup(arg),
        purpose: "config_push",
        ownerId: arg.projectId,
        authorityDigest: arg.authorityDigest,
      };
    }
    default:
      return undefined;
  }
}

type CapacityScope = ExecutionDeliveryScope &
  Readonly<{
    effectiveOperations: readonly string[];
    serverTime: string;
  }>;

function startingAssignment(command: ExecutionHostControl): string | undefined {
  if (
    command.operation === "createSession" ||
    command.operation === "prepareMcp"
  )
    return command.arguments[0].fence.assignmentId;
  if (
    (command.operation === "observeWaitWorkspaceHead" &&
      command.arguments[1].payload.register) ||
    (command.operation === "workspacePublication" &&
      command.arguments[1].payload.action !== "evidence")
  )
    return command.arguments[1].fence.assignmentId;
  if (command.operation === "sendWorkspacePreparation")
    return command.arguments[0].owner.assignmentId;
  if (command.operation === "sendWorkspaceWorkload")
    return command.arguments[1].owner.assignmentId;
  return undefined;
}

type SlotAdmissionInput = Readonly<{
  directory: string;
  hostId: string;
  origin: string;
  advertisedSlots: number;
  active: CapacityScope;
  privateKey: KeyObject;
  settleProject?: ProjectReceiptLookup;
}>;

function releaseProbe(input: SlotAdmissionInput) {
  const { active, origin, privateKey } = input;
  const hostClockOffset = Date.parse(active.serverTime) - performance.now();
  const scope = { sessionId: active.sessionId, generation: active.generation };

  return async function readReleased(
    held: readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlySet<string>> {
    const request = { ...scope, held };
    const authorization = deliveryAuthorization(
      scope,
      "slotReleases",
      hostClockOffset + performance.now(),
      request,
      privateKey,
    );
    const response = await fetch(
      new URL(deliveryRequestPaths.slotReleases, origin),
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(request),
      },
    );
    const reply = await readConnectorReply(response);
    if (!response.ok)
      throw new Error(
        `Web refused slot reconciliation (HTTP ${response.status})`,
      );
    const witness = readSlotReleaseReply(reply);
    if (
      !witness ||
      witness.sessionId !== scope.sessionId ||
      witness.generation !== scope.generation ||
      witness.released.some((assignmentId) => !held.includes(assignmentId))
    )
      throw new Error(
        "Slot release proof does not match the active generation and requested claims",
      );
    return new Set(witness.released);
  };
}

async function findReleasedProjects(
  claims: Readonly<{
    projects?: readonly string[];
    projectSettlements?: Readonly<Record<string, ProjectSettlementKey>>;
  }>,
  settleProject: ProjectReceiptLookup | undefined,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const releasedProjects = new Set<string>();
  if (!settleProject || !claims.projects?.length) return releasedProjects;
  for (const digest of claims.projects) {
    signal.throwIfAborted();
    const key = claims.projectSettlements?.[digest];
    if (!key) continue;
    if (
      workspaceEvidenceDigest(["project-slot.v1", projectLookup(key)]) !==
      digest
    )
      continue;
    const settled = await settleProject(key).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return { status: 503, body: null };
    });
    if (settled.status >= 300) continue;
    let receipt: ProjectReceipt;
    try {
      receipt = readProjectReceipt(settled.body);
    } catch {
      continue;
    }
    if (
      workspaceEvidenceDigest(["project-slot.v1", projectLookup(receipt)]) !==
      digest
    )
      continue;
    if (receipt.phase !== "accepted" && receipt.phase !== "indeterminate")
      releasedProjects.add(digest);
  }
  return releasedProjects;
}

function filterProjectClaims(
  claims: Pick<LocalSlotClaims, "projects" | "projectSettlements">,
  releasedProjects: ReadonlySet<string>,
): Pick<LocalSlotClaims, "projects" | "projectSettlements"> {
  const nextProjects = claims.projects?.filter(
    (id) => !releasedProjects.has(id),
  );
  const nextSettlements = claims.projectSettlements
    ? Object.fromEntries(
        Object.entries(claims.projectSettlements).filter(
          ([id]) =>
            !releasedProjects.has(id) && (nextProjects?.includes(id) ?? false),
        ),
      )
    : undefined;
  return {
    ...(nextProjects !== undefined ? { projects: nextProjects } : {}),
    ...(nextSettlements && Object.keys(nextSettlements).length
      ? { projectSettlements: nextSettlements }
      : {}),
  };
}

export async function reconcileStoppedAdmission(
  input: SlotAdmissionInput,
  signal: AbortSignal,
): Promise<void> {
  if (!input.active.effectiveOperations.includes(LOCAL_SLOT_CLAIMS_CAPABILITY))
    return;
  const { directory, hostId, settleProject } = input;
  const state = await readConnectorState(directory);
  if (!state.paused || state.enrollment?.credential?.hostId !== hostId) return;
  const claims = await readLocalSlotClaims(directory, hostId);
  const released =
    claims.held.length > 0
      ? await releaseProbe(input)(claims.held, signal)
      : new Set<string>();
  const releasedProjects = await findReleasedProjects(
    claims,
    settleProject,
    signal,
  );
  if (released.size === 0 && releasedProjects.size === 0) return;
  await withSqliteFileLock(join(directory, "connector"), async () => {
    signal.throwIfAborted();
    const current = await readConnectorState(directory);
    if (!current.paused || current.enrollment?.credential?.hostId !== hostId)
      return;
    const currentClaims = await readLocalSlotClaims(directory, hostId);
    await saveLocalSlotClaims(directory, {
      version: currentClaims.version,
      hostId: currentClaims.hostId,
      held: currentClaims.held.filter((id) => !released.has(id)),
      ...filterProjectClaims(currentClaims, releasedProjects),
    });
  });
}

export function createLocalSlotAdmission(
  input: SlotAdmissionInput,
): SlotAdmission {
  const { active, directory, hostId } = input;
  const readReleased = releaseProbe(input);
  type Reservation =
    | { kind: "assignment"; id: string }
    | {
        kind: "project";
        id: string;
        storeId: string;
        settlementKey: ProjectSettlementKey;
      };
  type PendingClaims = Readonly<{
    held: readonly string[];
    projects: readonly string[];
    projectSettlements?: Readonly<Record<string, ProjectSettlementKey>>;
    hostKey?: string;
  }>;
  async function reserve(
    claim: Reservation,
    releasedHeld: ReadonlySet<string>,
    releasedProjects: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<PendingClaims | null> {
    return withSqliteFileLock(join(directory, "connector"), async () => {
      signal.throwIfAborted();
      const state = await readConnectorState(directory);
      if (state.enrollment?.credential?.hostId !== hostId || state.unpaired)
        throw new Error("Local slot ownership belongs to another enrollment");
      const claims = await readLocalSlotClaims(directory, hostId);
      if (
        claim.kind === "project" &&
        state.enrollment.storeId !== claim.storeId
      )
        throw new Error("Project claim belongs to another store");
      if (
        claim.kind === "assignment"
          ? claims.held.includes(claim.id)
          : claims.projects?.includes(claim.id)
      )
        return null;
      if (state.paused) throw new Error("The supervisor owner paused new work");
      const held = claims.held.filter((id) => !releasedHeld.has(id));
      const projectClaims = filterProjectClaims(claims, releasedProjects);
      const pruned: LocalSlotClaims = {
        version: claims.version,
        hostId: claims.hostId,
        held,
        ...projectClaims,
      };
      if (localClaimsCount(pruned) >= state.slots) {
        if (
          held.length < claims.held.length ||
          (projectClaims.projects?.length ?? 0) < (claims.projects?.length ?? 0)
        ) {
          await saveLocalSlotClaims(directory, pruned);
        }
        return {
          held,
          projects: projectClaims.projects ?? [],
          ...(projectClaims.projectSettlements
            ? { projectSettlements: projectClaims.projectSettlements }
            : {}),
          hostKey: state.enrollment.hostKey,
        };
      }
      await saveLocalSlotClaims(directory, {
        ...pruned,
        held: claim.kind === "assignment" ? [...held, claim.id] : held,
        ...(claim.kind === "project"
          ? {
              projects: [...(pruned.projects ?? []), claim.id],
              projectSettlements: {
                ...(pruned.projectSettlements ?? {}),
                [claim.id]: claim.settlementKey,
              },
            }
          : {}),
      });
      return null;
    });
  }

  function settleProjectFor(
    enrollmentHostKey: string | undefined,
    signal: AbortSignal,
  ): ProjectReceiptLookup | undefined {
    if (input.settleProject) return input.settleProject;
    if (!enrollmentHostKey) return undefined;
    return (settlement) =>
      executeWorkloadControl(
        { operation: "settleProjectOperation", arguments: [settlement] },
        signal,
        enrollmentHostKey,
        input.origin,
        undefined,
        undefined,
        active.effectiveOperations,
      ).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return { status: 503, body: null };
      });
  }

  async function acquire(
    claim: Reservation,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = await reserve(claim, new Set(), new Set(), signal);
    if (!pending) return;
    const [releasedHeld, releasedProjects] = await Promise.all([
      pending.held.length > 0
        ? readReleased(pending.held, signal)
        : Promise.resolve(new Set<string>()),
      pending.projects.length > 0
        ? findReleasedProjects(
            pending,
            settleProjectFor(pending.hostKey, signal),
            signal,
          )
        : Promise.resolve(new Set<string>()),
    ]);
    if (
      (releasedHeld.size === 0 && releasedProjects.size === 0) ||
      (await reserve(claim, releasedHeld, releasedProjects, signal))
    )
      throw new Error("All of this supervisor's durable slots are occupied");
  }

  return async (command, signal) => {
    if (
      command.operation === "inspectRegistrationSource" ||
      command.operation === "manageProjectRemotes" ||
      command.operation === "disposeProjectCheckout" ||
      command.operation === "probeProjectMcp" ||
      command.operation === "runProjectSetup" ||
      command.operation === "persistProjectConfig" ||
      command.operation === "pushProjectConfig" ||
      command.operation === "getProjectOperationReceipt" ||
      command.operation === "settleProjectOperation" ||
      command.operation === "retireProjectOperation"
    ) {
      const key = projectLookup(command.arguments[0]);
      const digest = workspaceEvidenceDigest(["project-slot.v1", key]);
      signal.throwIfAborted();
      const state = await readConnectorState(directory);
      if (
        key.hostId !== hostId ||
        state.enrollment?.credential?.hostId !== hostId ||
        state.enrollment.storeId !== key.storeId ||
        state.unpaired
      )
        throw new Error("Project claim belongs to another enrollment");
      const settlementKey = projectSettlementKey(command);
      if (settlementKey)
        await acquire(
          { kind: "project", id: digest, storeId: key.storeId, settlementKey },
          signal,
        );
      return async (
        result: ExecutionHostReadResult,
        settleMissing?: ProjectReceiptLookup,
      ) => {
        const inspection = command.operation === "inspectRegistrationSource";
        let receipt: ProjectReceipt | undefined;
        if (result.status < 300) {
          receipt = !inspection
            ? readProjectReceipt(result.body)
            : result.status === 200
              ? discoveryReceipt(key, readDiscoveryPreview(result.body))
              : undefined;
        } else if (inspection && [413, 422, 503].includes(result.status)) {
          let parsed: ProjectReceipt | undefined;
          try {
            parsed = readProjectReceipt({
              ...key,
              phase: "rejected",
              error: result.body,
            });
          } catch {
            // Non-ProjectFailure framework bodies (e.g. Fastify 413) settle via lookup below.
          }
          if (
            parsed?.phase === "rejected" &&
            parsed.error.status === result.status
          ) {
            if (parsed.error.reason === "effect_unconfirmed") return;
            receipt = parsed;
          }
        }
        if (!receipt && result.status >= 300) {
          if (!settlementKey || !settleMissing) return;
          const settled = await settleMissing(settlementKey);
          if (settled.status >= 300) return;
          receipt = readProjectReceipt(settled.body);
        }
        if (!receipt) return;
        if (
          workspaceEvidenceDigest([
            "project-slot.v1",
            projectLookup(receipt),
          ]) !== digest
        )
          throw new Error("Mismatched project receipt");
        if (receipt.phase === "accepted" || receipt.phase === "indeterminate")
          return;
        await withSqliteFileLock(join(directory, "connector"), async () => {
          const current = await readLocalSlotClaims(directory, hostId);
          if (current.projects?.includes(digest)) {
            await saveLocalSlotClaims(directory, {
              version: current.version,
              hostId: current.hostId,
              held: current.held,
              ...filterProjectClaims(current, new Set([digest])),
            });
          }
        });
      };
    }
    if (
      (command.operation === "checkProjectRunner" ||
        command.operation === "checkCompanyRunner") &&
      (await readConnectorState(directory)).paused
    )
      throw new Error("The supervisor owner paused new work");
    const assignmentId = startingAssignment(command);
    if (!assignmentId) return;
    if (!active.effectiveOperations.includes(LOCAL_SLOT_CLAIMS_CAPABILITY)) {
      if (command.operation === "sendWorkspacePreparation")
        await assertConnectorPreparationCapacity(
          directory,
          input.advertisedSlots,
        );
      return;
    }
    await acquire({ kind: "assignment", id: assignmentId }, signal);
  };
}
