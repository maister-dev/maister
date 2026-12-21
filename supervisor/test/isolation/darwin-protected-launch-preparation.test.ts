import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type {
  ProtectedCodexLaunchContext,
  SpawnSessionOptions,
} from "../../src/spawn";
import type { StartSessionRequest } from "../../src/types";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import pino from "pino";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { packageSkillManifestDigest } from "../../../runtime/package-skill-tree";
import {
  prepareProtectedCodexSessionLaunch,
  spawnSession,
} from "../../src/spawn";
import { SupervisorError } from "../../src/types";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";

const handle = "ws_00000000000000000000000000000001";
const runId = "protected-run";
const commandId = "418b5f87-f532-42ca-9b04-468d319e5f74";
const nextCommandId = "615acd0d-50ca-44e4-ba9f-7b6e5fccd28d";
const assignmentId = "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d";
const authority = "a".repeat(64);
const logger = pino({ level: "silent" });
const skillFile = "SKILL.md";
const skillBytes = Buffer.from("Read only the assigned checkout.\n");
const skill = {
  slug: "reviewed",
  treeDigest: packageSkillManifestDigest([
    {
      path: skillFile,
      sha256: createHash("sha256").update(skillBytes).digest("hex"),
    },
  ]),
};
const unavailable = {
  code: "PRECONDITION",
  details: { reason: "isolation_unavailable" },
};

function makeIntent(
  id: string,
  slot: string,
  authorityDigest = authority,
  network: "none" | "public" = "none",
): IsolationIntent {
  const decision = resolveIsolationPolicy({
    platform: { required: true, workspace: "worktree", network },
    restrictions: [{ layer: "runner", restriction: { network } }],
    assignedGrants: {},
    demand: { required: true, workspace: "worktree", network },
  });

  assert.ok(decision.allowed);

  return parseIsolationIntent({
    version: 1,
    owner: {
      kind: "acp_session",
      commandId: id,
      runId,
      assignmentId,
      assignmentEpoch: 1,
      slot,
    },
    target: {
      hostKey: "protected-fixture",
      storeId: "fixture-store",
      bootId: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
      capabilityDigest: "b".repeat(64),
      workspace: { id: handle, generation: 1 },
    },
    authorityDigest,
    policy: decision.policy,
    policyDigest: decision.policyDigest,
    expiresAt: "2099-01-01T00:00:00Z",
  });
}

async function fixture(root: string): Promise<
  Readonly<{
    opts: SpawnSessionOptions;
    context: ProtectedCodexLaunchContext;
  }>
> {
  const cwd = join(root, "checkout");
  const runDir = join(root, "run");
  const request: StartSessionRequest = {
    executionWorkspaceId: handle,
    stepId: "step",
    executor: {
      agent: "codex",
      model: "fixture",
      env: { OFFLINE_PROVIDER: "approved" },
    },
    addressedPackageSkills: [skill],
  };

  await mkdir(cwd, { mode: 0o700 });
  const parent = await assertCanonicalDirectoryNoFollow(root);

  return {
    opts: {
      sessionId: "protected-session",
      createdBy: { commandId, assignmentId, assignmentEpoch: 1 },
      logger,
      request,
      workspace: {
        executionWorkspaceId: handle,
        projectSlug: "fixture",
        runId,
        cwd,
        repoPath: cwd,
        runDir,
        logPath: join(runDir, "log"),
        ownershipKind: "host_owned",
        addressedPackageSkills: [
          {
            ...skill,
            instructionPath: "skills/reviewed/SKILL.md",
            async *readFiles() {
              yield { path: skillFile, bytes: skillBytes };
            },
          },
        ],
      },
    },
    context: {
      intent: makeIntent(commandId, "default"),
      workspaceGeneration: 1,
      approvedAdapterEnvironment: { OFFLINE_PROVIDER: "approved" },
      home: { kind: "fresh", owner: { originCommandId: commandId, parent } },
    },
  };
}

test("prepares protected Codex with exactly the approved environment and sealed package skill", async (t) => {
  assert.equal(process.platform, "darwin");
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-protected-prepare-")),
  );

  t.after(() => rm(root, { recursive: true }));
  const { opts, context } = await fixture(root);
  const prepared = await prepareProtectedCodexSessionLaunch(opts, context);

  assert.equal(prepared.childEnv.OFFLINE_PROVIDER, "approved");
  assert.equal(prepared.childEnv.HOME, join(root, commandId, "home"));
  assert.equal(
    prepared.childEnv.SQLITE_TMPDIR,
    join(root, commandId, "tmp", "runtime"),
  );
  assert.ok(!Object.hasOwn(prepared.childEnv, "SSH_AUTH_SOCK"));
  assert.deepEqual(
    Object.keys(prepared.childEnv).sort(),
    Object.keys(prepared.home.environment).sort(),
  );
  assert.deepEqual(
    await readFile(
      join(prepared.childEnv.CODEX_HOME, "skills", "reviewed", skillFile),
    ),
    skillBytes,
  );
  await assert.rejects(access(opts.workspace.runDir), { code: "ENOENT" });

  const sentinel = join(prepared.childEnv.CODEX_HOME, "sentinel");

  await writeFile(sentinel, "retained");
  const resumedOpts = {
    ...opts,
    createdBy: { ...opts.createdBy, commandId: nextCommandId },
    request: { ...opts.request, resumeSessionId: "acp-handle" },
  };
  const resumedContext: ProtectedCodexLaunchContext = {
    ...context,
    intent: makeIntent(nextCommandId, "default"),
    home: {
      kind: "resume",
      acpSessionId: "acp-handle",
      originalIntent: context.intent,
      prepared: prepared.home,
    },
  };

  await assert.rejects(
    prepareProtectedCodexSessionLaunch(
      {
        ...resumedOpts,
        request: { ...resumedOpts.request, sessionName: "another-slot" },
      },
      { ...resumedContext, intent: makeIntent(nextCommandId, "another-slot") },
    ),
    unavailable,
  );
  await assert.rejects(
    prepareProtectedCodexSessionLaunch(resumedOpts, {
      ...resumedContext,
      intent: makeIntent(nextCommandId, "default", "c".repeat(64)),
    }),
    unavailable,
  );
  const resumed = await prepareProtectedCodexSessionLaunch(
    resumedOpts,
    resumedContext,
  );

  assert.equal(resumed.childEnv.CODEX_HOME, prepared.childEnv.CODEX_HOME);
  assert.equal(await readFile(sentinel, "utf8"), "retained");

  const linkedSkill = join(root, "linked-skill");

  await link(
    join(prepared.childEnv.CODEX_HOME, "skills", "reviewed", skillFile),
    linkedSkill,
  );
  await assert.rejects(
    prepareProtectedCodexSessionLaunch(resumedOpts, resumedContext),
    {
      code: "PRECONDITION",
      details: { reason: "package_skill_view_integrity" },
    },
  );
  await rm(linkedSkill);
  await symlink(sentinel, join(prepared.childEnv.CODEX_HOME, "auth.json"));
  await assert.rejects(
    prepareProtectedCodexSessionLaunch(resumedOpts, resumedContext),
    {
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable", field: "auth.json" },
    },
  );
});

test("refuses unapproved protected inputs before creating a home or opening a legacy process", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-protected-refusal-")),
  );

  t.after(() => rm(root, { recursive: true }));
  const { opts, context } = await fixture(root);

  await assert.rejects(
    prepareProtectedCodexSessionLaunch(opts, {
      ...context,
      intent: makeIntent(commandId, "default", authority, "public"),
    }),
    unavailable,
  );
  await assert.rejects(
    prepareProtectedCodexSessionLaunch(opts, {
      ...context,
      intent: makeIntent(commandId, "different-slot"),
    }),
    unavailable,
  );
  await assert.rejects(
    prepareProtectedCodexSessionLaunch(
      {
        ...opts,
        request: {
          ...opts.request,
          executor: {
            ...opts.request.executor,
            env: { TMPDIR: join(root, "unapproved") },
          },
        },
      },
      context,
    ),
    {
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable", field: "TMPDIR" },
    },
  );
  await assert.rejects(
    prepareProtectedCodexSessionLaunch(
      {
        ...opts,
        request: {
          ...opts.request,
          addressedPackageSkills: undefined,
          packageSkillView: { skillsDigest: skill.treeDigest },
        },
      },
      context,
    ),
    unavailable,
  );
  await assert.rejects(
    spawnSession({ ...opts, protectedLaunch: context }),
    (error: unknown) =>
      error instanceof SupervisorError &&
      error.code === "PRECONDITION" &&
      error.details?.reason === "isolation_unavailable" &&
      error.details.sessionCreateQuiescence?.process === "not_started",
  );
  await assert.rejects(access(join(root, commandId)), { code: "ENOENT" });
  await assert.rejects(access(opts.workspace.runDir), { code: "ENOENT" });
});
