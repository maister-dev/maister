import type { DarwinOwnedSessionTransport } from "../../src/session-process-transport";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";

import * as acp from "@agentclientprotocol/sdk/unstable";
import pino from "pino";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { connectAcpClient } from "../../src/acp-connection";
import { clientCapabilitiesForAdapter } from "../../src/adapter-registry";
import { openHostState } from "../../src/host-state";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge";
import {
  workspaceIsolationKey,
  type IsolationReservation,
} from "../../src/isolation-store";
import { prepareProtectedCodexSessionLaunch } from "../../src/spawn";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import {
  createDarwinOfflineAcpFixture,
  createDarwinOfflineWorktree,
  offlineEdit,
  offlineEditPath,
} from "../fixtures/darwin-offline-acp";

const logger = pino({ level: "silent" });

test(
  "native offline ACP edits only the assigned Darwin worktree and retires its durable owner",
  { timeout: 20_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(await mkdtemp("/tmp/ms-acp."));
    const privateRoot = join(root, "private");
    const state = openHostState({ stateDir: join(root, "db") });
    const loopback = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    let connections = 0;
    let transport: DarwinOwnedSessionTransport | undefined;

    try {
      const [{ repo, checkout, diff }, fixture] = await Promise.all([
        createDarwinOfflineWorktree(root),
        createDarwinOfflineAcpFixture(root),
        mkdir(privateRoot, { mode: 0o700 }),
      ]);
      const [workspace, parent] = await Promise.all([
        assertCanonicalDirectoryNoFollow(checkout),
        assertCanonicalDirectoryNoFollow(privateRoot),
      ]);
      const resolution = resolveIsolationPolicy({
        platform: { required: true, workspace: "worktree", network: "none" },
        restrictions: [],
        assignedGrants: {},
        demand: { required: true, workspace: "worktree", network: "none" },
      });

      assert.ok(resolution.allowed);
      const owner = {
        kind: "acp_session",
        commandId: randomUUID(),
        runId: randomUUID(),
        assignmentId: randomUUID(),
        epoch: 1,
      } as const;
      const handle = "ws_" + "b".repeat(32);
      const sessionId = randomUUID();
      const stamp = new Date().toISOString();
      const reservation = {
        driver: "darwin_seatbelt",
        executionId: randomUUID(),
        owner,
        workspace: { handle, generation: 1 },
        physical: {
          key: workspaceIsolationKey(workspace.realPath),
          generation: 1,
        },
        capabilityDigest: "a".repeat(64),
        policyDigest: resolution.policyDigest,
        authorityDigest: "b".repeat(64),
        requestDigest: "c".repeat(64),
        nextRetryAt: stamp,
      } satisfies IsolationReservation;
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
          workspace: { id: handle, generation: 1 },
          capabilityDigest: reservation.capabilityDigest,
        },
        authorityDigest: reservation.authorityDigest,
        policy: resolution.policy,
        policyDigest: resolution.policyDigest,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });

      state.setFence(owner.runId, owner.assignmentId, owner.epoch);
      state.insertWorkspace({
        id: handle,
        runId: owner.runId,
        projectSlug: "fixture",
        kind: "directory",
        path: checkout,
        realPath: workspace.realPath,
        runDir: checkout,
        repoPath: checkout,
        adoptedAt: stamp,
        releasedAt: null,
        contextMounts: null,
      });
      state.putReceipt(
        {
          commandId: owner.commandId,
          runId: owner.runId,
          assignmentId: owner.assignmentId,
          epoch: owner.epoch,
          kind: "session.create",
          requestDigest: reservation.requestDigest,
          hostSessionId: null,
          hostKey: state.hostKey,
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: stamp,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        reservation,
      );
      const durable = createDurableDarwinScopeOwner(state, {
        reservation,
        workspace,
        hostSessionId: sessionId,
        async assertCurrent() {
          assert.equal(
            state.isolation.get(reservation.executionId)?.phase,
            "registered",
          );
          assert.equal(
            await readFile(join(checkout, offlineEditPath), "utf8"),
            "original\n",
          );
        },
      });
      const launch = await prepareProtectedCodexSessionLaunch(
        {
          request: {
            stepId: "fixture",
            executionWorkspaceId: handle,
            executor: { agent: "codex", model: "fixture" },
          },
          workspace: {
            executionWorkspaceId: handle,
            runId: owner.runId,
            projectSlug: "fixture",
            cwd: checkout,
            repoPath: checkout,
            runDir: checkout,
            logPath: join(root, "log"),
            ownershipKind: "host_owned",
          },
          createdBy: {
            commandId: owner.commandId,
            assignmentId: owner.assignmentId,
            assignmentEpoch: owner.epoch,
          },
          logger,
        },
        {
          intent,
          workspaceGeneration: 1,
          approvedAdapterEnvironment: {},
          home: {
            kind: "fresh",
            owner: { originCommandId: owner.commandId, parent },
          },
        },
      );
      const gitPointer = await readFile(join(checkout, ".git"), "utf8");

      loopback.listen(0, "127.0.0.1");
      await once(loopback, "listening");
      const address = loopback.address();

      assert.ok(address && typeof address === "object");
      const accepted = once(loopback, "connection");
      const control = createConnection({
        host: address.address,
        port: address.port,
      });

      try {
        await Promise.all([once(control, "connect"), accepted]);
      } finally {
        control.destroy();
      }
      assert.equal(connections, 1);
      transport = await fixture.start({
        owner: durable,
        intent,
        launch,
        signal: t.signal,
        loopbackPort: address.port,
      });
      transport.stderr.resume();
      const updates: string[] = [];
      const connection = connectAcpClient(
        acp.ndJsonStream(
          Writable.toWeb(transport.io),
          Readable.toWeb(transport.io) as ReadableStream<Uint8Array>,
        ),
        {
          async sessionUpdate({ update }) {
            if (
              update.sessionUpdate === "agent_message_chunk" &&
              update.content.type === "text"
            )
              updates.push(update.content.text);
          },
        },
      );

      const initialized = await connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: clientCapabilitiesForAdapter("codex"),
      });

      assert.equal(initialized.agentInfo?.name, "maister-offline-acp");
      const { sessionId: acpSessionId } = await connection.newSession({
        cwd: checkout,
        mcpServers: [],
      });
      const reply = await connection.prompt({
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: "Edit the assigned offline fixture" }],
      });

      assert.equal(reply.stopReason, "end_turn");
      assert.equal(
        await readFile(join(checkout, offlineEditPath), "utf8"),
        offlineEdit,
      );
      assert.deepEqual(updates, ["Offline edit complete"]);
      assert.match(await diff(), /^\+Darwin offline ACP edit$/mu);
      assert.equal(
        await readFile(join(repo, offlineEditPath), "utf8"),
        "original\n",
      );
      assert.equal(
        await readFile(fixture.outsideFile, "utf8"),
        "parent only\n",
      );
      assert.equal(await readFile(join(checkout, ".git"), "utf8"), gitPointer);
      assert.equal(connections, 1);
      const retired = transport.waitForRetirement();
      const { workerPid } = transport.registration;

      transport.stop();
      assert.deepEqual(await retired, { exitCode: 137, signal: null });
      assert.equal(
        state.isolation.get(reservation.executionId)?.phase,
        "retired",
      );
      assert.equal(
        state.sessionProcessesForRun(owner.runId)[0]?.phase,
        "released",
      );
      assert.throws(() => process.kill(workerPid, 0), {
        code: "ESRCH",
      });
    } finally {
      loopback.close();
      try {
        await transport?.dispose();
      } finally {
        state.close();
        if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
          await rm(root, { recursive: true });
      }
    }
  },
);
