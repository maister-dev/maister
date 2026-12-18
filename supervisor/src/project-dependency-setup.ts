import type {
  ProjectSetup,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";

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
import { readProjectSetup } from "../../runtime/execution-host-project-operation";
import { exactRecord } from "../../runtime/execution-host-reads";
import {
  isWorkspaceInputPath,
  hasWorkspaceInputPathCollision,
  WORKSPACE_INPUT_MAX_FILES,
} from "../../runtime/workspace-input-policy";

import { readProjectInput } from "./managed-project-input";
import { privateDirectory } from "./prepare-owned-workspace";
import { withSqliteFileLock } from "./sqlite-file-lock";
import {
  completedFingerprint,
  inspectSetupFiles,
} from "./workspace-flow-setup";
import { workspaceShellLaunch } from "./workspace-platform";
import { executeWorkspaceWorkloadProcess } from "./workspace-workload-process";
import { SupervisorError } from "./types";

function invalid(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "Invalid sealed dependency setup material",
  );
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
      writer = readProjectSetup(JSON.parse(metadata));
    } catch {
      throw new SupervisorError("PRECONDITION", "Unresolved dependency setup");
    }
    if (
      writer.physicalKey === claim.physicalKey &&
      writer.storeId === claim.storeId &&
      writer.hostId === claim.hostId
    ) {
      const receipt = state.projectOperations.lookup(writer);
      if (
        receipt &&
        ["completed", "rejected", "retired"].includes(receipt.phase)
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
  if (!state.stateDirReal) invalid();
  const root = state.stateDirReal;
  const receipts = state.projectOperations;
  const replay = receipts.lookup(claim);
  if (replay) return replay;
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
      if (prior) return prior;
      const resource = await privateDirectory(base, claim.physicalKey);
      // A pending writer owns the whole physical target, including older generations.
      const owner = join(resource, "running");
      await reconcileSetupWriter(state, claim, owner);
      const generation = await privateDirectory(resource, claim.materialKey);
      const cwd = join(generation, "material");
      const marker = await completedFingerprint(generation);
      if (marker && marker !== (await inspectSetupFiles(cwd)).fingerprint)
        invalid();
      const shellBinary = workspaceShellLaunch("./setup.sh").binary;
      const previous = receipts.acceptSetup(claim);
      if (previous) return previous;
      const complete = () =>
        receipts.complete(claim, {
          objectId: claim.operationId,
          byteLength: 0,
          sha256: createHash("sha256").digest("hex"),
        });
      if (marker) return complete();
      const rejectSetup = async (renameDir: boolean) => {
        if (renameDir) {
          await rename(cwd, join(generation, "failed-" + claim.operationId));
        } else {
          await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
        }
        const failure = receipts.reject(claim, {
          code: "PRECONDITION",
          status: 409,
          reason: "host_setup_unverified",
        });
        await unlink(owner).catch(() => undefined);
        return failure;
      };
      // Exclusive creation survives process death. A missing verified receipt
      // never authorizes a second process, even for a changed generation.
      let executed = false;
      try {
        const remaining = Date.parse(claim.deadline) - Date.now();
        if (remaining <= 0) return rejectSetup(false);
        await writeFile(owner, JSON.stringify(claim), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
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
        if (launchRemaining <= 0) return rejectSetup(false);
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
          return rejectSetup(true);
        let fingerprint: string;
        try {
          ({ fingerprint } = await inspectSetupFiles(cwd));
        } catch (error) {
          if (error instanceof SupervisorError && error.code === "PRECONDITION")
            return rejectSetup(true);
          throw error;
        }
        await writeFile(join(generation, "complete"), fingerprint, {
          flag: "wx",
          mode: 0o400,
          flush: true,
        });
        const receipt = complete();
        await unlink(owner);
        return receipt;
      } catch (error) {
        if (!executed && error instanceof SupervisorError)
          return rejectSetup(false);
        if (receipts.lookup(claim)?.phase === "accepted")
          receipts.markIndeterminate(claim);
        throw error;
      }
    },
    Math.max(0, Date.parse(claim.deadline) - Date.now()),
  );
}
