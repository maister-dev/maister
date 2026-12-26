import type {
  ProjectSetup,
  ProjectSetupRequest,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { HostState } from "./host-state";
import type { IsolationRetirement } from "./isolation-store";
import type { ProtectedProjectSetupDriver } from "./protected-project-setup";

import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  readProjectSetup,
  readProjectSetupRequest,
} from "../../runtime/execution-host-project-operation";
import { exactRecord } from "../../runtime/execution-host-reads";
import {
  isWorkspaceInputPath,
  hasWorkspaceInputPathCollision,
  WORKSPACE_INPUT_MAX_FILES,
} from "../../runtime/workspace-input-policy";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { readProjectInput } from "./managed-project-input";
import { privateDirectory } from "./prepare-owned-workspace";
import {
  isolationUnavailable,
  verifyProtectedOperationReplay,
} from "./protected-isolation-pipeline";
import { withSqliteFileLock } from "./sqlite-file-lock";
import {
  completedFingerprint,
  inspectSetupFiles,
} from "./workspace-flow-setup";
import { workspaceShellLaunch } from "./workspace-platform";
import { executeWorkspaceWorkloadProcess } from "./workspace-workload-process";
import { SupervisorError } from "./types";
import { qualifyProtectedProjectSetup } from "./protected-project-setup";
import { assertCanonicalDirectoryNoFollow } from "./workspace-file-root";

function invalid(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "Invalid sealed dependency setup material",
  );
}

function canCompleteSetup(
  isolation: ReturnType<typeof qualifyProtectedProjectSetup>,
): boolean {
  try {
    isolation.assertCompletionAuthority();

    return true;
  } catch (error) {
    // The process is already retired. Expired authority disallows publishing
    // its output, but does not invalidate its proof of retirement.
    if (error instanceof SupervisorError && error.code === "PRECONDITION")
      return false;
    throw error;
  }
}

function readFiles(bytes: Buffer, scriptDigest: string) {
  let parsed: unknown;

  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    invalid();
  }
  if (!Array.isArray(parsed) || parsed.length > WORKSPACE_INPUT_MAX_FILES)
    invalid();
  const files = parsed.map((value: unknown) => {
    const row = exactRecord(value, ["path", "bytes", "executable"]);

    if (
      !row ||
      typeof row.path !== "string" ||
      !isWorkspaceInputPath(row.path) ||
      typeof row.executable !== "boolean" ||
      typeof row.bytes !== "string"
    )
      invalid();
    const content = Buffer.from(row.bytes, "base64");

    if (content.toString("base64") !== row.bytes) invalid();

    return { path: row.path, content, executable: row.executable };
  });
  const script = files.find((f) => f.path === "setup.sh");

  if (
    hasWorkspaceInputPathCollision(files.map((f) => f.path)) ||
    !script ||
    createHash("sha256").update(script.content).digest("hex") !== scriptDigest
  )
    invalid();

  return files;
}

/** Under the physical lock, only the exact finished writer can release this target. */
async function reconcileSetupWriter(
  state: HostState,
  claim: ProjectSetup,
  owner: string,
): Promise<void> {
  const info = await lstat(owner).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

  if (!info) return;
  if (!info.isFile() || info.size > 65536) invalid();
  const metadata = await readFile(owner, "utf8");

  if (metadata.startsWith("{")) {
    let writer: ProjectSetup | undefined;

    try {
      writer = readProjectSetupRequest(JSON.parse(metadata));
    } catch {
      throw new SupervisorError("PRECONDITION", "Unresolved dependency setup");
    }
    if (
      writer.physicalKey === claim.physicalKey &&
      writer.storeId === claim.storeId &&
      writer.hostId === claim.hostId
    ) {
      const receipt = state.projectOperations.lookup(writer);
      const scope = state.isolation.getOperation(writer.operationId);
      const unverifiedAutoRejection =
        receipt?.phase === "rejected" &&
        (receipt.error?.reason === "source_unavailable" ||
          (scope !== null &&
            scope.retirement_kind === "os_boot_changed" &&
            scope.applied_at === null));

      if (
        receipt &&
        ["completed", "rejected", "retired"].includes(receipt.phase) &&
        !unverifiedAutoRejection &&
        !state.isolation.hasOperationHold(writer.operationId) &&
        !state.isolation.hasWorkspaceHold(claim.physicalKey)
      ) {
        await unlink(owner);

        return;
      }
    }
  }
  throw new SupervisorError("PRECONDITION", "Unresolved dependency setup");
}

export async function applyProjectSetup(
  state: HostState,
  claim: ProjectSetup,
): Promise<ProjectReceipt> {
  return applySetup(state, readProjectSetup(claim));
}

export async function applyProtectedProjectSetup(
  state: HostState,
  claim: ProjectSetup,
  intent: IsolationIntent,
  driver: ProtectedProjectSetupDriver | undefined,
): Promise<ProjectReceipt> {
  const request = readProjectSetupRequest({
    ...claim,
    isolationIntent: intent,
  });
  const prior = state.projectOperations.lookup(request);

  if (prior) return protectedSetupReplay(state, claim, intent, prior);
  if (!driver)
    throw new SupervisorError(
      "PRECONDITION",
      "Protected dependency setup driver is unavailable",
      {
        details: { reason: "isolation_unavailable" },
      },
    );

  return applySetup(state, request, {
    intent,
    qualification: qualifyProtectedProjectSetup({
      state,
      claim,
      intent,
      driver,
    }),
  });
}

function protectedSetupReplay(
  state: HostState,
  claim: ProjectSetup,
  value: IsolationIntent,
  receipt: ProjectReceipt,
): ProjectReceipt {
  return verifyProtectedOperationReplay({
    state,
    ownerKind: "project_setup",
    operationId: claim.operationId,
    projectId: claim.projectId,
    requestDigest: claim.requestDigest,
    authorityDigest: claim.authorityDigest,
    deadline: claim.deadline,
    intent: value,
    receipt,
    fail: (message) =>
      isolationUnavailable(
        message ?? "Retained setup lacks this operation's isolation evidence",
      ),
  });
}

async function applySetup(
  state: HostState,
  claim: ProjectSetupRequest,
  protection?: {
    intent: IsolationIntent;
    qualification: ReturnType<typeof qualifyProtectedProjectSetup>;
  },
): Promise<ProjectReceipt> {
  const isolation = protection?.qualification;
  const replayReceipt = (receipt: ProjectReceipt): ProjectReceipt => {
    if (protection)
      return protectedSetupReplay(state, claim, protection.intent, receipt);
    if (state.isolation.getOperation(claim.operationId))
      throw new SupervisorError(
        "PRECONDITION",
        "Protected setup requires its original isolation request",
        { details: { reason: "isolation_unavailable" } },
      );

    return receipt;
  };

  if (!state.stateDirReal) invalid();
  const root = state.stateDirReal;
  const receipts = state.projectOperations;
  const replay = receipts.lookup(claim);

  if (replay) return replayReceipt(replay);
  receipts.requireSetup(claim);
  const files = readFiles(
    await readProjectInput(root, claim.projection),
    claim.scriptDigest,
  );
  const base = await privateDirectory(root, "dependency-setups");

  return withSqliteFileLock(
    join(base, claim.physicalKey + ".lock"),
    async () => {
      const prior = receipts.lookup(claim);

      if (prior) return replayReceipt(prior);
      const resource = await privateDirectory(base, claim.physicalKey);
      // A pending writer owns the whole physical target, including older generations.
      const owner = join(resource, "running");

      await reconcileSetupWriter(state, claim, owner);
      const generation = await privateDirectory(resource, claim.materialKey);
      const cwd = join(generation, "material");
      const marker = await completedFingerprint(generation);

      if (marker && marker !== (await inspectSetupFiles(cwd)).fingerprint)
        invalid();
      if (marker && isolation)
        throw new SupervisorError(
          "PRECONDITION",
          "Retained setup lacks this operation's isolation evidence",
          {
            details: { reason: "isolation_unavailable" },
          },
        );
      const shellBinary = isolation
        ? null
        : workspaceShellLaunch("./setup.sh").binary;

      isolation?.assertCapability();
      const previous = receipts.acceptSetup(claim, isolation?.reservation);

      if (previous) return replayReceipt(previous);
      const complete = (
        completion?: Awaited<
          ReturnType<NonNullable<typeof isolation>["run"]>
        >["completion"],
      ) =>
        receipts.complete(
          claim,
          {
            objectId: claim.operationId,
            byteLength: 0,
            sha256: createHash("sha256").digest("hex"),
          },
          undefined,
          completion,
        );

      if (marker) return complete();
      let executed = false;
      let rejecting = false;
      let ownerCreated = false;
      const noStartRetirement = (): IsolationRetirement | undefined => {
        if (!protection) return undefined;
        const proof = {
          executionId: protection.qualification.reservation.executionId,
          capabilityDigest:
            protection.qualification.reservation.capabilityDigest,
          policyDigest: protection.qualification.reservation.policyDigest,
          requestDigest: protection.qualification.reservation.requestDigest,
        };

        return {
          ...proof,
          kind: "no_start",
          retirementDigest: workspaceEvidenceDigest({
            protocol: "project-setup-no-start.v1",
            ...proof,
            target: protection.intent.target,
          }),
        };
      };
      const rejectSetup = async (
        renameDir: boolean,
        retirement?: IsolationRetirement,
      ) => {
        rejecting = true;
        if (renameDir) {
          await rename(
            cwd,
            join(generation, "failed-" + claim.operationId),
          ).catch(async () => {
            await rm(cwd, { recursive: true, force: true }).catch(
              () => undefined,
            );
          });
        } else {
          await rm(cwd, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
        const effectiveRetirement =
          retirement ?? (!executed ? noStartRetirement() : undefined);
        const failure = receipts.reject(
          claim,
          {
            code: "PRECONDITION",
            status: 409,
            reason: "host_setup_unverified",
          },
          effectiveRetirement,
        );

        await unlink(owner).catch(() => undefined);

        return failure;
      };

      // Exclusive creation survives process death. A missing verified receipt
      // never authorizes a second process, even for a changed generation.
      let protectedResult:
        | Awaited<ReturnType<NonNullable<typeof isolation>["run"]>>
        | undefined;
      try {
        const remaining = Date.parse(claim.deadline) - Date.now();

        if (remaining <= 0) return await rejectSetup(false);
        await writeFile(owner, JSON.stringify(claim), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        ownerCreated = true;
        await mkdir(cwd, { mode: 0o700 });
        for (const file of files) {
          const path = join(cwd, file.path);

          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await writeFile(path, file.content, {
            mode: file.executable ? 0o700 : 0o600,
            flag: "wx",
          });
        }
        const launchRemaining = Date.parse(claim.deadline) - Date.now();

        if (launchRemaining <= 0) return await rejectSetup(false);
        protectedResult = isolation
          ? await isolation.run(
              await assertCanonicalDirectoryNoFollow(cwd),
              () => {
                executed = true;
              },
            )
          : undefined;

        if (protectedResult) {
          if (protectedResult.timedOut || protectedResult.exitCode !== 0) {
            return await rejectSetup(
              true,
              protectedResult.completion.retirement,
            );
          }
        } else {
          if (!shellBinary) invalid();
          const result = await executeWorkspaceWorkloadProcess({
            cwd,
            launch: { binary: shellBinary, arguments: ["./setup.sh"] },
            timeoutMs: Math.min(launchRemaining, 60000),
            signal: AbortSignal.timeout(launchRemaining),
            answerFiles: {},
            register: () => {
              receipts.requireSetup(claim);
              executed = true;
            },
          });

          if (!result.retired) return receipts.markIndeterminate(claim);
          if (result.processOutcome !== "exited" || result.exitCode !== 0)
            return await rejectSetup(true);
        }
        let fingerprint: string;

        try {
          ({ fingerprint } = await inspectSetupFiles(cwd));
        } catch (error) {
          if (
            error instanceof SupervisorError &&
            error.code === "PRECONDITION"
          ) {
            return await rejectSetup(
              true,
              protectedResult?.completion.retirement,
            );
          }
          throw error;
        }
        const completePath = join(generation, "complete");

        if (isolation && protectedResult && !canCompleteSetup(isolation))
          return await rejectSetup(true, protectedResult.completion.retirement);
        await writeFile(completePath, fingerprint, {
          flag: "wx",
          mode: 0o400,
          flush: true,
        });
        let receipt: ProjectReceipt;

        try {
          if (isolation && protectedResult && !canCompleteSetup(isolation)) {
            await unlink(completePath);

            return await rejectSetup(true, protectedResult.completion.retirement);
          }
          receipt = complete(protectedResult?.completion);
        } catch (error) {
          await unlink(completePath).catch(() => undefined);
          throw error;
        }

        await unlink(owner).catch(() => undefined);

        return receipt;
      } catch (error) {
        if (!rejecting && !executed && error instanceof SupervisorError) {
          try {
            return await rejectSetup(false);
          } catch (rejectError) {
            if (ownerCreated && !executed)
              await unlink(owner).catch(() => undefined);
            isolation?.hold();
            if (receipts.lookup(claim)?.phase === "accepted")
              receipts.markIndeterminate(claim);
            throw rejectError;
          }
        }
        if (ownerCreated && !executed)
          await unlink(owner).catch(() => undefined);
        if (
          state.isolation.getOperation(claim.operationId)?.phase !== "retired"
        ) {
          isolation?.hold();
        }
        if (receipts.lookup(claim)?.phase === "accepted")
          receipts.markIndeterminate(claim);
        throw error;
      }
    },
    Math.max(0, Date.parse(claim.deadline) - Date.now()),
  );
}
