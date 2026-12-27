import type { IsolationIntent } from "../../../runtime/execution-isolation.ts";
import type { DarwinCommandLocalGrants } from "../../src/darwin-command-local-grants.ts";
import type { DarwinExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import type { DarwinOwnedScopeOwner } from "../../src/darwin-owned-scope.ts";
import type { HostState } from "../../src/host-state.ts";
import type { IsolationReservation, IsolationRetirement } from "../../src/isolation-store.ts";
import type { QualifiedWorkspaceCommand } from "../../src/workspace-workload-process.ts";

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { WORKSPACE_FLOW_SETUP_COMMAND, WORKSPACE_FLOW_SETUP_ID, workspaceEvidenceDigest } from "../../../runtime/workspace-prepare.ts";
import { prepareDarwinCommandLocalGrants } from "../../src/darwin-command-local-grants.ts";
import { supportsQualifiedOfflineWorkload } from "../../src/workspace-workload-process.ts";
import { workspaceIsolationKey } from "../../src/isolation-store.ts";
import { WORKSPACE_FLOW_ASSET_DIRECTORY } from "../../../runtime/workspace-input-policy.ts";
import { protectedFlowSetupRoot } from "../../src/workspace-flow-setup.ts";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root.ts";
import { SupervisorError } from "../../src/types.ts";

import {
  prepareDarwinWorkspaceCommandProfile,
  startOwnedDarwinSessionProbe,
} from "./darwin-launch.ts";

const outputLimit = 4 * 1024 * 1024;

/** Explicit developer qualification. The ordinary workspace HTTP routes never install this driver. */
export function qualifyDarwinWorkspaceCommand(
  options: Readonly<{
    root: string;
    gate: DarwinExecutableIdentity;
    shell: DarwinExecutableIdentity;
    verifier?: DarwinExecutableIdentity;
    state: HostState;
    reservation: IsolationReservation;
    intent: IsolationIntent;
    assertCapability?: () => void;
    markNativeLaunchStarted?: () => void;
    recordRetirement?: (retirement: IsolationRetirement, appliedAt?: string) => void;
  }>,
): QualifiedWorkspaceCommand {
  const { root, gate, shell, verifier, state, reservation, intent, assertCapability, markNativeLaunchStarted, recordRetirement } = options;
  const { owner } = reservation;
  const proof = {
    executionId: reservation.executionId,
    capabilityDigest: reservation.capabilityDigest,
    policyDigest: reservation.policyDigest,
    requestDigest: reservation.requestDigest,
  };

  return async ({
    request,
    command,
    cwd,
    timeoutMs,
    outputRoot,
    flowSetup,
    register,
    signal,
  }) => {
    if (
      shell.path !== "/bin/bash" ||
      owner.kind !== "workspace_command" ||
      request.command.id !== owner.commandId ||
      request.owner.runId !== owner.runId ||
      request.owner.assignmentId !== owner.assignmentId ||
      request.owner.assignmentEpoch !== owner.epoch ||
      request.owner.hostKey !== state.hostKey ||
      intent.policy.toolIds.length !== 0 ||
      !supportsQualifiedOfflineWorkload(request.payload.workload) ||
      ((request.payload.workload === "setup") !== Boolean(flowSetup)) ||
      (flowSetup && (request.payload.declarationId !== WORKSPACE_FLOW_SETUP_ID ||
        command !== WORKSPACE_FLOW_SETUP_COMMAND || outputRoot !== undefined))
    )
      throw new Error(
        "The Darwin workspace command does not match its qualified owner and executable",
      );

    const { commandId, runId, assignmentId, epoch } = owner;
    const workspace = await assertCanonicalDirectoryNoFollow(cwd);
    const address = reservation.workspace;
    const original = address && state.getWorkspace(address.handle);
    if (!original) throw new Error("Darwin workspace command has no original checkout");
    const checkout = flowSetup ? await assertCanonicalDirectoryNoFollow(original.realPath) : workspace;
    const physicalKey = workspaceIsolationKey(checkout.realPath);
    const target = {
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
    };

    function throwIfCancelledBeforeLaunch(): void {
      if (signal.aborted) {
        throw new SupervisorError(
          "CONFLICT",
          "The workspace workload was cancelled before launch",
          { details: { reason: "workspace_workload_cancelled" } },
        );
      }
    }

    function assertOwner(phase: "pending" | "registered"): string {
      if (phase === "pending") throwIfCancelledBeforeLaunch();
      else signal.throwIfAborted();
      assertCapability?.();
      const retained = state.isolation.getCommand(commandId);
      const receipt = state.getReceipt(commandId);
      const fence = state.getFence(runId);
      const adopted = address && state.getWorkspace(address.handle);
      const execution =
        address && state.getWorkspaceExecutionState(address.handle);

      if (
        retained?.execution_id !== proof.executionId ||
        retained.owner_kind !== "workspace_command" ||
        retained.phase !== phase ||
        state.isolation.hasOtherWorkspaceHold(physicalKey, proof.executionId) ||
        retained.policy_digest !== proof.policyDigest ||
        retained.authority_digest !== reservation.authorityDigest ||
        retained.capability_digest !== proof.capabilityDigest ||
        retained.request_digest !== proof.requestDigest ||
        retained.host_key !== target.hostKey ||
        retained.store_id !== target.storeId ||
        retained.supervisor_boot_id !== target.bootId ||
        receipt?.kind !== "workspace.run" ||
        receipt.phase !== "accepted" ||
        receipt.requestDigest !== proof.requestDigest ||
        receipt.runId !== runId ||
        receipt.assignmentId !== assignmentId ||
        receipt.epoch !== epoch ||
        fence?.assignmentId !== assignmentId ||
        fence.epoch !== epoch ||
        adopted?.runId !== runId ||
        adopted.releasedAt !== null ||
        adopted.realPath !== checkout.realPath ||
        (flowSetup && (!state.stateDirReal ||
          flowSetup.projectSlug !== adopted.projectSlug ||
          !address ||
          cwd !== join(protectedFlowSetupRoot({
            stateDir: state.stateDirReal, storeId: state.storeId, runId,
            handle: address.handle, generation: address.generation,
          }, flowSetup, request.owner), WORKSPACE_FLOW_ASSET_DIRECTORY))) ||
        execution?.generation !== request.payload.generation ||
        execution.operationClaimId !== null ||
        execution.materializationGeneration !==
          request.payload.inputGeneration ||
        execution.materializationDigest !== request.payload.inputDigest
      )
        throw new Error(
          "Darwin workspace command lost its accepted request or workspace owner",
        );
      return adopted.projectSlug;
    }

    const projectId = assertOwner("pending");
    const privateRoot = await mkdtemp(join(root, "check."));
    let retired = false;
    let launched = false;
    let localGrants: DarwinCommandLocalGrants | undefined;
    const cacheLifetime = new AbortController();
    let appliedAt: string | undefined;

    try {
      await mkdir(join(privateRoot, "home"), { mode: 0o700 });
      await mkdir(join(privateRoot, "temp"), { mode: 0o700 });
      const cacheOwner = {
        executionId: reservation.executionId,
        projectId,
        toolFamily: "workspace-command",
        intent,
      };
      const grants = await prepareDarwinCommandLocalGrants({
        parent: await assertCanonicalDirectoryNoFollow(privateRoot),
        owner: cacheOwner,
        tools: [],
        ownerSignal: AbortSignal.any([signal, cacheLifetime.signal]),
        isCurrent: () => {
          const phase = state.isolation.getCommand(commandId)?.phase;
          return (phase === "pending" || phase === "registered") &&
            assertOwner(phase) === projectId;
        },
      });
      localGrants = grants;
      const environment = {
        cache: grants.cache,
        cacheSignal: grants.signal,
        commandIntent: intent,
        home: await assertCanonicalDirectoryNoFollow(join(privateRoot, "home")),
        temp: await assertCanonicalDirectoryNoFollow(join(privateRoot, "temp")),
        ...(flowSetup ? { setupDirectory: workspace } : {}),
        ...(outputRoot
          ? { output: await assertCanonicalDirectoryNoFollow(outputRoot) }
          : {}),
      };
      let commandScript: string | undefined;

      if (!flowSetup) {
        if (command.includes("\0"))
          throw new Error("Darwin workspace command contains a NUL byte");
        commandScript = join(privateRoot, "command.sh");
        await writeFile(commandScript, command, { flag: "wx", mode: 0o600 });
      }
      const profile = await prepareDarwinWorkspaceCommandProfile(
        checkout,
        shell.path,
        environment,
        commandScript,
      );
      const profilePath = join(privateRoot, "profile.sb");

      await writeFile(profilePath, profile.source, { flag: "wx", mode: 0o600 });
      const nativeOwner: DarwinOwnedScopeOwner = {
        reservation,
        workspace: checkout,
        target,
        async registerScope({ registration, workerPid }) {
          assertOwner("pending");
          register(workerPid, registration);
        },
        async assertCurrent() {
          assertOwner("registered");
          await grants.verify(cacheOwner);
        },
        assertReleaseAuthority() {
          assertOwner("registered");
          appliedAt ??= new Date().toISOString();
        },
        lifecycle: {
          requestRetirement: () => state.isolation.requestRetirement(proof),
          holdUncertainRetirement: () =>
            state.isolation.hold({
              ...proof,
              reason: "scope_unverified",
              nextRetryAt: new Date().toISOString(),
            }),
          recordVerifiedRetirement(evidence) {
            const witness = evidence.scope.registration.witness;
            const retirementDigest = workspaceEvidenceDigest(evidence);
            const stored = state.isolation.getCommand(commandId);

            let retirement: IsolationRetirement;
            if (stored?.native_scope_key === witness.scopeKey)
              retirement = {
                ...proof,
                kind: "scope_empty",
                nativeScopeKey: witness.scopeKey,
                retirementDigest,
              };
            else if (
              stored?.native_scope_key === null &&
              !evidence.authorizationSent &&
              evidence.terminal.exitCode === 137
            )
              retirement = {
                ...proof,
                kind: "no_start",
                retirementDigest,
              };
            else
              throw new Error(
                "Darwin workspace command lacks matching native retirement evidence",
              );
            if (recordRetirement)
              recordRetirement(retirement, evidence.authorizationSent ? appliedAt : undefined);
            else state.isolation.retire(retirement);
            retired = true;
          },
        },
      };
      const timeout = Math.min(
        timeoutMs,
        60_000,
        intent.policy.limits.timeoutMs,
        Date.parse(intent.expiresAt) - Date.now(),
      );
      const deadline = performance.now() + timeout;
      const transport = await startOwnedDarwinSessionProbe({
        gatePath: gate.path,
        gateIdentity: gate,
        ...(verifier ? { gatePeerVerifier: verifier } : {}),
        fixtureRoot: root,
        workingDirectory: cwd,
        executable: shell.path,
        executableIdentity: shell,
        profilePath,
        profileSha256: profile.sha256,
        args: flowSetup ? ["--noprofile", "--norc", "./setup.sh"] : ["--noprofile", "--norc", commandScript!],
        ...(commandScript ? { commandScript } : {}),
        owner: nativeOwner,
        commandEnvironment: environment,
        mode: { kind: "developer" },
        timeoutMs: timeout,
        signal: grants.signal,
        onBootstrapAttempt() {
          launched = true;
          markNativeLaunchStarted?.();
        },
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      const collect = (target: Buffer[]) => (chunk: Buffer) => {
        if (truncated) return;
        target.push(chunk.subarray(0, Math.max(0, outputLimit - bytes)));
        bytes += chunk.length;
        if (bytes > outputLimit) {
          truncated = true;
          transport.stop();
        }
      };

      transport.io.on("data", collect(stdout)).resume();
      transport.stderr.on("data", collect(stderr)).resume();
      const stop = () => transport.stop();

      grants.signal.addEventListener("abort", stop, { once: true });
      if (grants.signal.aborted) stop();
      try {
        const terminal = await transport.waitForRetirement();
        const workerExit = "workerExit" in terminal;
        const workerSignal = workerExit ? terminal.signal : null;

        return {
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          exitCode:
            workerExit && workerSignal === null && !signal.aborted && !truncated
              ? terminal.exitCode
              : null,
          signal:
            workerExit && !signal.aborted && !truncated
              ? workerSignal
              : !workerExit && terminal.exitCode === 137
                ? "SIGKILL"
                : null,
          processOutcome: signal.aborted
            ? "cancelled"
            : truncated
              ? "signalled"
              : !workerExit && terminal.exitCode === 137
                ? performance.now() >= deadline
                  ? "timedOut"
                  : "interrupted"
                : workerSignal !== null
                  ? "signalled"
                  : "exited",
          truncated,
          retired,
        };
      } finally {
        grants.signal.removeEventListener("abort", stop);
        await transport.dispose();
      }
    } catch (error) {
      if (!launched && signal.aborted) {
        throw new SupervisorError(
          "CONFLICT",
          "The workspace workload was cancelled before launch",
          { details: { reason: "workspace_workload_cancelled" } },
        );
      }
      throw error;
    } finally {
      cacheLifetime.abort();
      if (retired || !launched) {
        await localGrants?.dispose(async () => {
          if (launched && !retired) throw new Error("Private Darwin cache lacks native retirement evidence");
        });
        await rm(privateRoot, { recursive: true, force: true });
      }
    }
  };
}
