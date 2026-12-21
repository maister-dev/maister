import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { MaisterError } from "../maister-error.ts";
import {
  computeIntegrityReceiptDigest,
  WorkspaceIntegrityResultSchema,
} from "../operational-workspace.ts";
import {
  captureOperationalBaselineCore,
  captureOperationalGenerationCore,
  createNodeOperationalIntegrityFs,
  createNodeOperationalIntegrityGit,
  parseWorkspaceIntegrityLimit,
  scopedOperationalConfig,
  verifyOperationalIntegrityCore,
  workspaceIntegrityLimitSchema,
  type OperationalIntegrityFsAdapter,
  type OperationalIntegrityLimits,
  type OperationalIntegrityLogger,
} from "../operational-integrity.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_LIMITS: OperationalIntegrityLimits = {
  maxEntries: 10_000,
  maxSizeBytes: 32 * 1024 * 1024,
  maxDurationMs: 30_000,
};

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", cwd, ...args], {
    env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
  });

  return result.stdout;
}

async function initTempRepo(root: string, name = "repo"): Promise<string> {
  const cwd = join(root, name);

  await mkdir(cwd, { recursive: true });
  await runGit(cwd, "init", "-q", "-b", "main");
  await runGit(cwd, "config", "user.email", "integrity@example.test");
  await runGit(cwd, "config", "user.name", "Integrity Core Test");
  await writeFile(join(cwd, "source.ts"), "export const value = 1;\n");
  await writeFile(join(cwd, ".gitignore"), "ignored.bin\n");
  await runGit(cwd, "add", ".");
  await runGit(cwd, "commit", "-qm", "initial");

  return cwd;
}

function createRecordingLogger(): {
  logger: OperationalIntegrityLogger;
  entries: Array<{ level: string; payload: Record<string, unknown>; msg: string }>;
} {
  const entries: Array<{
    level: string;
    payload: Record<string, unknown>;
    msg: string;
  }> = [];

  return {
    entries,
    logger: {
      debug(payload, msg) {
        entries.push({ level: "debug", payload, msg });
      },
      warn(payload, msg) {
        entries.push({ level: "warn", payload, msg });
      },
      error(payload, msg) {
        entries.push({ level: "error", payload, msg });
      },
    },
  };
}

test("UT-ROI-01 captures and verifies V1/V2/V3 baselines, drift, races, nested .git, plain directories, and scan-order limits without web/DB imports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ut-roi-01-"));
  const fs = createNodeOperationalIntegrityFs();
  const git = createNodeOperationalIntegrityGit();

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  await t.test("scopedOperationalConfig keeps operational sections and include paths while excluding branch/user metadata", () => {
    const raw = [
      "core.filemode\ntrue",
      "diff.fixture.wordregex\none",
      "include.path\n/tmp/extra.cfg",
      "includeif.gitdir:/tmp/.path\n/tmp/cond.cfg",
      "url.https://evil.example/.insteadof\nhttps://good.example/",
      "hooks.custom\n/bin/true",
      "branch.maister/sibling.remote\norigin",
      "user.email\nops@example.test",
      "remote.origin.url\nhttps://example.test/repo.git",
    ].join("\0");

    assert.deepEqual(scopedOperationalConfig(raw), [
      "core.filemode\ntrue",
      "diff.fixture.wordregex\none",
      "include.path\n/tmp/extra.cfg",
      "includeif.gitdir:/tmp/.path\n/tmp/cond.cfg",
      "url.https://evil.example/.insteadof\nhttps://good.example/",
      "hooks.custom\n/bin/true",
    ]);
  });

  await t.test("V1 worktree detects tracked, staged index-content, untracked, ignored, commit-and-revert, and nested .git drift", async () => {
    const cwd = await initTempRepo(root, "v1-repo");
    const recorder = createRecordingLogger();

    const gen0 = await captureOperationalBaselineCore({
      cwd,
      resourceKind: "worktree",
      limits: DEFAULT_LIMITS,
      fs,
      git,
      logger: recorder.logger,
    });

    assert.equal(gen0.version, 1);
    assert.equal(gen0.generation, 0);
    assert.ok(gen0.head && gen0.head.length === 40);

    // Authorized materialization advances generation 0 -> 1
    await mkdir(join(cwd, ".claude", "skills", "scan"), { recursive: true });
    await writeFile(
      join(cwd, ".claude", "skills", "scan", "SKILL.md"),
      "Trusted skill bytes.\n",
    );
    const gen1 = await captureOperationalGenerationCore({
      cwd,
      baseline: gen0,
      ownedPaths: [".claude/skills/scan"],
      limits: DEFAULT_LIMITS,
      fs,
      git,
      logger: recorder.logger,
    });

    assert.equal(gen1.generation, 1);
    assert.equal(
      (
        await verifyOperationalIntegrityCore({
          cwd,
          baseline: gen1,
          limits: DEFAULT_LIMITS,
          fs,
          git,
          logger: recorder.logger,
        })
      ).verdict,
      "clean",
    );

    // Reject .git or nested .git in ownedPaths
    await assert.rejects(
      captureOperationalGenerationCore({
        cwd,
        baseline: gen0,
        ownedPaths: ["sub/.git"],
        limits: DEFAULT_LIMITS,
        fs,
        git,
      }),
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "operational_materialization_conflict",
    );

    // Index-content drift: stage edited file then restore working-tree bytes
    await writeFile(join(cwd, "source.ts"), "export const value = 2;\n");
    await runGit(cwd, "add", "source.ts");
    await writeFile(join(cwd, "source.ts"), "export const value = 1;\n");
    const indexDrift = await verifyOperationalIntegrityCore({
      cwd,
      baseline: gen1,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    assert.equal(indexDrift.verdict, "changed");
    assert.deepEqual(indexDrift.changedPaths, []);
    assert.ok(indexDrift.reasonCodes.includes("operational_index_changed"));

    // Restore index cleanly
    await runGit(cwd, "reset", "-q", "HEAD", "--", "source.ts");
    assert.equal(
      (
        await verifyOperationalIntegrityCore({
          cwd,
          baseline: gen1,
          limits: DEFAULT_LIMITS,
          fs,
          git,
        })
      ).verdict,
      "clean",
    );

    // Unexpected ignored binary file
    const ignoredBytes = Buffer.from([0, 255, 1, 2]);
    await writeFile(join(cwd, "ignored.bin"), ignoredBytes);
    const ignoredVerdict = await verifyOperationalIntegrityCore({
      cwd,
      baseline: gen1,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    assert.equal(ignoredVerdict.verdict, "changed");
    assert.deepEqual(ignoredVerdict.changedPaths, ["ignored.bin"]);
    assert.ok(ignoredVerdict.reasonCodes.includes("operational_source_changed"));
    await rm(join(cwd, "ignored.bin"));

    // Unexpected nested .git repository
    await mkdir(join(cwd, "sub"), { recursive: true });
    await runGit(join(cwd, "sub"), "init", "-q", "-b", "nested");
    const nestedGitVerdict = await verifyOperationalIntegrityCore({
      cwd,
      baseline: gen1,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    assert.equal(nestedGitVerdict.verdict, "changed");
    assert.ok(
      nestedGitVerdict.changedPaths.some((entry) => entry === "sub/.git"),
    );
    assert.ok(
      nestedGitVerdict.reasonCodes.includes("operational_source_changed"),
    );
    await rm(join(cwd, "sub"), { recursive: true, force: true });

    // Commit-then-revert reflog drift (working tree identical, reflog changed)
    await writeFile(join(cwd, "source.ts"), "export const value = 9;\n");
    await runGit(cwd, "add", "source.ts");
    await runGit(cwd, "commit", "-qm", "sneaky");
    await runGit(cwd, "reset", "--hard", "HEAD~1");
    const reflogDrift = await verifyOperationalIntegrityCore({
      cwd,
      baseline: gen1,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    assert.equal(reflogDrift.verdict, "changed");
    assert.ok(reflogDrift.reasonCodes.includes("operational_history_changed"));

    // Redaction check: logs must not leak paths, file contents, or SHA-256 digests
    const serialized = JSON.stringify(recorder.entries);
    assert.ok(!serialized.includes(root));
    assert.ok(!serialized.includes("Trusted skill bytes."));
    assert.ok(!serialized.includes(gen0.head));
  });

  await t.test("V2 detached ephemeral_checkout and V3 owned-branch worktree isolate sibling refs while detecting owned ref & config drift", async () => {
    const repo = await initTempRepo(root, "v2v3-repo");
    const detached = join(root, "v2-detached");
    await runGit(repo, "worktree", "add", "--detach", detached, "HEAD");

    const v2Gen0 = await captureOperationalBaselineCore({
      cwd: detached,
      resourceKind: "ephemeral_checkout",
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(v2Gen0.version, 2);
    const v2Gen1 = await captureOperationalGenerationCore({
      cwd: detached,
      baseline: v2Gen0,
      ownedPaths: [],
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    // Sibling branch creation in shared repo does not taint detached V2 checkout
    await runGit(repo, "branch", "maister/flow-sibling");
    assert.equal(
      (
        await verifyOperationalIntegrityCore({
          cwd: detached,
          baseline: v2Gen1,
          limits: DEFAULT_LIMITS,
          fs,
          git,
        })
      ).verdict,
      "clean",
    );

    // V3 operational worktree with exclusive owned branch ref
    const ownedWorktree = join(root, "v3-worktree");
    const ownedRef = "refs/heads/maister-op/run-v3-1";
    await runGit(
      repo,
      "worktree",
      "add",
      "-b",
      "maister-op/run-v3-1",
      ownedWorktree,
      "HEAD",
    );

    const v3Gen0 = await captureOperationalBaselineCore({
      cwd: ownedWorktree,
      resourceKind: "worktree",
      version: 3,
      ownedRefs: [ownedRef],
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(v3Gen0.version, 3);
    assert.deepEqual(v3Gen0.refs, [{ ref: ownedRef, sha: v3Gen0.head! }]);

    const v3Gen1 = await captureOperationalGenerationCore({
      cwd: ownedWorktree,
      baseline: v3Gen0,
      ownedPaths: [],
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    // Concurrent Flow creates another branch + config in shared repo -> still clean!
    await runGit(repo, "branch", "maister/concurrent-flow-2");
    await runGit(repo, "config", "branch.maister/concurrent-flow-2.remote", "origin");
    assert.equal(
      (
        await verifyOperationalIntegrityCore({
          cwd: ownedWorktree,
          baseline: v3Gen1,
          limits: DEFAULT_LIMITS,
          fs,
          git,
        })
      ).verdict,
      "clean",
    );

    // Mutating the owned operational branch triggers operational_owned_refs_changed
    const nextCommit = (
      await runGit(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "tamper")
    ).trim();
    await runGit(repo, "update-ref", ownedRef, nextCommit);
    const ownedDrift = await verifyOperationalIntegrityCore({
      cwd: ownedWorktree,
      baseline: v3Gen1,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(ownedDrift.verdict, "changed");
    assert.ok(ownedDrift.reasonCodes.includes("operational_owned_refs_changed"));
  });

  await t.test("plain_directory detects unexpected .git and handles symlinks safely without following external targets", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    const gen0 = await captureOperationalBaselineCore({
      cwd: plain,
      resourceKind: "plain_directory",
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    const gen1 = await captureOperationalGenerationCore({
      cwd: plain,
      baseline: gen0,
      ownedPaths: [],
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    assert.equal(
      (
        await verifyOperationalIntegrityCore({
          cwd: plain,
          baseline: gen1,
          limits: DEFAULT_LIMITS,
          fs,
          git,
        })
      ).verdict,
      "clean",
    );

    // Symlink recorded as symlink entry without descending into target
    await symlink(root, join(plain, "escape"));
    const withSymlink = await captureOperationalBaselineCore({
      cwd: plain,
      resourceKind: "plain_directory",
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(
      withSymlink.source.find((entry) => entry.path === "escape")?.type,
      "symlink",
    );
    assert.equal(
      withSymlink.source.some((entry) => entry.path.startsWith("escape/")),
      false,
    );
    await rm(join(plain, "escape"));

    // Unexpected .git inside plain_directory
    await mkdir(join(plain, ".git"));
    await writeFile(join(plain, ".git", "config"), "tampered\n");
    const dirtyPlain = await verifyOperationalIntegrityCore({
      cwd: plain,
      baseline: gen1,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(dirtyPlain.verdict, "changed");
    assert.ok(dirtyPlain.changedPaths.includes(".git/config"));
  });

  await t.test("detects root replacement, directory symlink race, and file modification race as indeterminate", async () => {
    const raceDir = join(root, "race");
    await mkdir(join(raceDir, "nested"), { recursive: true });
    await writeFile(join(raceDir, "nested", "data.txt"), "hello world");

    const base = await captureOperationalGenerationCore({
      cwd: raceDir,
      baseline: await captureOperationalBaselineCore({
        cwd: raceDir,
        resourceKind: "plain_directory",
        limits: DEFAULT_LIMITS,
        fs,
        git,
      }),
      ownedPaths: [],
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });

    // Injected directory symlink race (realpath differs from absolute)
    const symlinkRaceFs: OperationalIntegrityFsAdapter = {
      ...fs,
      async realpath(absolutePath) {
        const real = await fs.realpath(absolutePath);
        if (real.endsWith(`${join("race", "nested")}`)) {
          return join(root, "swapped-elsewhere");
        }
        return real;
      },
    };
    const symlinkRaceResult = await verifyOperationalIntegrityCore({
      cwd: raceDir,
      baseline: base,
      limits: DEFAULT_LIMITS,
      fs: symlinkRaceFs,
      git,
    });
    assert.equal(symlinkRaceResult.verdict, "indeterminate");
    assert.deepEqual(symlinkRaceResult.reasonCodes, [
      "operational_integrity_symlink_race",
    ]);

    // Injected file race (inode changes between lstat and open.stat)
    const fileRaceFs: OperationalIntegrityFsAdapter = {
      ...fs,
      async openReadOnlyNoFollow(absolutePath) {
        const handle = await fs.openReadOnlyNoFollow(absolutePath);
        return {
          ...handle,
          async stat() {
            const st = await handle.stat();
            return { ...st, ino: st.ino + 9999 };
          },
        };
      },
    };
    const fileRaceResult = await verifyOperationalIntegrityCore({
      cwd: raceDir,
      baseline: base,
      limits: DEFAULT_LIMITS,
      fs: fileRaceFs,
      git,
    });
    assert.equal(fileRaceResult.verdict, "indeterminate");
    assert.deepEqual(fileRaceResult.reasonCodes, [
      "operational_integrity_file_race",
    ]);

    // Root replaced by symlink
    const moved = join(root, "race-moved");
    await rename(raceDir, moved);
    await symlink(moved, raceDir, "dir");
    const rootReplaced = await verifyOperationalIntegrityCore({
      cwd: raceDir,
      baseline: base,
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(rootReplaced.verdict, "indeterminate");
    assert.deepEqual(rootReplaced.reasonCodes, [
      "operational_integrity_root_replaced",
    ]);
  });

  await t.test("enforces bytes, entries, time, and worktree_config_bytes limits in scan order with schema validation", async () => {
    const limDir = join(root, "limits");
    await mkdir(limDir);
    await writeFile(join(limDir, "a-big.bin"), Buffer.alloc(2048));
    await writeFile(join(limDir, "b-second.bin"), Buffer.alloc(16));

    // Bytes limit hit on first file before second entry is scanned
    let bytesError: unknown;
    try {
      await captureOperationalBaselineCore({
        cwd: limDir,
        resourceKind: "plain_directory",
        limits: { maxEntries: 1, maxSizeBytes: 1024, maxDurationMs: 10_000 },
        stage: "baseline",
        resource: "primary",
        fs,
        git,
      });
    } catch (error) {
      bytesError = error;
    }
    assert.ok(bytesError instanceof MaisterError);
    assert.equal(bytesError.details?.reason, "operational_integrity_limit");
    const parsedBytes = parseWorkspaceIntegrityLimit(
      bytesError.details?.integrityLimit,
    );
    assert.ok(parsedBytes);
    assert.equal(parsedBytes.limitAxis, "bytes");
    assert.equal(parsedBytes.unit, "B");
    assert.equal(parsedBytes.observed, 2048);
    assert.equal(parsedBytes.maximum, 1024);

    // Entries limit hit on second entry
    let entriesError: unknown;
    try {
      await captureOperationalBaselineCore({
        cwd: limDir,
        resourceKind: "plain_directory",
        limits: { maxEntries: 1, maxSizeBytes: 10_000, maxDurationMs: 10_000 },
        stage: "dispatch",
        resource: "context",
        fs,
        git,
      });
    } catch (error) {
      entriesError = error;
    }
    assert.ok(entriesError instanceof MaisterError);
    const parsedEntries = workspaceIntegrityLimitSchema.parse(
      entriesError.details?.integrityLimit,
    );
    assert.equal(parsedEntries.stage, "dispatch");
    assert.equal(parsedEntries.resource, "context");
    assert.equal(parsedEntries.limitAxis, "entries");
    assert.equal(parsedEntries.unit, "entries");
    assert.equal(parsedEntries.observed, 2);
    assert.equal(parsedEntries.maximum, 1);

    // Time limit hit via injected clock
    let ticks = 0;
    let timeError: unknown;
    try {
      await captureOperationalBaselineCore({
        cwd: limDir,
        resourceKind: "plain_directory",
        limits: { maxEntries: 100, maxSizeBytes: 10_000, maxDurationMs: 500 },
        clock: () => (ticks++ === 0 ? 0 : 500),
        fs,
        git,
      });
    } catch (error) {
      timeError = error;
    }
    assert.ok(timeError instanceof MaisterError);
    const parsedTime = workspaceIntegrityLimitSchema.parse(
      timeError.details?.integrityLimit,
    );
    assert.equal(parsedTime.limitAxis, "time");
    assert.equal(parsedTime.unit, "ms");
    assert.equal(parsedTime.observed, 500);
    assert.equal(parsedTime.maximum, 500);

    // worktree_config_bytes 1 MiB limit
    const wtRepo = await initTempRepo(root, "wt-limit");
    await writeFile(
      join(wtRepo, ".git", "config.worktree"),
      "x".repeat(1024 * 1024 + 1),
    );
    let wtError: unknown;
    try {
      await captureOperationalBaselineCore({
        cwd: wtRepo,
        resourceKind: "worktree",
        limits: DEFAULT_LIMITS,
        fs,
        git,
      });
    } catch (error) {
      wtError = error;
    }
    assert.ok(wtError instanceof MaisterError);
    const parsedWt = workspaceIntegrityLimitSchema.parse(
      wtError.details?.integrityLimit,
    );
    assert.equal(parsedWt.limitAxis, "worktree_config_bytes");
    assert.equal(parsedWt.unit, "B");
    assert.equal(parsedWt.observed, 1024 * 1024 + 1);
    assert.equal(parsedWt.maximum, 1024 * 1024);

    // Verify exact sha256 match on file content
    const hashCheckDir = join(root, "hash-check");
    await mkdir(hashCheckDir);
    await writeFile(join(hashCheckDir, "exact.txt"), "exact-content\n");
    const hashBase = await captureOperationalBaselineCore({
      cwd: hashCheckDir,
      resourceKind: "plain_directory",
      limits: DEFAULT_LIMITS,
      fs,
      git,
    });
    assert.equal(
      hashBase.source[0]?.sha256,
      createHash("sha256").update("exact-content\n").digest("hex"),
    );
  });

  await t.test(
    "v3 generation 0 verify, double-dot filenames, and safeParse undefined optional keys",
    async () => {
      // P2-H2: v3 generation 0 baseline verifies cleanly and detects changed paths without bogus operational_baseline_missing
      const v3Dir = join(root, "v3-gen0");
      await mkdir(v3Dir);
      await writeFile(join(v3Dir, "foo..bar.ts"), "v1\n");
      const gen0 = await captureOperationalBaselineCore({
        cwd: v3Dir,
        resourceKind: "plain_directory",
        version: 3,
        generation: 0,
        limits: DEFAULT_LIMITS,
        fs,
        git,
      });
      assert.equal(gen0.generation, 0);
      await writeFile(join(v3Dir, "foo..bar.ts"), "v2\n");
      const diff = await verifyOperationalIntegrityCore({
        cwd: v3Dir,
        baseline: gen0,
        limits: DEFAULT_LIMITS,
        fs,
        git,
      });
      assert.equal(diff.verdict, "changed");
      assert.ok(!diff.reasonCodes.includes("operational_baseline_missing"));
      assert.deepEqual(diff.changedPaths, ["foo..bar.ts"]);

      // P2-H4.5: safeRelPath allows foo..bar.ts, rejects traversal ../, and safeParse never throws on explicit undefined optional keys
      const zeroDigest = "0".repeat(64);
      const validBase = {
        commandId: "11111111-1111-4111-8111-111111111111",
        runId: "run_1",
        hostKey: `hk_${"a".repeat(32)}`,
        storeId: "st_1",
        bootId: "bt_1",
        workspaceHandle: `ws_${"a".repeat(32)}`,
        workspaceGeneration: 1,
        requestSha256: zeroDigest,
        stage: "capture" as const,
        generation: 0,
        verdict: "changed" as const,
        reasonCodes: ["operational_source_changed"],
        baselineDigest: zeroDigest,
        sourceDigest: zeroDigest,
        sourceEntryCount: 1,
        head: null,
        branch: null,
        gitIdentity: null,
        indexDigest: null,
        indexContentDigest: null,
        historyDigest: null,
        gitConfigDigest: null,
        worktreeConfigDigest: null,
        refs: {},
        changedPaths: ["src/foo..bar.ts"],
        counters: { entries: 1, bytes: 3, durationMs: 1 },
      };
      const digestValid = computeIntegrityReceiptDigest(validBase);
      assert.equal(
        WorkspaceIntegrityResultSchema.safeParse({
          ...validBase,
          receiptDigest: digestValid,
        }).success,
        true,
      );
      assert.equal(
        WorkspaceIntegrityResultSchema.safeParse({
          ...validBase,
          changedPaths: ["../escape.ts"],
          receiptDigest: digestValid,
        }).success,
        false,
      );
      const withExplicitUndefined = WorkspaceIntegrityResultSchema.safeParse({
        ...validBase,
        verifyPhase: undefined,
        receiptDigest: digestValid,
      });
      assert.equal(withExplicitUndefined.success, false);
    },
  );
});
