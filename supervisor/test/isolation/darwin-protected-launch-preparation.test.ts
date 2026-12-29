import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type {
  ProtectedCodexLaunchContext,
  SpawnSessionOptions,
} from "../../src/spawn";
import type { StartSessionRequest } from "../../src/types";
import type { DarwinOwnedSessionTransport } from "../../src/session-process-transport";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Socket } from "node:net";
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
import { test, type TestContext } from "node:test";

import pino from "pino";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { packageSkillManifestDigest } from "../../../runtime/package-skill-tree";
import { openHostState } from "../../src/host-state";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { assertProtectedCodexSkillView } from "../../src/package-skill-home";
import { SESSION_EVENT_CHANNEL, SessionRegistry } from "../../src/registry";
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
      checkpointCommandId: commandId,
      original: context.intent,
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

test("rechecks the physical package skill witness at protected release", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-protected-skills-")),
  );

  t.after(() => rm(root, { recursive: true }));
  const { opts, context } = await fixture(root);
  const alias = "team-s-reviewed";
  const source = {
    ...skill,
    projection: { version: 1 as const, packageName: "team", alias },
  };
  const bytes = Buffer.from(`---\nname: ${alias}\n---\n${skillBytes}`);
  const treeDigest = packageSkillManifestDigest([
    {
      path: skillFile,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  ]);
  const launch = await prepareProtectedCodexSessionLaunch(
    {
      ...opts,
      request: { ...opts.request, addressedPackageSkills: [source] },
      workspace: {
        ...opts.workspace,
        addressedPackageSkills: [
          {
            source,
            slug: alias,
            treeDigest,
            instructionPath: `skills/${alias}/SKILL.md`,
            async *readFiles() {
              yield { path: skillFile, bytes };
            },
          },
        ],
      },
    },
    context,
  );
  const config = launch.home.directories.find(
    ({ path }) => path === launch.childEnv.CODEX_HOME,
  );

  assert.ok(config);
  assert.deepEqual(launch.request.addressedPackageSkills, [source]);
  assert.deepEqual(launch.projectedPackageSkills, [
    { slug: alias, treeDigest },
  ]);
  await assertProtectedCodexSkillView(config, launch.projectedPackageSkills);
  await rm(join(config.realPath, "skills", alias, skillFile));
  await assert.rejects(
    assertProtectedCodexSkillView(config, launch.projectedPackageSkills),
    {
      code: "PRECONDITION",
      details: { reason: "package_skill_view_integrity" },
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

async function ownedSpawnFixture(t: TestContext) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-owned-spawn-")),
  );
  const { opts, context } = await fixture(root);
  const state = openHostState({ inMemory: true });
  const registry = new SessionRegistry(logger);
  const sessionId = randomUUID();
  const at = new Date().toISOString();
  const intent = parseIsolationIntent({
    ...context.intent,
    target: {
      ...context.intent.target,
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
    },
  });
  const proof = {
    executionId: randomUUID(),
    capabilityDigest: intent.target.capabilityDigest,
    policyDigest: intent.policyDigest,
    requestDigest: "c".repeat(64),
  };
  const reservation = {
    ...proof,
    owner: { kind: "acp_session", commandId, runId, assignmentId, epoch: 1 },
    workspace: { handle, generation: 1 },
    physical: { key: workspaceIsolationKey(opts.workspace.cwd), generation: 1 },
    driver: "darwin_seatbelt",
    authorityDigest: intent.authorityDigest,
    nextRetryAt: at,
  } as const;
  const registration = {
    ...proof,
    witness: {
      driver: "darwin_seatbelt",
      scopeKey: "12345",
      monitorPid: 2_147_483_646,
    },
  } as const;
  const workerPid = 2_147_483_647;

  t.after(async () => {
    state.close();
    await rm(root, { recursive: true });
  });
  state.setFence(runId, assignmentId, 1);
  state.insertWorkspace({
    id: handle,
    runId,
    projectSlug: "fixture",
    kind: "directory",
    path: opts.workspace.cwd,
    realPath: opts.workspace.cwd,
    repoPath: null,
    runDir: opts.workspace.runDir,
    adoptedAt: at,
    releasedAt: null,
    contextMounts: null,
  });
  state.putReceipt(
    {
      commandId,
      runId,
      assignmentId,
      epoch: 1,
      kind: "session.create",
      hostKey: state.hostKey,
      hostSessionId: null,
      requestDigest: proof.requestDigest,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: { commandId, state: "accepted" },
      receivedAt: at,
      completedAt: null,
    },
    { kind: "producer", outputBindingCount: 0 },
    reservation,
  );
  const args = {
    ...opts,
    sessionId,
    hostState: state,
    registry,
    killGraceMs: 50,
    protectedLaunch: { ...context, intent },
  };

  return {
    args,
    state,
    registry,
    sessionId,
    intent,
    proof,
    reservation,
    registration,
    workerPid,
  };
}

test("publishes an already registered native session through the bounded producer", async (t) => {
  const {
    args,
    state,
    registry,
    sessionId,
    intent,
    proof,
    reservation,
    registration,
    workerPid,
  } = await ownedSpawnFixture(t);
  const io = new Socket();
  const stderr = new Socket();
  const retired = Promise.withResolvers<{ exitCode: 0; signal: null }>();

  t.after(() => {
    io.destroy();
    stderr.destroy();
  });
  let starts = 0;
  const launch = {
    ...args,
    async startProtected(
      prepared: Awaited<ReturnType<typeof prepareProtectedCodexSessionLaunch>>,
    ): Promise<DarwinOwnedSessionTransport> {
      starts += 1;
      assert.equal(prepared.childEnv.OFFLINE_PROVIDER, "approved");
      assert.equal(state.producerWalletOpen(commandId), true);
      assert.throws(
        () => state.bindProducerSession(commandId, randomUUID()),
        /reserved wallet/,
      );
      await access(join(args.workspace.runDir, `${sessionId}.log`));
      assert.equal(registry.get(sessionId), undefined);
      state.registerSessionProcess({
        ...reservation.owner,
        hostSessionId: sessionId,
        processGroup: workerPid,
        isolation: registration,
      });
      io.push(Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}\n'));
      io.push(null);
      stderr.push(Buffer.from("fixture-only stderr"));
      stderr.push(null);

      return {
        registration: { reservation, registration, workerPid },
        io,
        stderr,
        stop() {
          assert.fail("positive owned launch was stopped");
        },
        waitForRetirement: () => retired.promise,
        dispose: async () => {},
      };
    },
  };
  const result = await spawnSession(launch);
  const frames: Buffer[] = [];

  for await (const bytes of result.acpStdoutTap) frames.push(bytes);
  await result.record.outputDrained;
  assert.equal(starts, 1);
  assert.equal(registry.get(sessionId)?.child, result.child);
  assert.equal(result.record.workspaceGeneration, 1);
  assert.equal(result.record.isolationExpiresAt, intent.expiresAt);
  assert.equal(result.record.processGroup, undefined);
  assert.equal(state.isolation.get(proof.executionId)?.phase, "registered");
  assert.equal(
    Buffer.concat(frames).toString(),
    '{"jsonrpc":"2.0","id":1,"result":{}}\n',
  );
  assert.equal(
    await readFile(result.logPath, "utf8"),
    Buffer.concat(frames).toString(),
  );
  assert.equal(stderr.readableEnded, true);

  state.isolation.retire({
    ...proof,
    kind: "scope_empty",
    nativeScopeKey: registration.witness.scopeKey,
    retirementDigest: "d".repeat(64),
  });
  const exited = once(result.emitter, SESSION_EVENT_CHANNEL);

  retired.resolve({ exitCode: 0, signal: null });
  await exited;
  assert.equal(state.sessionProcessesForRun(runId)[0]?.phase, "released");
});

for (const precondition of ["wallet", "assignment"] as const) {
  test(`does not enter the protected launcher after losing the ${precondition}`, async (t) => {
    const { args, state, proof } = await ownedSpawnFixture(t);

    if (precondition === "wallet") state.closeProducerWallet(commandId);
    else state.setFence(runId, randomUUID(), 2);

    await assert.rejects(
      spawnSession({
        ...args,
        async startProtected() {
          assert.fail("unsafe native invocation");
        },
      }),
      (error: unknown) =>
        error instanceof SupervisorError &&
        error.details?.sessionCreateQuiescence?.process === "not_started",
    );
    assert.equal(state.isolation.get(proof.executionId)?.phase, "pending");
    assert.equal(state.sessionProcessesForRun(runId).length, 0);
  });
}

test("an existing native registration blocks another start without claiming no process", async (t) => {
  const {
    args,
    state,
    sessionId,
    proof,
    reservation,
    registration,
    workerPid,
  } = await ownedSpawnFixture(t);

  state.registerSessionProcess({
    ...reservation.owner,
    processGroup: workerPid,
    hostSessionId: sessionId,
    isolation: registration,
  });
  await assert.rejects(
    spawnSession({
      ...args,
      async startProtected() {
        assert.fail("duplicated native invocation");
      },
    }),
    (error: unknown) =>
      error instanceof SupervisorError &&
      error.details?.reason === "session_create_exit_unconfirmed" &&
      error.details?.sessionCreateQuiescence === undefined,
  );
  assert.equal(state.isolation.get(proof.executionId)?.phase, "registered");
  assert.equal(state.sessionProcessesForRun(runId)[0]?.phase, "registered");
});

for (const outcome of [
  "foreign transport",
  "unknown startup outcome",
  "superseded while starting",
] as const) {
  test(`holds the protected owner after ${outcome}`, async (t) => {
    const {
      args,
      state,
      registry,
      sessionId,
      proof,
      reservation,
      registration,
      workerPid,
    } = await ownedSpawnFixture(t);
    const io = new Socket();
    const stderr = new Socket();
    let starts = 0;
    let stops = 0;
    let disposals = 0;

    t.after(() => {
      io.destroy();
      stderr.destroy();
    });
    await assert.rejects(
      spawnSession({
        ...args,
        async startProtected() {
          starts += 1;
          if (outcome === "unknown startup outcome") {
            const startup = Object.assign(new Error("lost native startup reply"), {
              code: "ETIMEDOUT",
            });
            throw new AggregateError(
              [startup, new Error("retirement remains unconfirmed")],
              "native startup and cleanup failed",
              { cause: startup },
            );
          }
          if (outcome === "superseded while starting") {
            state.registerSessionProcess({
              ...reservation.owner,
              processGroup: workerPid,
              hostSessionId: sessionId,
              isolation: registration,
            });
            state.setFence(runId, randomUUID(), 2);
          }
          const nativeReservation =
            outcome === "foreign transport"
              ? {
                  ...reservation,
                  owner: { ...reservation.owner, commandId: randomUUID() },
                }
              : reservation;

          return {
            registration: {
              reservation: nativeReservation,
              registration,
              workerPid,
            },
            io,
            stderr,
            stop() {
              stops += 1;
            },
            async waitForRetirement() {
              assert.fail("unowned streams must never enter the producer");
            },
            async dispose() {
              disposals += 1;
            },
          };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof SupervisorError);
        assert.equal(error.details?.reason, "session_create_exit_unconfirmed");
        assert.equal(error.details?.sessionCreateFailure?.stage, "spawn");
        if (outcome === "unknown startup outcome")
          assert.deepEqual(error.details?.sessionCreateFailure?.causeChain, [
            { name: "AggregateError" },
            { name: "Error", code: "ETIMEDOUT" },
          ]);
        return true;
      },
    );
    assert.equal(starts, 1);
    assert.equal(stops, outcome === "superseded while starting" ? 1 : 0);
    assert.equal(disposals, stops);
    assert.equal(registry.get(sessionId), undefined);
    assert.equal(state.producerWalletOpen(commandId), true);
    assert.equal(state.isolation.get(proof.executionId)?.phase, "held");
    if (outcome === "superseded while starting")
      assert.equal(state.sessionProcessesForRun(runId)[0]?.phase, "registered");
  });
}
