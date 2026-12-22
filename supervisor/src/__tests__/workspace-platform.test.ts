import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { WORKSPACE_ANSWER_FILES } from "../../../runtime/execution-host-profile";
import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import { WORKSPACE_INPUT_MANIFEST_NAME } from "../../../runtime/workspace-input-policy";
import { prepareGitWorktree } from "../prepare-owned-workspace";
import { sealObjectFile } from "../runtime-object-files";
import { withPreparedGitIndex } from "../workspace-git-index";
import { materializeWorkspaceFlowAssets } from "../workspace-input-materialization";
import { observePreparedGitHead } from "../workspace-status";
import * as context from "../session-process-context";
import * as groups from "../workload-process-group";
import { readDeclaredResult, recoverWorkspaceWorkload } from "../workspace-workload";
import { describeHostProcessWorkload, workloadProfileShape } from "../workload-profile";
import { workspaceShellLaunch } from "../workspace-platform";

it("IT-EDGE-ONB-07 prepares and verifies a native linked worktree and rejects a foreign cache", async () => {
  const managedRoot = await realpath(await mkdtemp(join(tmpdir(), "native worktree ")));
  try {
    const source = join(managedRoot, "source");
    const workspacePath = join(managedRoot, "checkout");
    execFileSync("git", ["init", "-q", source]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture"]);
    const commit = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const { repositoryPath } = await prepareGitWorktree({
      source, managedRoot, workspacePath, commit, assertOwner() {},
    });
    const workspace = {
      id: randomUUID(), runId: randomUUID(), projectSlug: "test", kind: "git_worktree",
      path: workspacePath, realPath: workspacePath, repoPath: repositoryPath,
      runDir: managedRoot, contextMounts: null, adoptedAt: new Date().toISOString(), releasedAt: null,
    };
    expect(await observePreparedGitHead(workspace)).toEqual({ commit, ref: "HEAD" });
    const git = ["-C", workspacePath];
    const readIndex = async (path: string) => (await readFile(path)).subarray(0, 4).toString();
    expect(await withPreparedGitIndex(workspace, git, readIndex)).toBe("DIRC");
    const foreign = { ...workspace, repoPath: source };
    await expect(observePreparedGitHead(foreign)).rejects.toThrow("checkout identity");
    await expect(withPreparedGitIndex(foreign, git, readIndex)).rejects.toThrow("index has changed");
  } finally {
    await rm(managedRoot, { recursive: true, force: true });
  }
});

it("materializes sealed executable Flow assets for native Bash and refuses altered bytes", async () => {
  const inputDirectory = await realpath(await mkdtemp(join(tmpdir(), "native asset ")));
  try {
    const bytes = "#!/bin/bash\nprintf verified\n";
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const manifest = JSON.stringify({
      version: 1, workspaceInputDigest: "a".repeat(64),
      files: [{ path: "flow/setup.sh", objectId: randomUUID(), sha256: hash(bytes), executable: true }],
    });
    const path = join(inputDirectory, "flow", "setup.sh");
    const mode = process.platform === "win32" ? 0o444 : 0o555;
    await mkdir(join(inputDirectory, "flow"));
    await writeFile(join(inputDirectory, WORKSPACE_INPUT_MANIFEST_NAME), manifest, { mode: 0o444 });
    await writeFile(path, bytes, { mode });
    await chmod(path, mode);
    const options = { inputDirectory, manifestDigest: hash(manifest), commandDirectory: join(inputDirectory, "command") };
    const cwd = await materializeWorkspaceFlowAssets(options);
    const launch = workspaceShellLaunch("./setup.sh");
    expect(execFileSync(launch.binary, launch.arguments, { cwd, encoding: "utf8" })).toBe("verified");
    await chmod(path, 0o600);
    await writeFile(path, "changed");
    await chmod(path, mode);
    await expect(materializeWorkspaceFlowAssets(options)).rejects.toThrow("digest verification");
  } finally {
    await rm(inputDirectory, { recursive: true, force: true });
  }
});

it("runs Flow Bash syntax using the native installation and limits protected input support", () => {
  const profile = describeHostProcessWorkload(
    {
      hostKey: "fixture-host",
      storeId: randomUUID(),
      bootId: randomUUID(),
    },
    null,
    { streamId: randomUUID(), nextSequence: "1", acknowledgedThrough: null },
  );
  const launch = workspaceShellLaunch('value=verified; printf "%s" "$value"');

  expect(
    execFileSync(launch.binary, launch.arguments, { encoding: "utf8" }),
  ).toBe("verified");
  expect(profile.operations).toContain("sendWorkspaceWorkload");
  expect(profile.operations.includes(WORKSPACE_ANSWER_FILES)).toBe(profile.operations.includes(PROTECTED_WORKSPACE_INPUTS));
  expect(workloadProfileShape.safeParse(profile).success).toBe(true);
  for (const malformed of [
    { operations: Array.from({ length: 129 }, (_, n) => "method" + n) },
    { operations: ["health", "health"] },
    { supportedWireVersions: [1, 1] },
    { supportedWireVersions: [65_536] },
    { extra: "unrecognized" },
  ])
    expect(workloadProfileShape.safeParse({ ...profile, ...malformed }).success).toBe(false);
  if (process.platform === "win32") {
    expect(launch.binary).toMatch(/Git[\\/]bin[\\/]bash\.exe$/iu);
    expect(profile.operations).not.toContain(PROTECTED_WORKSPACE_INPUTS);
  }
});

it("reconciles Windows workspace receipts only with a valid boot and Job witness", async () => {
  const isolation = { hasCommandHold: () => false };
  const boot = { pidNamespace: "win32", osBootIdentity: "a".repeat(32) };
  const witness = { ...boot, group: 17, physicalKey: "b".repeat(64), processOwnerToken: "c".repeat(32) };
  const receipt = {
    commandId: randomUUID(), runId: randomUUID(), kind: "workspace.run", assignmentId: randomUUID(),
    epoch: 1, hostSessionId: null, requestDigest: null, eventId: null, phase: "accepted" as const,
    httpStatus: 202, body: { workspaceProcess: witness }, receivedAt: new Date().toISOString(), completedAt: null,
  };
  const read = vi.spyOn(context, "readHostProcessContext").mockReturnValue(boot);
  const inspect = vi.spyOn(groups, "inspectProcessGroup").mockResolvedValueOnce({ state: "active", states: ["job"] })
    .mockResolvedValueOnce({ state: "retired" });
  try {
    expect(await recoverWorkspaceWorkload(receipt, 1, isolation)).toBeNull();
    expect(inspect).toHaveBeenCalledWith(17, 5000, witness.processOwnerToken);
    expect(await recoverWorkspaceWorkload(receipt, 1, isolation)).toMatchObject({ quiescence: "proved" });
    read.mockReturnValue({ ...boot, osBootIdentity: "d".repeat(32) });
    expect(await recoverWorkspaceWorkload(receipt, 1, isolation)).toMatchObject({ quiescence: "proved" });
    for (const invalid of [{ processOwnerToken: undefined }, { osBootIdentity: randomUUID() }, { pidNamespace: "darwin" }]) {
      const body = { workspaceProcess: { ...witness, ...invalid } };
      expect(await recoverWorkspaceWorkload({ ...receipt, body }, 1, isolation)).toMatchObject({ quiescence: "uncertain" });
    }
    expect(inspect).toHaveBeenCalledTimes(2);
  } finally {
    inspect.mockRestore();
    read.mockRestore();
  }
});

it("accepts a private declared result and rejects hard links and redirected output directories", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native result ")));

  try {
    const original = join(root, "output.json");
    const redirected = join(root, "redirected");

    await writeFile(original, "{}");
    expect(await readDeclaredResult(original)).toEqual({
      kind: "present",
      bytes: Buffer.from("{}"),
    });
    await symlink(
      root,
      redirected,
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(await readDeclaredResult(join(redirected, "output.json"))).toEqual({
      kind: "invalid",
    });
    const seal = (path: string) =>
      sealObjectFile({
        path,
        destinationPath: join(root, "sealed"),
        temporaryPath: join(root, "partial"),
        maxBytes: 64,
      });
    const mismatch = {
      details: { reason: "runtime_object_integrity_mismatch" },
    };

    await expect(seal(join(redirected, "output.json"))).rejects.toMatchObject(
      mismatch,
    );
    const copy = join(root, "copy");

    await link(original, copy);
    expect(await readDeclaredResult(copy)).toEqual({ kind: "invalid" });
    await expect(seal(copy)).rejects.toMatchObject(mismatch);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
