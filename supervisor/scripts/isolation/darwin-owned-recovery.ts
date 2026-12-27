import type { HostState } from "../../src/host-state.ts";
import type { DarwinOwnedScopeOwner } from "../../src/darwin-owned-scope.ts";
import type {
  DarwinOwnedScopeRegistration,
  DarwinOwnedSessionRetirement,
} from "../../src/session-process-transport.ts";

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json.ts";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare.ts";
import {
  type DarwinExecutableIdentity,
  verifyExecutableIdentity,
} from "../../src/darwin-executable-identity.ts";
import { workspaceIsolationKey } from "../../src/isolation-store.ts";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events.ts";
import { readHostProcessContext } from "../../src/session-process-context.ts";
import {
  assertCanonicalDirectoryNoFollow,
  verifyWorkspaceFileRoot,
  type WorkspaceFileRoot,
} from "../../src/workspace-file-root.ts";
import {
  parseLaunchctlPrint,
  type LaunchctlPrintSummary,
} from "./darwin-launch-control.ts";

const execute = promisify(execFile);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const pid = z.number().int().min(2).max(2147483647);
const witnessSchema = z.strictObject({
  driver: z.literal("darwin_seatbelt"),
  scopeKey: z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/u)
    .refine((id) => BigInt(id) > 1n && BigInt(id) <= 18446744073709551615n),
  monitorPid: pid,
});

type RecoveryAddress = Readonly<{
  root: string;
  channel: string;
  record: string;
  label: string;
  uid: number;
  observer: DarwinExecutableIdentity;
}>;

function refuse(): never {
  throw new Error(
    "Darwin owned recovery evidence does not match the original scope",
  );
}

export function darwinOwnedRecoveryAddress(
  root: string,
  executionId: string,
  uid: number,
  observer: DarwinExecutableIdentity | undefined,
): RecoveryAddress {
  if (!observer || !z.uuid().safeParse(executionId).success) return refuse();

  return {
    root,
    channel: join(root, `owned.${executionId}`),
    record: join(root, `recovery.${executionId}.json`),
    label: `dev.maister.isolation.fixture.${executionId}`,
    uid,
    observer,
  };
}

export async function inspectOriginalDarwinDeveloperService(
  address: RecoveryAddress,
  scopeKey: string,
): Promise<Readonly<{ pid: number | null; exitCode: number | null }>> {
  const target = `gui/${address.uid}/${address.label}`;
  const { stdout } = await execute("/bin/launchctl", ["print", target], {
    timeout: 3000,
    env: { LC_ALL: "C" },
  });
  let parsed: LaunchctlPrintSummary;

  try {
    parsed = parseLaunchctlPrint(stdout, target);
  } catch (cause) {
    throw new Error("Invalid Darwin recovery evidence from launchctl", { cause });
  }

  if (parsed.path !== join(address.channel, "fixture.plist"))
    throw new Error("Darwin recovery evidence has a different plist path");
  if (parsed.runs !== 1)
    throw new Error("Darwin recovery evidence requires one launchd run");
  if (parsed.coalitionId === null) {
    // Some launchctl versions omit the entire resource coalition section.
    // Require launchd itself to confirm both the original ID and job name.
    const { observer } = address;
    const binary = await verifyExecutableIdentity(observer.path, observer);

    try {
      await execute(binary, ["service", scopeKey, address.label], {
        timeout: 1000,
        env: {},
      });
    } catch (cause) {
      throw new Error("Unconfirmed Darwin recovery evidence for the native coalition", { cause });
    }
  } else if (parsed.coalitionId !== scopeKey) {
    throw new Error("Darwin recovery evidence has a different coalition ID");
  }

  return {
    pid: parsed.pid !== null ? pid.parse(parsed.pid) : null,
    exitCode: parsed.exitCode,
  };
}

type OwnerSnapshot = Readonly<{
  target: DarwinOwnedScopeOwner["target"];
  hostSessionId: string;
  executionId: string;
  owner: DarwinOwnedScopeRegistration["reservation"]["owner"];
  proof: Omit<DarwinOwnedScopeRegistration["registration"], "witness">;
  authorityDigest: string;
  workspace: DarwinOwnedScopeRegistration["reservation"]["workspace"];
  workspaceRoot: WorkspaceFileRoot;
  physical: DarwinOwnedScopeRegistration["reservation"]["physical"];
  witness: DarwinOwnedScopeRegistration["registration"]["witness"];
  workerPid: number;
}>;

export type DurableRecovery = Readonly<{
  snapshot: OwnerSnapshot;
  verifyWorkspace: () => Promise<unknown>;
  retire: (
    terminal: DarwinOwnedSessionRetirement,
    counts: readonly [string, string],
  ) => void;
}>;

async function privateFile(path: string, uid: number, size: number) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const stat = await file.stat({ bigint: true });

    if (
      !stat.isFile() ||
      stat.uid !== BigInt(uid) ||
      (stat.mode & 0o777n) !== 0o600n ||
      stat.nlink !== 1n ||
      stat.size > BigInt(size)
    )
      return refuse();

    return {
      identity: {
        dev: String(stat.dev),
        ino: String(stat.ino),
        birthtimeNs: String(stat.birthtimeNs),
      },
      content: await file.readFile("utf8"),
    };
  } finally {
    await file.close();
  }
}

async function recoveryRecord(
  address: RecoveryAddress,
  snapshot: OwnerSnapshot,
) {
  const [root, channel] = await Promise.all([
    assertCanonicalDirectoryNoFollow(address.root),
    assertCanonicalDirectoryNoFollow(address.channel, address.root),
  ]);
  const [marker, plist] = await Promise.all([
    privateFile(join(address.channel, "retired"), address.uid, 1),
    privateFile(join(address.channel, "fixture.plist"), address.uid, 100_000),
  ]);

  await Promise.all([
    verifyWorkspaceFileRoot(root),
    verifyWorkspaceFileRoot(channel),
  ]);

  return {
    marker: marker.content,
    record: canonicalCommandJson({
      version: 1,
      owner: snapshot,
      root,
      channel,
      marker: marker.identity,
      plist: plist.identity,
      definition: workspaceEvidenceDigest(plist.content),
    }),
  };
}

export async function retainDeveloperDarwinOwnedRecovery(
  address: RecoveryAddress,
  owner: Readonly<{
    hostSessionId: string;
    target: DarwinOwnedScopeOwner["target"];
    workspaceRoot: WorkspaceFileRoot;
  }>,
  scope: DarwinOwnedScopeRegistration,
): Promise<void> {
  const { reservation, registration, workerPid } = scope;
  const { witness, ...proof } = registration;
  const record = await recoveryRecord(address, {
    ...owner,
    executionId: reservation.executionId,
    owner: reservation.owner,
    proof,
    authorityDigest: reservation.authorityDigest,
    workspace: reservation.workspace,
    physical: reservation.physical,
    witness,
    workerPid,
  });

  await writeFile(address.record, record.record, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
}

export async function assertOriginalDeveloperDarwinOwnedRecovery(
  address: RecoveryAddress,
  snapshot: OwnerSnapshot,
): Promise<boolean> {
  const [original, actual] = await Promise.all([
    privateFile(address.record, address.uid, 16_384),
    recoveryRecord(address, snapshot),
  ]);

  if (
    original.content !== actual.record ||
    (actual.marker !== "" && actual.marker !== "C")
  )
    return refuse();

  return actual.marker === "C";
}

/** Reconstruct the separate gated job only from the original ACP owner and its child row. */
export function readDarwinCompanionRecovery(
  state: HostState,
  parent: DurableRecovery,
): DurableRecovery | null {
  const original = parent.snapshot;
  const child = state.isolationMcpFacades.get(original.executionId);

  if (
    !child ||
    (child.phase === "retired" && child.retirement_kind === "no_start")
  )
    return null;
  if (
    child.host_session_id !== original.hostSessionId ||
    child.authority_digest !== original.authorityDigest ||
    child.execution_id === original.executionId ||
    child.driver !== "darwin_seatbelt" ||
    !child.native_witness_json ||
    (child.phase === "retired" && child.retirement_kind !== "scope_empty")
  )
    return refuse();
  const witness = witnessSchema.parse(JSON.parse(child.native_witness_json));
  const workerPid = pid.parse(child.worker_pid);

  if (
    witness.scopeKey === original.witness.scopeKey ||
    witness.scopeKey !== child.native_scope_key ||
    witness.monitorPid === workerPid ||
    canonicalCommandJson(witness) !== child.native_witness_json
  )
    return refuse();
  const snapshot: OwnerSnapshot = {
    ...original,
    executionId: child.execution_id,
    proof: { ...original.proof, executionId: child.execution_id },
    witness,
    workerPid,
  };

  return {
    snapshot,
    verifyWorkspace: parent.verifyWorkspace,
    retire(terminal, counts) {
      const current = readDurableDarwinOwnedRecovery(
        state,
        original.executionId,
      );
      const companion = readDarwinCompanionRecovery(state, current);

      if (
        !companion ||
        canonicalCommandJson(companion.snapshot) !==
          canonicalCommandJson(snapshot)
      )
        return refuse();
      const liveChild = state.isolationMcpFacades.get(original.executionId);

      if (!liveChild || liveChild.execution_id !== snapshot.executionId)
        return refuse();
      // The live controller may already have committed its own affirmative proof.
      if (liveChild.phase === "retired") return;
      state.isolationMcpFacades.retire({
        parentExecutionId: original.executionId,
        executionId: snapshot.executionId,
        authorityDigest: snapshot.authorityDigest,
        kind: "scope_empty",
        nativeScopeKey: witness.scopeKey,
        retirementDigest: workspaceEvidenceDigest({
          protocol: "darwin-mcp-recovery.v1",
          parentExecutionId: original.executionId,
          snapshot,
          terminal,
          counts,
          osBootIdentity: liveChild.os_boot_identity,
        }),
      });
    },
  };
}

export function readDurableDarwinOwnedRecovery(
  state: HostState,
  executionId: string,
): DurableRecovery {
  const row = state.isolation.get(executionId);
  const context = readHostProcessContext();

  if (
    !row ||
    (row.phase === "retired" && row.retirement_kind !== "scope_empty") ||
    row.driver !== "darwin_seatbelt" ||
    row.owner_kind !== "acp_session" ||
    row.host_key !== state.hostKey ||
    row.store_id !== state.storeId ||
    row.supervisor_boot_id === state.bootId ||
    row.os_boot_identity !== context.osBootIdentity ||
    row.pid_namespace !== "darwin" ||
    row.pid_namespace !== context.pidNamespace ||
    !row.registered_at ||
    !row.native_witness_json ||
    !row.command_id ||
    row.session_process_command_id !== row.command_id ||
    !row.run_id ||
    !row.assignment_id ||
    row.epoch === null ||
    !row.workspace_handle ||
    row.workspace_generation === null ||
    !row.physical_key ||
    row.physical_generation === null
  )
    return refuse();

  const processOwner = state
    .sessionProcessesForRun(row.run_id)
    .find(({ commandId }) => commandId === row.command_id);
  const receipt = state.getReceipt(row.command_id);
  const workspace = state.getWorkspace(row.workspace_handle);
  const fileRoot = workspace?.fileRoots?.workspace;
  const generation = state.getWorkspaceExecutionState(row.workspace_handle);
  const witness = witnessSchema.parse(JSON.parse(row.native_witness_json));
  const worker = pid.safeParse(processOwner?.processGroup);

  if (
    !worker.success ||
    witness.scopeKey !== row.native_scope_key ||
    witness.monitorPid === worker.data ||
    canonicalCommandJson(witness) !== row.native_witness_json ||
    processOwner?.phase !==
      (row.phase === "retired" ? "released" : "registered") ||
    !processOwner.hostSessionId ||
    processOwner.assignmentId !== row.assignment_id ||
    processOwner.epoch !== row.epoch ||
    processOwner.osBootIdentity !== row.os_boot_identity ||
    processOwner.pidNamespace !== row.pid_namespace ||
    receipt?.kind !== "session.create" ||
    receipt.hostKey !== row.host_key ||
    receipt.runId !== row.run_id ||
    receipt.assignmentId !== row.assignment_id ||
    receipt.epoch !== row.epoch ||
    receipt.requestDigest !== row.request_digest ||
    (receipt.hostSessionId !== null &&
      receipt.hostSessionId !== processOwner.hostSessionId) ||
    !workspace ||
    workspace.runId !== row.run_id ||
    workspace.releasedAt ||
    !fileRoot ||
    workspace.realPath !== fileRoot.realPath ||
    generation?.generation !== row.workspace_generation ||
    row.physical_generation !== row.workspace_generation ||
    workspaceIsolationKey(fileRoot.realPath) !== row.physical_key
  )
    return refuse();

  if (receipt.phase === "completed") {
    const result = ProtectedSessionCreateResultSchema.safeParse(receipt.body);

    if (
      !result.success ||
      receipt.httpStatus !== 201 ||
      receipt.hostSessionId !== null ||
      !receipt.eventId ||
      !receipt.completedAt ||
      !row.applied_at ||
      !row.applied_digest ||
      result.data.sessionId !== processOwner.hostSessionId
    )
      return refuse();
    const applied = result.data.isolationApplied;

    if (
      applied.driver !== row.driver ||
      applied.executionId !== executionId ||
      applied.policyDigest !== row.policy_digest ||
      applied.authorityDigest !== row.authority_digest ||
      applied.owner.kind !== "acp_session" ||
      applied.owner.commandId !== row.command_id ||
      applied.owner.runId !== row.run_id ||
      applied.owner.assignmentId !== row.assignment_id ||
      applied.owner.assignmentEpoch !== row.epoch ||
      applied.target.hostKey !== row.host_key ||
      applied.target.storeId !== row.store_id ||
      applied.target.bootId !== row.supervisor_boot_id ||
      applied.target.capabilityDigest !== row.capability_digest ||
      applied.target.workspace?.id !== row.workspace_handle ||
      applied.target.workspace.generation !== row.workspace_generation ||
      workspaceEvidenceDigest(applied) !== row.applied_digest
    )
      return refuse();
  } else if (row.applied_digest !== null) {
    return refuse();
  }

  const snapshot: OwnerSnapshot = {
    target: {
      hostKey: row.host_key,
      storeId: row.store_id,
      bootId: row.supervisor_boot_id,
    },
    hostSessionId: processOwner.hostSessionId,
    executionId,
    owner: {
      kind: "acp_session",
      commandId: row.command_id,
      runId: row.run_id,
      assignmentId: row.assignment_id,
      epoch: row.epoch,
      ...(row.acp_slot === null ? {} : { slot: row.acp_slot }),
    },
    proof: {
      executionId,
      capabilityDigest: digest.parse(row.capability_digest),
      policyDigest: digest.parse(row.policy_digest),
      requestDigest: digest.parse(row.request_digest),
    },
    authorityDigest: row.authority_digest,
    workspace: {
      handle: row.workspace_handle,
      generation: row.workspace_generation,
    },
    workspaceRoot: fileRoot,
    physical: { key: row.physical_key, generation: row.physical_generation },
    witness,
    workerPid: worker.data,
  };

  return {
    snapshot,
    verifyWorkspace: () => verifyWorkspaceFileRoot(fileRoot),
    retire(
      terminal: DarwinOwnedSessionRetirement,
      counts: readonly [string, string],
    ) {
      const current = readDurableDarwinOwnedRecovery(state, executionId);

      if (
        canonicalCommandJson(current.snapshot) !==
        canonicalCommandJson(snapshot)
      )
        return refuse();
      state.isolation.retire({
        ...snapshot.proof,
        kind: "scope_empty",
        nativeScopeKey: witness.scopeKey,
        retirementDigest: workspaceEvidenceDigest({
          protocol: "darwin-owned-recovery.v1",
          snapshot,
          terminal,
          counts,
          osBootIdentity: row.os_boot_identity,
        }),
      });
    },
  };
}
