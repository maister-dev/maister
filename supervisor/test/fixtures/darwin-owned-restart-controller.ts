import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk/unstable";
import pino from "pino";

import {
  parseIsolationIntent,
  type IsolationApplied,
} from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch";
import { openHostState } from "../../src/host-state";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge";
import {
  workspaceIsolationKey,
  type IsolationReservation,
} from "../../src/isolation-store";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import {
  resolveProtectedSessionHome,
  retainProtectedSessionHome,
} from "../../src/protected-session-home";
import { connectAcpClient } from "../../src/acp-connection";
import { clientCapabilitiesForAdapter } from "../../src/adapter-registry";
import { prepareProtectedCodexSessionLaunch } from "../../src/spawn";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";

import {
  createDarwinOfflineAcpFixture,
  createDarwinOfflineWorktree,
} from "./darwin-offline-acp";

const root = process.argv[2];

assert.ok(root && process.send);
const completed = process.argv[3] === "completed";
const git = completed ? await createDarwinOfflineWorktree(root) : null;
const workingDirectory = git?.checkout ?? join(root, "work");
const executable = join(root, "worker");
const gatePath = join(root, "gate");
const workspace = await assertCanonicalDirectoryNoFollow(workingDirectory);
const state = openHostState({ stateDir: join(root, "db") });
const owner = {
  kind: "acp_session",
  commandId: randomUUID(),
  runId: randomUUID(),
  assignmentId: randomUUID(),
  epoch: 1,
  slot: "default",
} as const;
const handle = "ws_" + "a".repeat(32);
const stamp = new Date().toISOString();
const hostSessionId = randomUUID();
const resolved = resolveIsolationPolicy({
  platform: { required: true, workspace: "worktree", network: "none" },
  restrictions: [],
  assignedGrants: {},
  demand: { required: true, workspace: "worktree", network: "none" },
});

assert.ok(resolved.allowed);
const reservation = {
  driver: "darwin_seatbelt",
  executionId: randomUUID(),
  owner,
  workspace: { handle, generation: 1 },
  physical: { key: workspaceIsolationKey(workspace.realPath), generation: 1 },
  requestDigest: "a".repeat(64),
  policyDigest: resolved.policyDigest,
  capabilityDigest: "c".repeat(64),
  authorityDigest: "d".repeat(64),
  nextRetryAt: stamp,
} satisfies IsolationReservation;

state.setFence(owner.runId, owner.assignmentId, owner.epoch);
state.insertWorkspace({
  id: handle,
  runId: owner.runId,
  projectSlug: "fixture",
  kind: git ? "git_worktree" : "directory",
  path: workingDirectory,
  realPath: workspace.realPath,
  runDir: workingDirectory,
  fileRoots: { workspace },
  repoPath: git?.repo ?? null,
  adoptedAt: stamp,
  releasedAt: null,
  contextMounts: null,
});
const companion = completed
  ? undefined
  : {
      parentExecutionId: reservation.executionId,
      executionId: randomUUID(),
      authorityDigest: reservation.authorityDigest,
      hostSessionId,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    };

state.putReceipt(
  {
    commandId: owner.commandId,
    kind: "session.create",
    runId: owner.runId,
    assignmentId: owner.assignmentId,
    epoch: owner.epoch,
    hostKey: state.hostKey,
    hostSessionId: null,
    eventId: null,
    requestDigest: reservation.requestDigest,
    requestVersion: 2,
    requestSchema: "maister.command.request.v2",
    phase: "accepted",
    httpStatus: 202,
    body: {},
    receivedAt: stamp,
    completedAt: null,
  },
  { kind: "producer", outputBindingCount: 0 },
  reservation,
  companion,
);
const durable = createDurableDarwinScopeOwner(state, {
  reservation,
  workspace,
  hostSessionId,
  async assertCurrent() {},
});
const signal = new AbortController().signal;
const message = {
  executionId: reservation.executionId,
  supervisorBootId: state.bootId,
  runId: owner.runId,
  hostSessionId,
};

if (git) {
  const parentPath = join(root, "home");

  await mkdir(parentPath, { mode: 0o700 });
  const parent = await assertCanonicalDirectoryNoFollow(parentPath);
  const fixture = await createDarwinOfflineAcpFixture(root);

  state.recordWorkspaceInput(handle, 1, "e".repeat(64), "ownWorktree");
  state.recordWorkspaceMaterialization(handle, 1, "f".repeat(64));
  const intent = parseIsolationIntent({
    version: 1,
    owner: {
      kind: owner.kind,
      commandId: owner.commandId,
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      assignmentEpoch: owner.epoch,
      slot: "default",
    },
    target: {
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
      capabilityDigest: reservation.capabilityDigest,
      workspace: { id: handle, generation: 1 },
    },
    authorityDigest: reservation.authorityDigest,
    policyDigest: reservation.policyDigest,
    policy: resolved.policy,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  });
  const request = {
    executionWorkspaceId: handle,
    stepId: "fixture",
    executor: { agent: "codex", model: "fixture" },
    runner: {
      version: 1,
      runnerId: "fixture",
      adapter: "codex",
      capabilityAgent: "codex",
      model: "fixture",
      provider: { kind: "openai" },
      permissionPolicy: "default",
    },
  } as const;
  const selection = await resolveProtectedSessionHome(state, {
    intent,
    request,
    homeParent: parent,
    approvedAdapterEnvironment: {},
  });

  assert.equal(selection.kind, "fresh");
  const launch = await prepareProtectedCodexSessionLaunch(
    {
      request,
      workspace: {
        executionWorkspaceId: handle,
        runId: owner.runId,
        projectSlug: "fixture",
        cwd: workingDirectory,
        repoPath: git.repo,
        runDir: workingDirectory,
        logPath: join(root, "output.log"),
        ownershipKind: "host_owned",
      },
      createdBy: {
        commandId: owner.commandId,
        assignmentId: owner.assignmentId,
        assignmentEpoch: owner.epoch,
      },
      logger: pino({ level: "silent" }),
    },
    {
      intent,
      workspaceGeneration: 1,
      approvedAdapterEnvironment: {},
      home: selection,
    },
  );

  await retainProtectedSessionHome(state, { intent, launch, selection });
  const transport = await fixture.start({
    owner: durable,
    intent,
    launch,
    signal,
  });

  transport.stderr.resume();
  const connection = connectAcpClient(
    acp.ndJsonStream(
      Writable.toWeb(transport.io),
      Readable.toWeb(transport.io) as ReadableStream<Uint8Array>,
    ),
  );
  const initialized = await connection.initialize({
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: clientCapabilitiesForAdapter("codex"),
  });

  assert.equal(initialized.agentInfo?.name, "maister-offline-acp");
  const { sessionId: acpSessionId } = await connection.newSession({
    cwd: workingDirectory,
    mcpServers: [],
  });
  const isolationApplied: IsolationApplied = {
    version: 1,
    executionId: reservation.executionId,
    hostSessionId,
    driver: "darwin_seatbelt",
    class: "isolated",
    owner: intent.owner,
    target: intent.target,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    appliedAt: new Date().toISOString(),
  };
  const accepted = state.getReceipt(owner.commandId);

  assert.ok(accepted?.phase === "accepted");
  state.putReceiptWithRuntimeEvent(
    {
      ...accepted,
      phase: "completed",
      httpStatus: 201,
      completedAt: isolationApplied.appliedAt,
      body: {
        sessionId: hostSessionId,
        acpSessionId,
        steeringSupported: false,
        isolationApplied,
      },
    },
    {
      draft: {
        runId: owner.runId,
        assignmentId: owner.assignmentId,
        assignmentEpoch: owner.epoch,
        hostSessionId,
        eventType: "session.created",
        occurredAt: isolationApplied.appliedAt,
        payload: {
          createdByCommandId: owner.commandId,
          adapter: "codex",
          sessionName: "default",
          acpSessionId,
          steeringSupported: false,
          isolationApplied,
        },
      },
    },
    undefined,
    {
      executionId: reservation.executionId,
      capabilityDigest: reservation.capabilityDigest,
      policyDigest: reservation.policyDigest,
      requestDigest: reservation.requestDigest,
      appliedDigest: workspaceEvidenceDigest(isolationApplied),
    },
  );

  // The controller dies after durable application and before an external caller observes the ACK.
  process.send({
    ...message,
    workerPid: transport.registration.workerPid,
    descendantPid: null,
  });
} else {
  const profile = await prepareSeatbeltProfile({
    executables: [executable],
    readFiles: [],
    readOnlyRoots: [],
    writableRoots: [],
  });
  const profilePath = join(root, "scope.sb");

  await writeFile(profilePath, profile.source, { flag: "wx", mode: 0o600 });
  const gatePeerVerifier = await captureDarwinExecutableIdentity(
    join(root, "verifier"),
  );
  const launch = {
    fixtureRoot: root,
    workingDirectory,
    executable,
    gatePath,
    profilePath,
    profileSha256: profile.sha256,
    executableIdentity: await captureDarwinExecutableIdentity(executable),
    gateIdentity: await captureDarwinExecutableIdentity(gatePath),
    gatePeerVerifier,
    args: ["hold"],
    timeoutMs: 15_000,
    mode: { kind: "developer" } as const,
    signal,
  };

  assert.ok(companion);
  const probe = await startOwnedDarwinIsolationProbe({
    ...launch,
    owner: durable,
  });
  const output = await probe.waitForOutput(/ready [0-9]+ [0-9]+\n/u);
  const matched = /ready ([0-9]+) ([0-9]+)\n/u.exec(output);

  assert.ok(matched && probe.registration);
  // The two jobs have distinct native owners but share one accepted command.
  const child = await startOwnedDarwinIsolationProbe({
    ...launch,
    owner: {
      target: durable.target,
      workspace,
      hostSessionId,
      reservation: { ...reservation, executionId: companion.executionId },
      async registerScope({ registration, workerPid }) {
        state.isolationMcpFacades.register({
          parentExecutionId: reservation.executionId,
          executionId: companion.executionId,
          authorityDigest: reservation.authorityDigest,
          witness: registration.witness,
          workerPid,
        });
      },
      assertCurrent: durable.assertCurrent,
      assertReleaseAuthority() {
        durable.assertReleaseAuthority?.();
        const row = state.isolationMcpFacades.get(reservation.executionId);

        assert.equal(row?.phase, "registered");
        assert.equal(row?.execution_id, companion.executionId);
      },
    },
  });

  await child.waitForOutput(/ready [0-9]+ [0-9]+\n/u);
  process.send({
    ...message,
    workerPid: Number(matched[1]),
    descendantPid: Number(matched[2]),
  });
}
