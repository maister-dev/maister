import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { MaisterError } from "../maister-error.ts";
import {
  digestWritableEntries,
  normalizeAndValidateRelativePath,
  writableCheckpointPaths,
} from "../writable-checkpoint.ts";

const exec = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

function expectPreconditionReason(
  reason: string,
  extra?: Record<string, unknown>,
) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof MaisterError, `Expected MaisterError, got ${String(error)}`);
    assert.equal(error.code, "PRECONDITION");
    assert.equal(error.details?.reason, reason);
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        assert.equal(error.details?.[key], value);
      }
    }

    return true;
  };
}

test("normalizeAndValidateRelativePath and digestWritableEntries reject traversal, NUL, backslash, and absolute paths", async () => {
  const invalidPaths = [
    "",
    "/",
    "///",
    "/etc/passwd",
    "../secret.txt",
    "a/../b.txt",
    "a/./b.txt",
    ".",
    "..",
    "a//b.txt",
    "a\0b.txt",
    "a\\b.txt",
  ];

  for (const raw of invalidPaths) {
    assert.throws(
      () => normalizeAndValidateRelativePath(raw),
      expectPreconditionReason("writable_resume_invalid_path"),
      `Expected invalid path rejected: ${JSON.stringify(raw)}`,
    );
  }

  assert.equal(normalizeAndValidateRelativePath("src/index.ts/"), "src/index.ts");

  const root = await makeTempDir("maister-wc-invalid-");

  try {
    for (const raw of ["../escape.txt", "/etc/passwd", "a\\b.txt", "a\0b.txt"]) {
      await assert.rejects(
        digestWritableEntries({
          rootReal: root,
          paths: [raw],
          prefix: ["p\0"],
          startedAt: performance.now(),
          readNestedGit: async () => "",
        }),
        expectPreconditionReason("writable_resume_invalid_path"),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("digestWritableEntries rejects intermediate-directory symlink escapes while hashing direct symlinks safely", async () => {
  const root = await makeTempDir("maister-wc-symlink-root-");
  const outside = await makeTempDir("maister-wc-symlink-outside-");

  try {
    await writeFile(path.join(outside, "secret.txt"), "top-secret\n", "utf8");
    await symlink(outside, path.join(root, "escape"));

    // Intermediate symlink pointing outside root must be rejected before lstat/open.
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["escape/secret.txt"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_symlink_race"),
    );

    // Even an in-tree intermediate symlink swap must be rejected.
    await mkdir(path.join(root, "real-dir"), { recursive: true });
    await writeFile(path.join(root, "real-dir", "data.txt"), "hello\n", "utf8");
    await symlink(path.join(root, "real-dir"), path.join(root, "alias-dir"));
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["alias-dir/data.txt"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_symlink_race"),
    );

    // Missing parent directory still records missing\0 cleanly.
    const missingDigest = await digestWritableEntries({
      rootReal: root,
      paths: ["does-not-exist/file.txt"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      readNestedGit: async () => "",
    });

    assert.equal(missingDigest.length, 64);

    // A direct symlink entry is hashed via readlink without following into `outside`.
    const directLinkDigest = await digestWritableEntries({
      rootReal: root,
      paths: ["escape"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      readNestedGit: async () => "",
    });

    assert.equal(directLinkDigest.length, 64);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("digestWritableEntries detects concurrent size/mtime TOCTOU mutation as writable_resume_snapshot_race", async () => {
  const root = await makeTempDir("maister-wc-toctou-");

  try {
    const target = path.join(root, "large.bin");
    // 16 MiB = 256 chunks of 64 KiB so concurrent mutation reliably lands mid-read.
    const size = 16 * 1024 * 1024;
    const chunk = Buffer.alloc(1024 * 1024, 0x41);

    await writeFile(target, Buffer.concat(Array.from({ length: 16 }, () => chunk)));

    let raced = false;

    for (let attempt = 0; attempt < 5 && !raced; attempt += 1) {
      await truncate(target, size);
      const pending = digestWritableEntries({
        rootReal: root,
        paths: ["large.bin"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        readNestedGit: async () => "",
      });

      setImmediate(() => {
        void truncate(target, 128).catch(() => {});
      });

      try {
        await pending;
      } catch (error) {
        assert.ok(
          expectPreconditionReason("writable_resume_snapshot_race")(error),
        );
        raced = true;
      }
    }

    assert.equal(raced, true, "Expected concurrent truncation to trigger writable_resume_snapshot_race");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("digestWritableEntries rejects special files (FIFO) with writable_resume_special_file", async (t) => {
  if (process.platform === "win32") {
    t.skip("mkfifo is POSIX-only");

    return;
  }
  const root = await makeTempDir("maister-wc-fifo-");

  try {
    const fifoPath = path.join(root, "named.pipe");

    await exec("mkfifo", [fifoPath]);
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["named.pipe"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_special_file"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("digestWritableEntries enforces time, entries, file_bytes, and total_bytes limits", async () => {
  const root = await makeTempDir("maister-wc-limits-");

  try {
    await writeFile(path.join(root, "a.txt"), "hello world", "utf8");
    await writeFile(path.join(root, "b.txt"), "hello world", "utf8");

    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["a.txt"],
        prefix: ["p\0"],
        startedAt: performance.now() - 10_000,
        limits: { maxDurationMs: 1 },
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_snapshot_limit", {
        limitAxis: "time",
      }),
    );

    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["a.txt", "b.txt"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        limits: { maxEntries: 1 },
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_snapshot_limit", {
        limitAxis: "entries",
      }),
    );

    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["a.txt"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        limits: { maxFileBytes: 4 },
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_snapshot_limit", {
        limitAxis: "file_bytes",
      }),
    );

    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["a.txt", "b.txt"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        limits: { maxTotalBytes: 15 },
        readNestedGit: async () => "",
      }),
      expectPreconditionReason("writable_resume_snapshot_limit", {
        limitAxis: "total_bytes",
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("digestWritableEntries confines nested .git pointers and commondir and maps corrupt/unborn nested git errors cleanly", async () => {
  const root = await makeTempDir("maister-wc-git-root-");
  const commonGitDir = await makeTempDir("maister-wc-git-common-");
  const outsideGitDir = await makeTempDir("maister-wc-git-outside-");

  try {
    const allowedModules = path.join(commonGitDir, "modules");
    const allowedSubGitDir = path.join(allowedModules, "sub");

    await mkdir(allowedSubGitDir, { recursive: true });

    let readNestedCalls = 0;
    const forbiddenProbe = async () => {
      readNestedCalls += 1;

      return "";
    };

    // 1. Symlinked .git is refused as unsupported_checkout before probing.
    const symlinkSub = path.join(root, "sym-sub");

    await mkdir(symlinkSub, { recursive: true });
    await symlink(allowedSubGitDir, path.join(symlinkSub, ".git"));
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["sym-sub"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        allowedNestedGitRoots: [root, allowedModules],
        allowedCommonGitDirs: [root, commonGitDir],
        readNestedGit: forbiddenProbe,
      }),
      expectPreconditionReason("unsupported_checkout"),
    );
    assert.equal(readNestedCalls, 0);

    // 2. Out-of-tree .git gitdir: escape is refused before readNestedGit runs.
    const escapeSub = path.join(root, "escape-sub");

    await mkdir(escapeSub, { recursive: true });
    await writeFile(
      path.join(escapeSub, ".git"),
      `gitdir: ${outsideGitDir}\n`,
      "utf8",
    );
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["escape-sub"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        allowedNestedGitRoots: [root, allowedModules],
        allowedCommonGitDirs: [root, commonGitDir],
        readNestedGit: forbiddenProbe,
      }),
      expectPreconditionReason("unsupported_checkout"),
    );
    assert.equal(readNestedCalls, 0);

    // Default allowedNestedGitRoots ([rootReal]) also refuses out-of-root gitdir.
    const defaultEscapeSub = path.join(root, "default-escape");

    await mkdir(defaultEscapeSub, { recursive: true });
    await writeFile(
      path.join(defaultEscapeSub, ".git"),
      `gitdir: ${allowedSubGitDir}\n`,
      "utf8",
    );
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["default-escape"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        readNestedGit: forbiddenProbe,
      }),
      expectPreconditionReason("unsupported_checkout"),
    );
    assert.equal(readNestedCalls, 0);

    // 3. Malformed, multi-line, oversized, and dangling .git files are refused.
    for (const [name, content] of [
      ["bad-format", "not-a-gitdir-pointer\n"],
      ["bad-multiline", `gitdir: ${allowedSubGitDir}\nextra: line\n`],
      ["bad-oversized", `gitdir: ${"a".repeat(5000)}\n`],
      ["bad-dangling", `gitdir: ${path.join(allowedModules, "missing-dir")}\n`],
    ] as const) {
      const dir = path.join(root, name);

      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, ".git"), content, "utf8");
      await assert.rejects(
        digestWritableEntries({
          rootReal: root,
          paths: [name],
          prefix: ["p\0"],
          startedAt: performance.now(),
          allowedNestedGitRoots: [root, allowedModules],
          allowedCommonGitDirs: [root, commonGitDir],
          readNestedGit: forbiddenProbe,
        }),
        expectPreconditionReason("unsupported_checkout"),
        `Expected ${name} to fail with unsupported_checkout`,
      );
      assert.equal(readNestedCalls, 0);
    }

    // 4. Out-of-tree commondir inside an allowed gitdir is refused before readNestedGit.
    const escapeCommonSub = path.join(root, "escape-common");

    await mkdir(escapeCommonSub, { recursive: true });
    await writeFile(
      path.join(escapeCommonSub, ".git"),
      `gitdir: ${allowedSubGitDir}\n`,
      "utf8",
    );
    await writeFile(
      path.join(allowedSubGitDir, "commondir"),
      `${outsideGitDir}\n`,
      "utf8",
    );
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["escape-common"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        allowedNestedGitRoots: [root, allowedModules],
        allowedCommonGitDirs: [root, commonGitDir],
        readNestedGit: forbiddenProbe,
      }),
      expectPreconditionReason("unsupported_checkout"),
    );
    assert.equal(readNestedCalls, 0);

    // Symlinked commondir is also refused.
    await rm(path.join(allowedSubGitDir, "commondir"));
    await symlink(commonGitDir, path.join(allowedSubGitDir, "commondir"));
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["escape-common"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        allowedNestedGitRoots: [root, allowedModules],
        allowedCommonGitDirs: [root, commonGitDir],
        readNestedGit: forbiddenProbe,
      }),
      expectPreconditionReason("unsupported_checkout"),
    );
    assert.equal(readNestedCalls, 0);

    // 5. Confined commondir pointing to commonGitDir succeeds and probes nested git.
    await rm(path.join(allowedSubGitDir, "commondir"));
    await writeFile(path.join(allowedSubGitDir, "commondir"), "../..\n", "utf8");
    const okDigest1 = await digestWritableEntries({
      rootReal: root,
      paths: ["escape-common"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      allowedNestedGitRoots: [root, allowedModules],
      allowedCommonGitDirs: [root, commonGitDir],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"a".repeat(40)}\n`;
        if (args.includes("ls-files")) return "100644 deadbeef 0\tf.txt\0";
        return "";
      },
    });
    const okDigest2 = await digestWritableEntries({
      rootReal: root,
      paths: ["escape-common"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      allowedNestedGitRoots: [root, allowedModules],
      allowedCommonGitDirs: [root, commonGitDir],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"b".repeat(40)}\n`;
        if (args.includes("ls-files")) return "100644 deadbeef 0\tf.txt\0";
        return "";
      },
    });

    assert.equal(okDigest1.length, 64);
    assert.notEqual(okDigest1, okDigest2);

    // 6. Unborn HEAD / exit-128 error from readNestedGit maps cleanly to unsupported_checkout.
    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["escape-common"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        allowedNestedGitRoots: [root, allowedModules],
        allowedCommonGitDirs: [root, commonGitDir],
        readNestedGit: async () => {
          throw Object.assign(new Error("fatal: Needed a single revision"), {
            code: 128,
          });
        },
      }),
      expectPreconditionReason("unsupported_checkout"),
    );

    // 7. Max-buffer and timeout failures from readNestedGit are preserved (not downgraded).
    const maxBufferErr = Object.assign(new Error("stdout maxBuffer exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });

    await assert.rejects(
      digestWritableEntries({
        rootReal: root,
        paths: ["escape-common"],
        prefix: ["p\0"],
        startedAt: performance.now(),
        allowedNestedGitRoots: [root, allowedModules],
        allowedCommonGitDirs: [root, commonGitDir],
        readNestedGit: async () => {
          throw maxBufferErr;
        },
      }),
      (err: unknown) => err === maxBufferErr,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(commonGitDir, { recursive: true, force: true });
    await rm(outsideGitDir, { recursive: true, force: true });
  }
});

test("writableCheckpointPaths rejects malformed gitlink ls-files lines without a tab separator", () => {
  assert.throws(
    () => writableCheckpointPaths("", `160000 ${"a".repeat(40)} 0 no-tab-here\0`),
    expectPreconditionReason("writable_resume_invalid_path"),
  );
});

test("clean submodule skips large gitignored trees while dirty submodule files change the digest", async () => {
  const root = await makeTempDir("maister-wt-submodule-bounded-");
  const commonGitDir = await makeTempDir("maister-wt-submodule-common-");
  const subModuleGitDir = path.join(commonGitDir, "modules", "sub");

  try {
    await mkdir(subModuleGitDir, { recursive: true });
    await writeFile(path.join(subModuleGitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
    await mkdir(path.join(root, "sub", "node_modules", "huge-pkg"), { recursive: true });
    await writeFile(path.join(root, "sub", ".git"), `gitdir: ${subModuleGitDir}\n`, "utf8");
    await writeFile(path.join(root, "sub", "tracked.txt"), "clean-tracked-bytes\n", "utf8");
    // Write 12 gitignored files > tight maxEntries=6 and > tight maxTotalBytes=1024
    for (let i = 0; i < 12; i += 1) {
      await writeFile(
        path.join(root, "sub", "node_modules", "huge-pkg", `file-${i}.bin`),
        Buffer.alloc(512, i),
      );
    }

    const cleanDigest = await digestWritableEntries({
      rootReal: root,
      paths: ["sub"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      limits: { maxEntries: 6, maxFileBytes: 1024, maxTotalBytes: 1024, maxDurationMs: 5000 },
      allowedNestedGitRoots: [root, path.join(commonGitDir, "modules")],
      allowedCommonGitDirs: [root, commonGitDir],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"1".repeat(40)}\n`;
        if (args.includes("ls-files")) return "100644 deadbeef 0\ttracked.txt\0";
        return "";
      },
    });
    assert.equal(cleanDigest.length, 64);

    // Introducing a dirty untracked file inside the submodule is hashed and alters the digest.
    await writeFile(path.join(root, "sub", "dirty.txt"), "v1\n", "utf8");
    const dirtyV1 = await digestWritableEntries({
      rootReal: root,
      paths: ["sub"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      limits: { maxEntries: 6, maxFileBytes: 1024, maxTotalBytes: 1024, maxDurationMs: 5000 },
      allowedNestedGitRoots: [root, path.join(commonGitDir, "modules")],
      allowedCommonGitDirs: [root, commonGitDir],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"1".repeat(40)}\n`;
        if (args.includes("ls-files")) return "100644 deadbeef 0\ttracked.txt\0";
        return "?? dirty.txt\0";
      },
    });
    await writeFile(path.join(root, "sub", "dirty.txt"), "v2\n", "utf8");
    const dirtyV2 = await digestWritableEntries({
      rootReal: root,
      paths: ["sub"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      limits: { maxEntries: 6, maxFileBytes: 1024, maxTotalBytes: 1024, maxDurationMs: 5000 },
      allowedNestedGitRoots: [root, path.join(commonGitDir, "modules")],
      allowedCommonGitDirs: [root, commonGitDir],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"1".repeat(40)}\n`;
        if (args.includes("ls-files")) return "100644 deadbeef 0\ttracked.txt\0";
        return "?? dirty.txt\0";
      },
    });

    assert.notEqual(cleanDigest, dirtyV1);
    assert.notEqual(dirtyV1, dirtyV2);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(commonGitDir, { recursive: true, force: true });
  }
});

test("standalone nested .git directory skips .git/objects and hashes nested HEAD, index, and dirty files", async () => {
  const root = await makeTempDir("maister-wt-nested-gitdir-");

  try {
    const nested = path.join(root, "vendor-repo");
    const objectsDir = path.join(nested, ".git", "objects", "aa");

    await mkdir(objectsDir, { recursive: true });
    await writeFile(path.join(nested, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    // Populate .git/objects with more files than tight maxEntries=6 to prove objects are never walked.
    for (let i = 0; i < 12; i += 1) {
      await writeFile(path.join(objectsDir, `obj-${i}`), Buffer.alloc(512, i));
    }
    await writeFile(path.join(nested, "note.txt"), "initial\n", "utf8");

    const digest1 = await digestWritableEntries({
      rootReal: root,
      paths: ["vendor-repo"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      limits: { maxEntries: 6, maxFileBytes: 1024, maxTotalBytes: 1024, maxDurationMs: 5000 },
      allowedNestedGitRoots: [root],
      allowedCommonGitDirs: [root],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"c".repeat(40)}\n`;
        if (args.includes("ls-files")) return "";
        return "?? note.txt\0";
      },
    });

    await writeFile(path.join(nested, "note.txt"), "modified\n", "utf8");
    const digest2 = await digestWritableEntries({
      rootReal: root,
      paths: ["vendor-repo"],
      prefix: ["p\0"],
      startedAt: performance.now(),
      limits: { maxEntries: 6, maxFileBytes: 1024, maxTotalBytes: 1024, maxDurationMs: 5000 },
      allowedNestedGitRoots: [root],
      allowedCommonGitDirs: [root],
      readNestedGit: async (_cwd, args) => {
        if (args.includes("rev-parse")) return `${"c".repeat(40)}\n`;
        if (args.includes("ls-files")) return "";
        return "?? note.txt\0";
      },
    });

    assert.equal(digest1.length, 64);
    assert.notEqual(digest1, digest2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
