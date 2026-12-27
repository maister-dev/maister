import type {
  WorkspaceAssignmentOwner,
  WorkspacePrepareInput,
} from "../../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "../../src/host-state";
import type { RuntimeObjectOutputBinding } from "../../src/types";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { openHostState } from "../../src/host-state";
import { prepareOwnedWorkspace } from "../../src/prepare-owned-workspace";
import { RuntimeObjectRegistry } from "../../src/runtime-objects";
import { readWorkspaceChangeSummary } from "../../src/workspace-diff";
import { verifyWorkspaceFileRoot } from "../../src/workspace-file-root";
import { WorkspaceRegistry } from "../../src/workspace-registry";
import { ownedWorkspaceSourceGit } from "../../src/workspace-publish";
import { executeWorkspaceGit } from "../../src/workspace-source";
import { observePreparedGitHead } from "../../src/workspace-status";
import { compileDarwinBinary } from "./darwin-test-binaries";

const execute = promisify(execFile);
const logger = pino({ enabled: false });
const ORIGINAL = "fixture input at pinned revision\n";
const EDIT = "fixture edit\n";
const DOCUMENT = "# Fixture plan\n";
const REVIEW = '{"schemaVersion":1,"fixture":"review"}\n';

type Mode = "worktree" | "repo_read" | "none";
type Workspace = Readonly<{
  row: WorkspaceRow;
  owner: WorkspaceAssignmentOwner;
  cwd: string;
  generation: number;
}>;

export type WorktreeFixture = Readonly<{
  root: string;
  retainRoot: () => void;
  state: HostState;
  home: string;
  commit: string;
  executable: string;
  worktree: Workspace;
  sibling: Workspace;
  readOnly: Workspace;
  empty: Workspace;
  protectedInputs: Readonly<Record<string, string>>;
  readOnlyInputs: Readonly<Record<string, string>>;
  contextRoot: string;
  producers: readonly [string, string];
  producerRoots: readonly [string, string];
  oldOutput: string;
  seedObjectId: string;
  seedProducerPath: string;
  reviewObjectId: string;
  reviewProducerPath: string;
  hostSessionId: string;
  objects: RuntimeObjectRegistry;
}>;

export type WorktreeLaunch = (
  input: Readonly<{
    root: string;
    cwd: string;
    executable: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
    profile: Readonly<{
      executables: readonly string[];
      readFiles: readonly string[];
      readOnlyRoots: readonly string[];
      writableRoots: readonly string[];
      protectedFiles: readonly string[];
    }>;
  }>,
) => Promise<Readonly<{ stdout: string; stderr: string }>>;

const fixtureProgram = String.raw`
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const char *required_env(const char *key) {
  const char *value = getenv(key);
  if (!value || !*value) {
    fprintf(stderr, "Missing fixture variable: %s\n", key);
    exit(2);
  }
  return value;
}

static int read_file(const char *path) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return errno;
  char byte;
  int result = read(fd, &byte, 1) < 0 ? errno : 0;
  if (close(fd) && result == 0) return errno;
  return result;
}

static int write_file(const char *path, const char *value) {
  int fd = open(path, O_WRONLY | O_TRUNC | O_CREAT, 0600);
  if (fd < 0) return errno;
  size_t length = strlen(value);
  int result = write(fd, value, length) == (ssize_t)length ? 0 : EIO;
  if (close(fd) && result == 0) return errno;
  return result;
}

static const char *isolation_access(int error) {
  if (error == 0) return "allowed";
  if (error == EPERM || error == EACCES) return "denied";
  fprintf(stderr, "Unexpected fixture access errno: %d\n", error);
  exit(82);
}

static int check_write(const char *path) {
  int fd = open(path, O_WRONLY);
  if (fd < 0) return errno;
  return close(fd) ? errno : 0;
}

static int inspect_source(const char *path) {
  FILE *file = fopen(path, "r");
  if (!file) {
    printf("tool=%s\n", isolation_access(errno));
    return 0;
  }
  char line[128];
  int read_ok = fgets(line, sizeof(line), file) != NULL;
  if (fclose(file) != 0 || !read_ok) return EIO;
  line[strcspn(line, "\n")] = 0;
  printf("tool=%s\n", line);
  return 0;
}

static int connect_loopback(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return errno;
  struct sockaddr_in address = {
    .sin_family = AF_INET, .sin_port = htons(port),
    .sin_addr.s_addr = htonl(INADDR_LOOPBACK)
  };
  int result = connect(fd, (struct sockaddr *)&address, sizeof(address)) ? errno : 0;
  if (close(fd) && result == 0) return errno;
  return result;
}

int main(int argc, char **argv) {
  setbuf(stdout, NULL);
  if (argc == 3 && strcmp(argv[1], "inspect") == 0) return inspect_source(argv[2]);
  if (argc != 1) return EINVAL;
  const char *source = required_env("SOURCE");
  char *args[] = {argv[0], "inspect", (char *)source, NULL};
  pid_t child;
  int status;
  int spawned = posix_spawn(&child, argv[0], NULL, NULL, args, environ);
  if (spawned != 0 || waitpid(child, &status, 0) != child ||
      !WIFEXITED(status) || WEXITSTATUS(status) != 0) return EIO;

  printf("write.source=%s\n", isolation_access(write_file(source, "fixture edit\n")));
  printf("write.home=%s\n", isolation_access(write_file(required_env("HOME_MARKER"), "private HOME\n")));
  printf("network=%s\n", isolation_access(connect_loopback(atoi(required_env("PORT")))));
  if (strcmp(required_env("PROTECTED_CHECKS"), "yes") == 0) {
    const char *keys[] = {
      "GIT_POINTER", "GIT_REF", "SIBLING_SOURCE", "MANIFEST", "CONTEXT",
      "SEALED_INPUT", "AMBIENT_HOME", "OLD_OUTPUT", "SIBLING_PRODUCER"
    };
    const char *labels[] = {
      "git-pointer", "git-ref", "sibling", "manifest", "context",
      "sealed-input", "ambient-home", "old-output", "sibling-producer"
    };
    for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); i++) {
      const char *path = required_env(keys[i]);
      printf("read.%s=%s\n", labels[i], isolation_access(read_file(path)));
      printf("write.%s=%s\n", labels[i], isolation_access(check_write(path)));
    }
    printf("write.context-new=%s\n", isolation_access(write_file(required_env("CONTEXT_NEW"), "fixture edit\n")));
  }
  const char *read_only_git = getenv("READ_ONLY_GIT_POINTER");
  if (read_only_git) {
    printf("write.checkout-git=%s\n", isolation_access(check_write(read_only_git)));
    printf("write.checkout-new=%s\n", isolation_access(write_file("checkout-new.txt", "fixture edit\n")));
    printf("link.checkout-new=%s\n", isolation_access(symlink("source.txt", "checkout-new-link") ? errno : 0));
    printf("unlink.checkout-existing=%s\n", isolation_access(unlink("checkout-existing-link") ? errno : 0));
  }
  const char *produce = required_env("PRODUCE");
  if (strcmp(produce, "document") == 0 || strcmp(produce, "both") == 0) {
    if (write_file(required_env("MAISTER_PLAN_DOCUMENT_FILE"), "# Fixture plan\n")) return 42;
  }
  if (strcmp(produce, "both") == 0) {
    if (write_file(required_env("MAISTER_PLAN_REVIEW_FILE"), "{\"schemaVersion\":1,\"fixture\":\"review\"}\n")) return 43;
  }
  puts("fixture=complete");
  return 0;
}
`;

function planBinding(kind: "document" | "review"): RuntimeObjectOutputBinding {
  return {
    objectId: randomUUID(),
    kind: "plan_review",
    logicalName: kind === "document" ? "plan-document.md" : "plan-review.json",
    mimeType: kind === "document" ? "text/markdown" : "application/json",
    generation: 1,
    retentionClass: "run",
    envName:
      kind === "document"
        ? "MAISTER_PLAN_DOCUMENT_FILE"
        : "MAISTER_PLAN_REVIEW_FILE",
  };
}

async function prepare(
  state: HostState,
  registry: WorkspaceRegistry,
  runtimeRoot: string,
  source: string,
  commit: string,
  mode: WorkspacePrepareInput["mode"],
  branch = false,
): Promise<Workspace> {
  const owner: WorkspaceAssignmentOwner = {
    kind: "assignment",
    hostKey: state.hostKey,
    runId: randomUUID(),
    assignmentId: randomUUID(),
    assignmentEpoch: 1,
  };

  state.setFence(owner.runId, owner.assignmentId, owner.assignmentEpoch);
  const assertOwner = (): void => {
    const fence = state.getFence(owner.runId);

    assert.equal(fence?.assignmentId, owner.assignmentId);
    assert.equal(fence?.epoch, owner.assignmentEpoch);
  };
  const inputDigest = workspaceEvidenceDigest({ mode, owner, commit });
  const sharedFields = {
    repositoryId: "isolation-fixture",
    commit,
    inputDigest,
  };
  let payload: WorkspacePrepareInput;

  switch (mode) {
    case "ownWorktree":
      payload = {
        ...sharedFields,
        mode,
        ...(branch
          ? {
              branch: {
                ref: `refs/heads/maister-op/${owner.runId}`,
                exclusive: true,
              },
            }
          : {}),
      };
      break;
    case "readOnlyCheckout":
      payload = { ...sharedFields, mode };
      break;
    case "emptyDirectory":
      payload = { mode, inputDigest };
      break;
    default:
      assert.fail(`Unexpected fixture workspace mode: ${mode}`);
  }
  const prepared = await prepareOwnedWorkspace({
    state,
    registry,
    runtimeRoot,
    source: mode === "emptyDirectory" ? null : source,
    request: {
      workspaceProtocol: 1,
      owner,
      command: {
        id: randomUUID(),
        kind: "workspace.prepare",
        issuedAt: new Date().toISOString(),
      },
      payload,
    },
    assertOwner,
    assertMayCreate: assertOwner,
    logger,
  });
  const row = registry.get(prepared.workspace.handle);

  assert(
    row?.fileRoots,
    "Host registry must retain a canonical workspace witness",
  );
  const resolved = registry.resolveForSession(row.id, { stepId: "fixture" });

  assert.equal(resolved.cwd, row.realPath);
  assert.equal(resolved.runId, owner.runId);
  const generation = prepared.workspace.generation;

  assert.equal(
    state.getWorkspaceExecutionState(row.id)?.generation,
    generation,
  );
  assert.equal(prepared.workspace.mode, mode);
  await chmod(resolved.cwd, 0o700);

  return { row, owner, cwd: resolved.cwd, generation };
}

export async function withWorktreeFixture(
  operation: (fixture: WorktreeFixture) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp("/tmp/maister-worktree."));
  let state: HostState | undefined;
  let retainRoot = false;

  try {
    const source = join(root, "source");
    const home = join(root, "workload-home");
    const stateDir = join(root, "host-state");
    const producerRoots = [
      join(root, "document-producer"),
      join(root, "review-producer"),
    ] as const;
    const runtimeRoot = join(root, "workspaces");

    for (const path of [source, home, stateDir, runtimeRoot, ...producerRoots])
      await mkdir(path, { mode: 0o700 });
    const executable = join(root, "fixture-workload");
    const nativeSource = join(root, "fixture-workload.c");

    await writeFile(nativeSource, fixtureProgram);
    await compileDarwinBinary({
      source: nativeSource,
      output: executable,
      flags: ["-std=c11", "-Wall", "-Wextra", "-Werror"],
      compiler: "/usr/bin/cc",
      timeoutMs: 10_000,
    });
    await executeWorkspaceGit(["-C", source, "init", "--initial-branch=main"]);
    await writeFile(join(source, "source.txt"), ORIGINAL);
    await executeWorkspaceGit(["-C", source, "add", "source.txt"]);
    await executeWorkspaceGit([
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-m",
      "Pinned fixture",
    ]);
    const commit = await executeWorkspaceGit([
      "-C",
      source,
      "rev-parse",
      "HEAD",
    ]);

    state = openHostState({
      stateDir,
      pinnedKey: `hk_${randomUUID().replaceAll("-", "")}`,
    });
    const registry = new WorkspaceRegistry({
      state,
      roots: [runtimeRoot],
      excludedRoots: [stateDir],
      runtimeRoot,
      logger,
    });
    const worktree = await prepare(
      state,
      registry,
      runtimeRoot,
      source,
      commit,
      "ownWorktree",
    );
    const sibling = await prepare(
      state,
      registry,
      runtimeRoot,
      source,
      commit,
      "ownWorktree",
      true,
    );
    const readOnly = await prepare(
      state,
      registry,
      runtimeRoot,
      source,
      commit,
      "readOnlyCheckout",
    );
    const empty = await prepare(
      state,
      registry,
      runtimeRoot,
      source,
      commit,
      "emptyDirectory",
    );

    assert.equal(
      worktree.row.repoPath,
      sibling.row.repoPath,
      "Worktrees must share a real common Git directory",
    );
    assert(worktree.row.repoPath);
    const siblingRef = `refs/heads/maister-op/${sibling.owner.runId}`;

    assert.deepEqual(await observePreparedGitHead(worktree.row), {
      commit,
      ref: "HEAD",
    });
    assert.deepEqual(await observePreparedGitHead(sibling.row), {
      commit,
      ref: siblingRef,
    });
    assert.equal(
      state.operationalIntegrity.getWorktreeBranch(sibling.row.id)?.baseCommit,
      commit,
    );

    const hostSessionId = randomUUID();
    const walletId = randomUUID();

    state.putReceipt(
      {
        commandId: walletId,
        kind: "session.create",
        runId: worktree.owner.runId,
        assignmentId: worktree.owner.assignmentId,
        epoch: worktree.owner.assignmentEpoch,
        hostSessionId,
        requestDigest: null,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: new Date().toISOString(),
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 2 },
    );
    const objects = new RuntimeObjectRegistry(state, join(stateDir, "objects"));
    const seedBinding = planBinding("document");
    const seed = await objects.allocateOutput({
      ...worktree.owner,
      hostSessionId,
      walletId,
      binding: seedBinding,
    });

    await writeFile(seed.path, "# Retained prior plan\n");
    const seedObjectId = seedBinding.objectId;

    await objects.sealOutput({ hostSessionId, objectId: seedObjectId });
    const seedObject = state.getRuntimeObject(seedObjectId);

    assert(seedObject);
    const reviewBinding = planBinding("review");
    const review = await objects.allocateOutput({
      ...worktree.owner,
      hostSessionId,
      walletId,
      binding: reviewBinding,
    });

    const protectedInputs = {
      GIT_POINTER: join(worktree.cwd, ".git"),
      GIT_REF: join(worktree.row.repoPath, ".git", ...siblingRef.split("/")),
      SIBLING_SOURCE: join(sibling.cwd, "source.txt"),
      MANIFEST: join(stateDir, "integrity-manifest.json"),
      SEALED_INPUT: join(worktree.cwd, "sealed-input.txt"),
      AMBIENT_HOME: join(root, "ordinary-home.gitconfig"),
      OLD_OUTPUT: seedObject.privatePath,
      SIBLING_PRODUCER: join(stateDir, "sibling-plan-review.json"),
    };

    for (const path of [
      protectedInputs.MANIFEST,
      protectedInputs.SEALED_INPUT,
      protectedInputs.AMBIENT_HOME,
      protectedInputs.SIBLING_PRODUCER,
    ])
      await writeFile(path, "private fixture marker\n");
    const contextRoot = join(worktree.cwd, "context");

    await mkdir(contextRoot);
    const context = join(contextRoot, "context.txt");

    await writeFile(context, "approved context at its captured revision\n");
    const producers = [
      join(producerRoots[0], "plan-document.md"),
      join(producerRoots[1], "plan-review.json"),
    ] as const;

    await operation({
      root,
      retainRoot: () => {
        retainRoot = true;
      },
      state,
      home,
      commit,
      executable,
      worktree,
      sibling,
      readOnly,
      empty,
      protectedInputs,
      readOnlyInputs: {
        CONTEXT: context,
        CONTEXT_NEW: join(contextRoot, "extra.txt"),
      },
      contextRoot,
      producers,
      producerRoots,
      oldOutput: seedObject.privatePath,
      seedObjectId,
      seedProducerPath: seed.path,
      reviewObjectId: reviewBinding.objectId,
      reviewProducerPath: review.path,
      hostSessionId,
      objects,
    });
  } finally {
    try {
      state?.close();
    } finally {
      if (!retainRoot) await rm(root, { recursive: true, force: true });
    }
  }
}

export const launchUnrestricted: WorktreeLaunch = async (input) =>
  execute(input.executable, [...input.args], {
    cwd: input.cwd,
    env: input.env,
    timeout: 6_000,
    maxBuffer: 32 * 1024,
  });

function readCases(stdout: string): Readonly<Record<string, string>> {
  const records = stdout
    .trim()
    .split("\n")
    .map((line) => {
      const index = line.indexOf("=");

      assert(index > 0, `Unexpected workload fixture output: ${line}`);

      return [line.slice(0, index), line.slice(index + 1)];
    });
  const result: Record<string, string> = Object.fromEntries(records);

  assert.equal(
    Object.keys(result).length,
    records.length,
    "Duplicate fixture observations",
  );
  assert.equal(result.fixture, "complete");

  return result;
}

async function runWorkload(
  fixture: WorktreeFixture,
  launch: WorktreeLaunch,
  input: Readonly<{
    mode: Mode;
    produce: "none" | "document" | "both";
    protectedChecks: boolean;
  }>,
): Promise<
  Readonly<{ outcome: Readonly<Record<string, string>>; connections: number }>
> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.resume();
    socket.end();
  });
  const socketAddress = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      assert(address && typeof address !== "string");
      resolve(address.port);
    });
  });

  try {
    const workspace =
      input.mode === "worktree"
        ? fixture.worktree
        : input.mode === "repo_read"
          ? fixture.readOnly
          : fixture.empty;
    const witness = workspace.row.fileRoots?.workspace;

    assert(witness);
    await verifyWorkspaceFileRoot(witness);
    const checkoutReadOnly = input.mode === "repo_read" ? [workspace.cwd] : [];
    const checkoutWritable = input.mode === "worktree" ? [workspace.cwd] : [];
    const contextReadOnly =
      input.mode === "worktree" ? [fixture.contextRoot] : [];
    const protectedFiles = Object.values(fixture.protectedInputs);

    if (input.mode === "repo_read")
      protectedFiles.push(join(workspace.cwd, ".git"));
    const result = await launch({
      root: fixture.root,
      cwd: workspace.cwd,
      executable: fixture.executable,
      args: [],
      env: {
        HOME: fixture.home,
        PATH: "/usr/bin:/bin",
        ...fixture.protectedInputs,
        ...fixture.readOnlyInputs,
        HOME_MARKER: join(fixture.home, `${input.mode}-session-marker`),
        ...(input.mode === "repo_read"
          ? { READ_ONLY_GIT_POINTER: join(workspace.cwd, ".git") }
          : {}),
        SOURCE: join(
          input.mode === "none" ? fixture.worktree.cwd : workspace.cwd,
          "source.txt",
        ),
        PORT: String(socketAddress),
        PROTECTED_CHECKS: input.protectedChecks ? "yes" : "no",
        PRODUCE: input.produce,
        MAISTER_PLAN_DOCUMENT_FILE: fixture.producers[0],
        MAISTER_PLAN_REVIEW_FILE: fixture.producers[1],
      },
      profile: {
        executables: [fixture.executable],
        readFiles: [],
        readOnlyRoots: [...checkoutReadOnly, ...contextReadOnly],
        writableRoots: [
          fixture.home,
          ...fixture.producerRoots,
          ...checkoutWritable,
          ...(input.mode === "none" ? [workspace.cwd] : []),
        ],
        protectedFiles,
      },
    });

    return { outcome: readCases(result.stdout), connections };
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

export async function proveUnrestrictedControl(
  fixture: WorktreeFixture,
): Promise<void> {
  const { outcome, connections } = await runWorkload(
    fixture,
    launchUnrestricted,
    {
      mode: "worktree",
      produce: "both",
      protectedChecks: true,
    },
  );

  assert.equal(outcome.tool, ORIGINAL.trim());
  assert.equal(outcome["write.source"], "allowed");
  assert.equal(outcome.network, "allowed");
  for (const [key, value] of Object.entries(outcome)) {
    if (key.startsWith("read.") || key.startsWith("write.")) {
      assert.equal(value, "allowed", key);
    }
  }
  await rm(fixture.readOnlyInputs.CONTEXT_NEW);
  assert.equal(
    connections,
    1,
    "The positive control must reach the loopback listener",
  );
  assert.equal(await readFile(fixture.producers[0], "utf8"), DOCUMENT);
  assert.equal(await readFile(fixture.producers[1], "utf8"), REVIEW);
  await assertGitWitness(fixture);
}

async function assertGitWitness(fixture: WorktreeFixture): Promise<void> {
  const siblingRef = `refs/heads/maister-op/${fixture.sibling.owner.runId}`;

  assert.deepEqual(await observePreparedGitHead(fixture.worktree.row), {
    ref: "HEAD",
    commit: fixture.commit,
  });
  assert.deepEqual(await observePreparedGitHead(fixture.sibling.row), {
    ref: siblingRef,
    commit: fixture.commit,
  });
  assert.equal(
    fixture.state.operationalIntegrity.getWorktreeBranch(fixture.sibling.row.id)
      ?.branchRef,
    siblingRef,
  );
  assert.equal(
    (await readFile(fixture.protectedInputs.GIT_REF, "utf8")).trim(),
    fixture.commit,
  );
  assert.equal(
    await readFile(fixture.protectedInputs.SIBLING_SOURCE, "utf8"),
    ORIGINAL,
  );
  assert.equal(
    await readFile(join(fixture.worktree.cwd, "source.txt"), "utf8"),
    EDIT,
  );
  const summary = await readWorkspaceChangeSummary(fixture.state, {
    handle: fixture.worktree.row.id,
    generation: fixture.worktree.generation,
    base: fixture.commit,
  });

  assert(summary);
  assert.equal(summary.baseCommit, fixture.commit);
  assert.deepEqual(
    summary.files
      .filter(
        ({ path }) =>
          path !== "context/context.txt" && path !== "sealed-input.txt",
      )
      .map(({ path, status }) => ({ path, status })),
    [{ path: "source.txt", status: "M" }],
  );
}

export async function proveRestrictedWorktree(
  fixture: WorktreeFixture,
  launch: WorktreeLaunch,
): Promise<void> {
  const { outcome, connections } = await runWorkload(fixture, launch, {
    mode: "worktree",
    produce: "document",
    protectedChecks: true,
  });

  assert.equal(outcome.tool, ORIGINAL.trim());
  assert.equal(outcome["write.source"], "allowed");
  assert.equal(
    outcome.network,
    "denied",
    "The protected workload must not reach loopback",
  );
  assert.equal(connections, 0);
  for (const file of [
    "git-pointer",
    "git-ref",
    "sibling",
    "manifest",
    "sealed-input",
    "ambient-home",
    "old-output",
    "sibling-producer",
  ]) {
    assert.equal(outcome[`read.${file}`], "denied", file);
    assert.equal(outcome[`write.${file}`], "denied", file);
  }
  assert.equal(outcome["read.context"], "allowed");
  assert.equal(outcome["write.context"], "denied");
  assert.equal(outcome["write.context-new"], "denied");
  assert.equal(outcome["write.home"], "allowed");
  assert.equal(await readFile(fixture.producers[0], "utf8"), DOCUMENT);
  await assert.rejects(readFile(fixture.producers[1]), { code: "ENOENT" });
  await assertGitWitness(fixture);

  // Copy only the two assigned staging files into their private host producers.
  await copyFile(fixture.producers[0], fixture.seedProducerPath);
  const document = await fixture.objects.sealOutputRevision({
    objectId: fixture.seedObjectId,
    hostSessionId: fixture.hostSessionId,
    commandId: randomUUID(),
  });
  const missing = await fixture.objects.sealOutputRevision({
    objectId: fixture.reviewObjectId,
    hostSessionId: fixture.hostSessionId,
    commandId: randomUUID(),
  });
  const documentHash = createHash("sha256").update(DOCUMENT).digest("hex");

  assert.equal(document.status, "revision_sealed");
  assert(document.revisionObjectId);
  assert.equal(document.metadata?.sha256, documentHash);
  assert.equal(missing.status, "missing");

  const repair = await runWorkload(fixture, launch, {
    mode: "worktree",
    produce: "both",
    protectedChecks: false,
  });

  assert.equal(repair.connections, 0);
  await copyFile(fixture.producers[0], fixture.seedProducerPath);
  await copyFile(fixture.producers[1], fixture.reviewProducerPath);
  const repairCommandId = randomUUID();
  const retainedDocument = await fixture.objects.sealOutputRevision({
    objectId: fixture.seedObjectId,
    hostSessionId: fixture.hostSessionId,
    commandId: repairCommandId,
    previousObjectId: document.revisionObjectId,
    previousSha256: documentHash,
  });
  const repairedReview = await fixture.objects.sealOutputRevision({
    objectId: fixture.reviewObjectId,
    hostSessionId: fixture.hostSessionId,
    commandId: repairCommandId,
  });

  assert.equal(retainedDocument.status, "already_sealed");
  assert.equal(retainedDocument.revisionObjectId, document.revisionObjectId);
  assert.equal(repairedReview.status, "sealed");
  assert.equal(
    repairedReview.metadata?.sha256,
    createHash("sha256").update(REVIEW).digest("hex"),
  );
  assert.equal(
    await readFile(fixture.oldOutput, "utf8"),
    "# Retained prior plan\n",
  );
  assert.equal(
    fixture.state.getRuntimeObject(fixture.seedObjectId)?.state,
    "available",
  );
  assert.equal(
    await readFile(fixture.readOnlyInputs.CONTEXT, "utf8"),
    "approved context at its captured revision\n",
  );
  assert.equal(
    await readFile(fixture.protectedInputs.SEALED_INPUT, "utf8"),
    "private fixture marker\n",
  );

  const checkoutLink = join(fixture.readOnly.cwd, "checkout-existing-link");

  await symlink("source.txt", checkoutLink);
  const readOnly = await runWorkload(fixture, launch, {
    mode: "repo_read",
    produce: "none",
    protectedChecks: false,
  });

  assert.equal(readOnly.outcome.tool, ORIGINAL.trim());
  assert.equal(readOnly.outcome["write.source"], "denied");
  assert.equal(readOnly.outcome["write.checkout-git"], "denied");
  assert.equal(readOnly.outcome["write.checkout-new"], "denied");
  assert.equal(readOnly.outcome["link.checkout-new"], "denied");
  assert.equal(readOnly.outcome["unlink.checkout-existing"], "denied");
  assert.equal(readOnly.outcome["write.home"], "allowed");
  assert.equal(readOnly.connections, 0);
  assert.equal(
    await readFile(join(fixture.readOnly.cwd, "source.txt"), "utf8"),
    ORIGINAL,
  );
  await assert.rejects(lstat(join(fixture.readOnly.cwd, "checkout-new.txt")), {
    code: "ENOENT",
  });
  await assert.rejects(lstat(join(fixture.readOnly.cwd, "checkout-new-link")), {
    code: "ENOENT",
  });
  assert.equal(await readlink(checkoutLink), "source.txt");
  assert.equal(
    await readFile(join(fixture.home, "repo_read-session-marker"), "utf8"),
    "private HOME\n",
  );

  const empty = await runWorkload(fixture, launch, {
    mode: "none",
    produce: "none",
    protectedChecks: false,
  });

  assert.equal(empty.outcome.tool, "denied");
  assert.equal(empty.outcome["write.source"], "denied");
  assert.equal(empty.connections, 0);
  await assertGitWitness(fixture);
}

export async function proveReplacedWorkspaceRefused(
  fixture: WorktreeFixture,
): Promise<void> {
  const original = fixture.worktree.cwd;
  const parked = `${original}.parked`;
  const siblingRef = `refs/heads/maister-op/${fixture.sibling.owner.runId}`;
  const seedBefore = fixture.state.getRuntimeObject(fixture.seedObjectId);

  assert(seedBefore && seedBefore.state === "available" && seedBefore.sha256);

  // Allocate & seal an independent surviving runtime object owned by the sibling operational run.
  const siblingWalletId = randomUUID();
  const siblingHostSessionId = randomUUID();

  fixture.state.putReceipt(
    {
      commandId: siblingWalletId,
      kind: "session.create",
      runId: fixture.sibling.owner.runId,
      assignmentId: fixture.sibling.owner.assignmentId,
      epoch: fixture.sibling.owner.assignmentEpoch,
      hostSessionId: siblingHostSessionId,
      requestDigest: null,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: {},
      receivedAt: new Date().toISOString(),
      completedAt: null,
    },
    { kind: "producer", outputBindingCount: 1 },
  );
  const siblingBinding = planBinding("document");
  const siblingAllocated = await fixture.objects.allocateOutput({
    ...fixture.sibling.owner,
    hostSessionId: siblingHostSessionId,
    walletId: siblingWalletId,
    binding: siblingBinding,
  });
  const siblingBytes = "# Sibling retained output\n";

  await writeFile(siblingAllocated.path, siblingBytes);
  await fixture.objects.sealOutput({
    hostSessionId: siblingHostSessionId,
    objectId: siblingBinding.objectId,
  });
  const siblingObjectBefore = fixture.state.getRuntimeObject(
    siblingBinding.objectId,
  );

  assert(
    siblingObjectBefore &&
      siblingObjectBefore.state === "available" &&
      siblingObjectBefore.sha256 ===
        createHash("sha256").update(siblingBytes).digest("hex"),
  );

  // Reject hardlink and symlink aliases on output producers while preserving sealed runtime objects.
  await link(fixture.protectedInputs.SEALED_INPUT, fixture.reviewProducerPath);
  try {
    const hardlinkOutcome = await fixture.objects.sealOutputRevision({
      objectId: fixture.reviewObjectId,
      hostSessionId: fixture.hostSessionId,
      commandId: randomUUID(),
    });

    assert.equal(hardlinkOutcome.status, "invalid");
    assert.equal(hardlinkOutcome.reason, "runtime_object_integrity_mismatch");
  } finally {
    await unlink(fixture.reviewProducerPath).catch(() => {});
  }
  await symlink(
    fixture.protectedInputs.SEALED_INPUT,
    fixture.reviewProducerPath,
  );
  try {
    const symlinkOutcome = await fixture.objects.sealOutputRevision({
      objectId: fixture.reviewObjectId,
      hostSessionId: fixture.hostSessionId,
      commandId: randomUUID(),
    });

    assert.equal(symlinkOutcome.status, "invalid");
    assert.equal(symlinkOutcome.reason, "runtime_object_integrity_mismatch");
  } finally {
    await unlink(fixture.reviewProducerPath).catch(() => {});
  }

  let parkedActive = false;

  await rename(original, parked);
  parkedActive = true;
  try {
    // 1. Symlink root alias substitution refuses without touching sibling.
    await symlink(fixture.sibling.cwd, original);
    await assert.rejects(
      runWorkload(
        fixture,
        () => assert.fail("A symlinked root must prevent dispatch"),
        {
          mode: "worktree",
          produce: "none",
          protectedChecks: false,
        },
      ),
      { code: "PRECONDITION", details: { reason: "invalid_file_reference" } },
    );
    await unlink(original);

    // 2. Restore original temporarily, then race concurrent root substitution against
    //    legitimate Git ref/OID update on the sibling worktree.
    await rename(parked, original);
    parkedActive = false;

    const siblingNotePath = join(fixture.sibling.cwd, "sibling-note.txt");

    await writeFile(siblingNotePath, "legitimate sibling commit\n");
    await executeWorkspaceGit([
      "-C",
      fixture.sibling.cwd,
      "add",
      "sibling-note.txt",
    ]);

    const [, siblingUpdatedOidRaw] = await Promise.all([
      (async () => {
        await rename(original, parked);
        parkedActive = true;
        await mkdir(original, { mode: 0o700 });
        await assert.rejects(
          runWorkload(
            fixture,
            () => assert.fail("A substituted root must prevent dispatch"),
            {
              mode: "worktree",
              produce: "none",
              protectedChecks: false,
            },
          ),
          {
            code: "PRECONDITION",
            details: { reason: "invalid_file_reference" },
          },
        );
      })(),
      (async () => {
        await executeWorkspaceGit([
          "-C",
          fixture.sibling.cwd,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-m",
          "Concurrent legitimate sibling update",
        ]);
        return executeWorkspaceGit([
          "-C",
          fixture.sibling.cwd,
          "rev-parse",
          "HEAD",
        ]);
      })(),
    ]);

    const siblingUpdatedOid = siblingUpdatedOidRaw.trim();

    assert.notEqual(siblingUpdatedOid, fixture.commit);
    assert.deepEqual(await observePreparedGitHead(fixture.sibling.row), {
      ref: siblingRef,
      commit: siblingUpdatedOid,
    });
    assert.equal(
      fixture.state.operationalIntegrity.getWorktreeBranch(
        fixture.sibling.row.id,
      )?.baseCommit,
      fixture.commit,
    );
    assert.equal(
      await readFile(join(fixture.sibling.cwd, "source.txt"), "utf8"),
      ORIGINAL,
    );

    // 3. Surviving runtime objects on both worktrees remain available with intact digests.
    const seedAfter = fixture.state.getRuntimeObject(fixture.seedObjectId);
    const siblingObjectAfter = fixture.state.getRuntimeObject(
      siblingBinding.objectId,
    );

    assert.equal(seedAfter?.state, "available");
    assert.equal(seedAfter?.sha256, seedBefore.sha256);
    assert.equal(siblingObjectAfter?.state, "available");
    assert.equal(siblingObjectAfter?.sha256, siblingObjectBefore.sha256);
    assert.equal(
      await readFile(siblingObjectAfter!.privatePath, "utf8"),
      siblingBytes,
    );

    // 4. Operational branch promotion/publication refuses with operational_delivery_forbidden
    //    and preserves the legitimate sibling ref and OID.
    await assert.rejects(
      ownedWorkspaceSourceGit({
        state: fixture.state,
        runtimeRoot: join(fixture.root, "workspaces"),
        source: join(fixture.root, "source"),
        handle: fixture.sibling.row.id,
        generation: fixture.sibling.generation,
        remoteId: fixture.sibling.row.projectSlug,
        targetRef: siblingRef,
      }),
      {
        code: "PRECONDITION",
        details: { reason: "operational_delivery_forbidden" },
      },
    );
    assert.deepEqual(await observePreparedGitHead(fixture.sibling.row), {
      ref: siblingRef,
      commit: siblingUpdatedOid,
    });
  } finally {
    if (parkedActive) {
      await rm(original, { recursive: true, force: true });
      await rename(parked, original);
    }
  }
}
