import assert from "node:assert/strict";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  prepareProtectedCodexEnvironment,
  protectedCodexHomeEvidence,
  reopenProtectedCodexEnvironment,
  validateProtectedCodexEnvironment,
} from "../../src/workspace-adapter-environment";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";

const originCommandId = "418b5f87-f532-42ca-9b04-468d319e5f74";
const nextCommandId = "615acd0d-50ca-44e4-ba9f-7b6e5fccd28d";

async function ownerFixture() {
  assert.equal(process.platform, "darwin", "Run this native lane on macOS");
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-environment-")),
  );
  const parent = await assertCanonicalDirectoryNoFollow(root);

  return { root, owner: { originCommandId, parent } } as const;
}

test("keeps an approved Codex environment across resume and allocates fresh state for a new session", async () => {
  const { root, owner } = await ownerFixture();
  const configured = { OPENAI_BASE_URL: "http://127.0.0.1:1/v1" };

  try {
    const pending = prepareProtectedCodexEnvironment(owner, configured);

    configured.OPENAI_BASE_URL = "http://127.0.0.1:2/v1";
    const prepared = await pending;
    const { CODEX_HOME, CODEX_SQLITE_HOME, TMPDIR } = prepared.environment;

    assert.equal(prepared.environment.OPENAI_BASE_URL, "http://127.0.0.1:1/v1");
    assert.equal(prepared.environment.PATH, "/usr/bin:/bin");
    assert.equal(prepared.environment.SQLITE_TMPDIR, TMPDIR);
    assert.equal(Object.hasOwn(prepared.environment, "SSH_AUTH_SOCK"), false);
    assert.equal(CODEX_HOME, join(root, originCommandId, "home", "codex"));
    assert.equal(CODEX_SQLITE_HOME, join(CODEX_HOME, "state"));
    assert.equal(TMPDIR, join(root, originCommandId, "tmp", "runtime"));
    assert.equal((await lstat(dirname(TMPDIR))).mode & 0o777, 0o700);
    await access(TMPDIR, constants.W_OK);
    await writeFile(join(CODEX_HOME, "sentinel"), "retained");

    await validateProtectedCodexEnvironment(prepared, {
      ...prepared.environment,
    });
    assert.equal(
      await readFile(join(CODEX_HOME, "sentinel"), "utf8"),
      "retained",
    );
    const fresh = await prepareProtectedCodexEnvironment(
      { ...owner, originCommandId: nextCommandId },
      configured,
    );

    await assert.rejects(
      access(join(fresh.environment.CODEX_HOME, "sentinel")),
      { code: "ENOENT" },
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("refuses ambient grants, post-assembly replacements and physical directory changes", async () => {
  const { root, owner } = await ownerFixture();
  const foreign = join(root, "foreign");

  try {
    await mkdir(foreign, { mode: 0o700 });

    for (const name of [
      "HOME",
      "CODEX_HOME",
      "SQLITE_TMPDIR",
      "SSH_AUTH_SOCK",
    ]) {
      await assert.rejects(
        prepareProtectedCodexEnvironment(owner, { [name]: foreign }),
        {
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable", field: name },
        },
      );
    }
    await assert.rejects(access(join(root, originCommandId)), {
      code: "ENOENT",
    });
    const prepared = await prepareProtectedCodexEnvironment(owner, {});

    for (const name of ["CODEX_HOME", "SQLITE_TMPDIR", "SSH_AUTH_SOCK"]) {
      await assert.rejects(
        validateProtectedCodexEnvironment(prepared, {
          ...prepared.environment,
          [name]: foreign,
        }),
        {
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable", field: name },
        },
      );
    }
    const inherited: NodeJS.ProcessEnv = Object.assign(
      Object.create({ SSH_AUTH_SOCK: foreign }),
      prepared.environment,
    );

    await assert.rejects(
      validateProtectedCodexEnvironment(prepared, inherited),
      { code: "PRECONDITION" },
    );
    await assert.rejects(prepareProtectedCodexEnvironment(owner, {}), {
      code: "PRECONDITION",
    });

    const scratch = prepared.environment.TMPDIR;

    await rename(scratch, scratch + ".original");
    await symlink(foreign, scratch, "dir");
    await assert.rejects(
      validateProtectedCodexEnvironment(prepared, prepared.environment),
      {
        code: "PRECONDITION",
      },
    );
    await rm(scratch);
    await mkdir(scratch, { mode: 0o700 });
    await assert.rejects(
      validateProtectedCodexEnvironment(prepared, prepared.environment),
      {
        code: "PRECONDITION",
      },
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("publishes only one private environment when preparation overlaps for the same owner", async () => {
  const { root, owner } = await ownerFixture();

  try {
    const attempts = await Promise.allSettled([
      prepareProtectedCodexEnvironment(owner, {}),
      prepareProtectedCodexEnvironment(owner, {}),
    ]);
    const successes = attempts.filter(
      (attempt) => attempt.status === "fulfilled",
    );
    const failures = attempts.filter(
      (attempt) => attempt.status === "rejected",
    );

    assert.equal(successes.length, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason.code, "PRECONDITION");
    const prepared = successes[0].value;

    await validateProtectedCodexEnvironment(prepared, prepared.environment);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("reopens the exact private Codex home using retained filesystem evidence", async () => {
  const { root, owner } = await ownerFixture();
  const approved = { OFFLINE_FIXTURE: "reviewed" };

  try {
    const prepared = await prepareProtectedCodexEnvironment(owner, approved);
    const marker = join(prepared.environment.CODEX_HOME, "resume-marker");

    await writeFile(marker, "retained");
    const evidence = protectedCodexHomeEvidence(prepared);
    const reopened = await reopenProtectedCodexEnvironment(
      owner,
      approved,
      evidence,
    );

    assert.equal(reopened.environment.HOME, prepared.environment.HOME);
    assert.equal(await readFile(marker, "utf8"), "retained");
    await assert.rejects(
      reopenProtectedCodexEnvironment(
        owner,
        { OFFLINE_FIXTURE: "changed" },
        evidence,
      ),
      { code: "PRECONDITION" },
    );
    const scratch = prepared.environment.TMPDIR;

    await rename(scratch, scratch + ".original");
    await mkdir(scratch, { mode: 0o700 });
    await assert.rejects(
      reopenProtectedCodexEnvironment(owner, approved, evidence),
      {
        code: "PRECONDITION",
      },
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
