import type { HostState } from "./host-state";
import type { Discovery } from "../../runtime/execution-host-registration";
import type {
  ProjectFailure,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";

import {
  buildDiscoveryPreview,
  discoveryReceipt,
} from "../../runtime/execution-host-registration";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import { isWorkspaceSourceRef } from "../../runtime/workspace-prepare";
import {
  cleanupStagedProjectResult,
  gitPolicy,
  stageProjectResult,
  verifyEffectiveSource,
} from "./managed-project-checkout";
import { privateDirectory } from "./prepare-owned-workspace";
import { executeWorkspaceGitBytes } from "./workspace-source";

const log = pino({ name: "registration-inspection" });
const unavailable = {
  status: 503,
  code: "EXECUTOR_UNAVAILABLE",
  reason: "source_unavailable",
} as const;
const invalid = {
  status: 422,
  code: "CONFIG",
  reason: "source_manifest_invalid",
} as const;
const limit = 1_048_576;

async function inspect(
  state: HostState,
  claim: Discovery,
  path: string,
): Promise<ProjectReceipt> {
  const { locator, intentId, previewRevision } = claim;
  const refuse = (failure: ProjectFailure) =>
    state.projectOperations.reject(claim, failure);
  const git = async (args: string[], maxBuffer = 8192): Promise<Buffer> => {
    const timeout = Math.min(15_000, Date.parse(claim.deadline) - Date.now());
    if (timeout <= 0) throw new Error("Registration deadline reached");
    return executeWorkspaceGitBytes([...gitPolicy, "-C", path, ...args], {
      timeout,
      maxBuffer,
    });
  };
  await git(["init", "--bare", "--template=", "-q"]);
  if (!(await verifyEffectiveSource(path, locator)))
    return refuse({
      status: 422,
      code: "CONFIG",
      reason: "source_locator_unapproved",
    });
  const lines = (await git(["ls-remote", "--symref", "--", locator, "HEAD"]))
    .toString()
    .trimEnd()
    .split("\n")
    .filter(Boolean);
  const symrefs = lines
    .map((line) => line.match(/^ref: (refs\/heads\/[^\t]+)\tHEAD$/u)?.[1])
    .filter((value): value is string => value !== undefined);
  const headCommits = lines
    .map(
      (line) =>
        line.match(/^([a-f0-9]{40}(?:[a-f0-9]{24})?)\tHEAD$/u)?.[1],
    )
    .filter((value): value is string => value !== undefined);
  const ref = symrefs.length === 1 ? symrefs[0] : undefined;
  const commit = headCommits.length === 1 ? headCommits[0] : undefined;
  if (
    !ref ||
    ref.length > 512 ||
    !isWorkspaceSourceRef(ref) ||
    !commit ||
    !GIT_OBJECT_ID.test(commit)
  )
    return refuse(unavailable);
  if (!(await verifyEffectiveSource(path, locator)))
    return refuse({
      status: 422,
      code: "CONFIG",
      reason: "source_locator_unapproved",
    });
  await git([
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--depth=1",
    "--",
    locator,
    ref,
  ]);
  const actual = (await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]))
    .toString()
    .trim();
  if (actual !== commit) return refuse(unavailable);
  const entry = (
    await git(["ls-tree", "-z", commit, "--", "maister.yaml"])
  ).toString();
  const record = entry.match(
    /^100(?:644|755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\tmaister\.yaml\0$/u,
  );
  if (entry && !record) return refuse(invalid);
  let manifest;
  if (record) {
    const size = Number(
      (await git(["cat-file", "-s", record[1]])).toString().trim(),
    );
    if (!Number.isSafeInteger(size) || size <= 0) return refuse(invalid);
    if (size > limit)
      return refuse({
        status: 413,
        code: "PRECONDITION",
        reason: "source_limit_exceeded",
      });
    const bytes = await git(["cat-file", "blob", record[1]], limit);
    if (bytes.length !== size) return refuse(invalid);
    manifest = await stageProjectResult(state, bytes);
  }
  try {
    const preview = buildDiscoveryPreview(
      intentId,
      previewRevision,
      ref,
      commit,
      manifest,
    );
    return state.projectOperations.completeInspection(
      discoveryReceipt(claim, preview),
    );
  } catch (error) {
    if (manifest) await cleanupStagedProjectResult(state, manifest.objectId);
    throw error;
  }
}

export async function recoverRegistrationInspections(
  state: HostState,
): Promise<void> {
  if (!state.stateDirReal) return;
  const interrupted = state.projectOperations.rejectInterruptedInspections();
  if (!interrupted.length) return;
  const inspections = await privateDirectory(
    state.stateDirReal,
    "registration-inspections",
  );
  for (const operationId of interrupted) {
    if (!/^[a-f0-9]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(operationId))
      throw new Error("Invalid stored inspection identity");
    await rm(join(inspections, operationId), { recursive: true, force: true });
    log.warn(
      { operationId, reason: "source_unavailable" },
      "interrupted registration requires a fresh inspection",
    );
  }
}

export async function inspectRegistration(
  state: HostState,
  claim: Discovery,
): Promise<ProjectReceipt> {
  const prior = state.projectOperations.acceptInspection(claim);
  if (prior) return prior;
  const fields = {
    intentId: claim.intentId,
    revision: claim.previewRevision,
    operationId: claim.operationId,
  };
  log.info(fields, "registration inspection accepted");
  if (!state.stateDirReal)
    return state.projectOperations.reject(claim, unavailable);
  let dir: string | undefined;
  try {
    const path = join(
      await privateDirectory(state.stateDirReal, "registration-inspections"),
      claim.operationId,
    );
    await mkdir(path, { mode: 0o700 });
    dir = path;
    const outcome = await inspect(state, claim, dir);
    log.info(
      {
        ...fields,
        phase: outcome.phase,
        category:
          outcome.phase === "completed"
            ? outcome.preview?.manifestState
            : undefined,
      },
      "registration inspection settled",
    );
    return outcome;
  } catch (error) {
    log.warn(
      { ...fields, errorType: error instanceof Error ? error.name : "unknown" },
      "registration source unavailable",
    );
    return state.projectOperations.reject(claim, unavailable);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
