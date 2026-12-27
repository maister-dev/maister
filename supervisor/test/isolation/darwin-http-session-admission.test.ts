import type { IsolationCapability } from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { HostState } from "../../src/host-state";
import type { OfflineIsolationDriver } from "../../src/offline-session-launch";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import Fastify, {
  type FastifyInstance,
  type LightMyRequestResponse,
} from "fastify";
import pino from "pino";

import {
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../../runtime/execution-host-address";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity";
import { openHostState, workspaceProjectBindingDigest } from "../../src/host-state";
import { registerRoutes } from "../../src/http-api";
import { SessionRegistry } from "../../src/registry";
import { registerProjectRunnerCheck } from "../../src/runner-smoke-engine";
import { UnstartedSessionProcessError } from "../../src/session-create-outcome";
import { SupervisorError } from "../../src/types";
import { registerWorkloadProjectBindings } from "../../src/workload-project-bindings";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import {
  envelope,
  fixtureSupervisorRelease,
  waitFor,
} from "../../src/__tests__/_fixtures/boot-host";

const silentLogger = pino({ level: "silent" });

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeCapability(
  state: HostState,
  buildId: string,
  profiles: IsolationCapability["profiles"],
): IsolationCapability {
  return {
    version: 1,
    hostKey: state.hostKey,
    storeId: state.storeId,
    bootId: state.bootId,
    build: buildId,
    os: "darwin",
    osVersion: "26.2",
    arch: "arm64",
    driver: "darwin_seatbelt",
    driverVersion: "fixture",
    profiles,
  };
}

test("POST /sessions admits omitted sessionName, allowlist egress, HTTPS MCP, Flow platform_mcp, and company MCP on Darwin", async (t) => {
  assert.equal(
    process.platform,
    "darwin",
    "Darwin HTTP session admission suite requires macOS",
  );
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "d-http-")),
  );
  const state = openHostState({ stateDir: join(root, "db") });
  let app: FastifyInstance | null = null;

  t.after(async () => {
    await app?.close().catch(() => {});
    state.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  const homeDir = join(root, "homes");
  const wsDir = join(root, "ws");
  const shimPath = join(root, "shim.cjs");

  await mkdir(homeDir, { mode: 0o700 });
  await mkdir(wsDir, { mode: 0o700 });
  await writeFile(shimPath, "process.exit(0);\n", { mode: 0o700 });
  const homeParent = await assertCanonicalDirectoryNoFollow(homeDir);
  const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
  const nodeIdentity = await captureDarwinExecutableIdentity(process.execPath);
  const shimIdentity = await captureDarwinExecutableIdentity(shimPath);
  const release = await fixtureSupervisorRelease(root);
  const capability = makeCapability(state, release.buildId, [
    {
      workloadClass: "acp_session",
      workspace: "worktree",
      network: "allowlist",
      hardLimits: [],
      projectRunMcp: true,
    },
    {
      workloadClass: "acp_session",
      workspace: "worktree",
      network: "none",
      hardLimits: [],
      projectRunMcp: true,
    },
    {
      workloadClass: "acp_session",
      workspace: "none",
      network: "none",
      hardLimits: [],
      projectRunMcp: true,
    },
  ]);
  const capDigest = isolationCapabilityDigest(capability);
  const webOrigin = "https://web.example.invalid";

  state.applyProjectBinding({
    kind: "install",
    projectId: "fixture",
    repositoryId: "fixture",
    sourceRevision: "1",
    revision: "1",
    digest: "a".repeat(64),
    locator: "https://git.example.invalid/team/fixture.git",
    ref: "refs/heads/main",
  });
  state.applyCompanyBinding({
    action: "install",
    companyId: "company-1",
    grantRevision: 1,
    bindingDigest: "a".repeat(64),
  });

  const materializeEmpty = async (
    targetApp: FastifyInstance,
    owner: {
      kind: "assignment";
      hostKey: string;
      runId: string;
      assignmentId: string;
      assignmentEpoch: number;
    },
    handle: string,
    prepMode: "ownWorktree" | "emptyDirectory",
  ) => {
    const inputDigest = "a".repeat(64);
    const content = JSON.stringify({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [],
    });
    const sha256 = sha256Hex(content);
    const objectId = randomUUID();

    state.recordWorkspaceInput(handle, 1, inputDigest, prepMode);
    if (prepMode === "ownWorktree") {
      const binding = state.getActiveProjectBinding("fixture");

      if (binding) {
        state.putReceipt(
          {
            commandId: randomUUID(),
            runId: owner.runId,
            assignmentId: owner.assignmentId,
            epoch: owner.assignmentEpoch,
            kind: "workspace.prepare",
            hostKey: owner.hostKey,
            hostSessionId: null,
            requestDigest: sha256Hex("prep-" + handle),
            eventId: null,
            phase: "completed",
            httpStatus: 200,
            body: {
              projectBindingDigest: workspaceProjectBindingDigest(
                "fixture",
                binding,
              ),
              result: {
                inputDigest,
                workspace: {
                  handle,
                  generation: 1,
                  mode: prepMode,
                  observedCommit: "a".repeat(40),
                },
              },
            },
            receivedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          },
          { kind: "new_work" },
        );
      }
    }
    const reserve = await targetApp.inject({
      method: "POST",
      url: "/runtime-objects",
      headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey },
      payload: envelope("runtime_object.reserve", owner, {
        objectId,
        kind: "capability_profile",
        logicalName: "workspace-inputs.json",
        mimeType: "application/json",
        sizeBytes: Buffer.byteLength(content),
        sha256,
        generation: 1,
        retentionClass: "run",
      }),
    });

    assert.equal(reserve.statusCode, 201);
    const upload = await targetApp.inject({
      method: "PUT",
      url: `/runtime-objects/${objectId}/content`,
      headers: {
        [EXECUTION_HOST_KEY_HEADER]: owner.hostKey,
        "content-type": "application/octet-stream",
        "content-length": String(Buffer.byteLength(content)),
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        "x-maister-command-id": randomUUID(),
        "x-maister-command-issued-at": new Date().toISOString(),
        "x-maister-assignment-id": owner.assignmentId,
        "x-maister-assignment-epoch": String(owner.assignmentEpoch),
        "x-maister-object-generation": "1",
        "x-maister-sha256": sha256,
      },
      payload: Buffer.from(content, "utf8"),
    });

    assert.equal(upload.statusCode, 200);
    const matCommandId = randomUUID();
    const mat = await targetApp.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/materialization`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: matCommandId,
          kind: "workspace.materialize",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          generation: 1,
          manifestDigest: sha256,
          objects: [{ objectId, sha256 }],
        },
      },
    });

    assert.equal(mat.statusCode, 202);
    await waitFor(() => {
      const r = state.getReceipt(matCommandId);

      return r?.phase === "completed" || r?.phase === "rejected";
    });
    assert.equal(state.getReceipt(matCommandId)?.phase, "completed");
  };

  const startedSlots: string[] = [];
  const offlineIsolation: OfflineIsolationDriver = {
    homeParent,
    assertRunnerReady() {},
    egress: {
      serviceIds: ["svc-https"],
      destinationIds: ["dest-1"],
      allowedHttpMcpOrigins: ["https://mcp.example.invalid"],
      async open() {
        throw new UnstartedSessionProcessError(
          new SupervisorError("PRECONDITION", "admitted-into-driver"),
        );
      },
    },
    mcp: {
      webOrigin,
      privateRoot: homeParent,
      shim: shimIdentity,
      node: nodeIdentity,
      verifier: nodeIdentity,
      installedFacade: { command: nodeIdentity.path, entry: shimPath },
      startFacade() {
        return async () => {
          throw new UnstartedSessionProcessError(
            new SupervisorError("PRECONDITION", "admitted-into-driver"),
          );
        };
      },
    },
    async start(input) {
      startedSlots.push(
        input.intent.owner.kind === "acp_session"
          ? input.intent.owner.slot
          : "default",
      );
      const facadeRow = state.isolationMcpFacades.get(
        input.owner.reservation.executionId,
      );

      if (facadeRow) {
        state.isolationMcpFacades.retire({
          parentExecutionId: facadeRow.parent_execution_id,
          executionId: facadeRow.execution_id,
          authorityDigest: facadeRow.authority_digest,
          kind: "no_start",
          retirementDigest: workspaceEvidenceDigest({
            protocol: "darwin-facade-no-start.v1",
            executionId: facadeRow.execution_id,
          }),
        });
      }
      state.isolation.retire({
        executionId: input.owner.reservation.executionId,
        capabilityDigest: input.owner.reservation.capabilityDigest,
        policyDigest: input.owner.reservation.policyDigest,
        requestDigest: input.owner.reservation.requestDigest,
        kind: "no_start",
        retirementDigest: workspaceEvidenceDigest({
          protocol: "darwin-scope-no-start.v1",
          executionId: input.owner.reservation.executionId,
        }),
      });
      throw new UnstartedSessionProcessError(
        new SupervisorError("PRECONDITION", "admitted-into-driver"),
      );
    },
  };

  app = Fastify({ logger: false });
  const registry = new SessionRegistry(silentLogger);
  const runnerChecks = registerProjectRunnerCheck(app, state, root);
  const workspaceSources = registerWorkloadProjectBindings(
    app,
    state,
    runnerChecks.approved,
    root,
  );

  registerRoutes({
    app,
    registry,
    logger: silentLogger,
    runtimeRoot: root,
    workspaceRoots: [root],
    workspaceSources,
    companyWorkspaceEnabled: true,
    hostState: state,
    installedRelease: release,
    verifiedIsolation: () => capability,
    offlineIsolation,
  });

  const cases: Array<{
    name: string;
    policy: EffectiveIsolationPolicy;
    payloadExtra: Record<string, unknown>;
    omitSessionName?: boolean;
    slotName?: string;
    requestSessionName?: string;
    company?: boolean;
    expectAdmitted: boolean;
  }> = [
    {
      name: "omitted sessionName + allowlist egress + HTTPS MCP",
      omitSessionName: true,
      policy: {
        version: 1,
        workspace: "worktree",
        network: "allowlist",
        destinationIds: [],
        serviceIds: ["svc-https"],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: {
        stepId: "step-1",
        mcpServers: [
          {
            transport: "http",
            name: "remote-mcp",
            url: "https://mcp.example.invalid/v1",
          },
        ],
      },
      expectAdmitted: true,
    },
    {
      name: "Flow platform_mcp (flow-node Ask v2)",
      policy: {
        version: 1,
        workspace: "worktree",
        network: "allowlist",
        destinationIds: ["dest-1"],
        serviceIds: [],
        toolIds: [],
        mcpIds: ["maister"],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: {
        stepId: "step-1",
        nodeAttemptId: randomUUID(),
        mcpServers: [
          {
            transport: "stdio",
            name: "maister",
            platformOrigin: "maister_facade",
            env: {
              MAISTER_API_BASE_URL: webOrigin,
              MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
              MAISTER_MCP_TOOLSET: "flow-node",
              MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
              MAISTER_SCOPED_ASK_VERSION: "2",
            },
          },
        ],
      },
      expectAdmitted: true,
    },
    {
      name: "company MCP (workspace=none, operational, readOnlySession)",
      company: true,
      policy: {
        version: 1,
        workspace: "none",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: ["maister"],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: {
        stepId: "agent",
        agentKind: "operational",
        readOnlySession: true,
        mcpServers: [
          {
            transport: "stdio",
            name: "maister",
            platformOrigin: "maister_facade",
            env: {
              MAISTER_API_BASE_URL: webOrigin,
              MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
              MAISTER_MCP_TOOLSET: "company",
            },
          },
        ],
      },
      expectAdmitted: true,
    },
    {
      name: "company MCP rejected when readOnlySession is missing",
      company: true,
      policy: {
        version: 1,
        workspace: "none",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: ["maister"],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: {
        stepId: "agent",
        agentKind: "operational",
        mcpServers: [
          {
            transport: "stdio",
            name: "maister",
            platformOrigin: "maister_facade",
            env: {
              MAISTER_API_BASE_URL: webOrigin,
              MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
              MAISTER_MCP_TOOLSET: "company",
            },
          },
        ],
      },
      expectAdmitted: false,
    },
    {
      name: "R2-10 bound package Flow Ask slot admitted",
      slotName: "bound-" + "a".repeat(32),
      requestSessionName: "bound-" + "a".repeat(32),
      policy: {
        version: 1,
        workspace: "worktree",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: ["maister"],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: {
        stepId: "ask_human",
        nodeAttemptId: randomUUID(),
        mcpServers: [
          {
            transport: "stdio",
            name: "maister",
            platformOrigin: "maister_facade",
            env: {
              MAISTER_API_BASE_URL: webOrigin,
              MAISTER_PROJECT_TOKEN: "mai_" + "b".repeat(43),
              MAISTER_MCP_TOOLSET: "flow-node",
              MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
              MAISTER_SCOPED_ASK_VERSION: "2",
            },
          },
        ],
      },
      expectAdmitted: true,
    },
    {
      name: "R2-10 arbitrary non-bound slot refused",
      slotName: "custom-slot",
      requestSessionName: "custom-slot",
      policy: {
        version: 1,
        workspace: "worktree",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: { stepId: "ask_human" },
      expectAdmitted: false,
    },
    {
      name: "R2-10 mismatched bound slot vs default sessionName refused",
      slotName: "bound-" + "a".repeat(32),
      requestSessionName: "default",
      policy: {
        version: 1,
        workspace: "worktree",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 30_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1_000,
          processes: 16,
        },
      },
      payloadExtra: { stepId: "ask_human" },
      expectAdmitted: false,
    },
  ];

  for (const tc of cases) {
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const commandId = randomUUID();
    const handle = `ws_${randomUUID().replaceAll("-", "")}`;

    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: handle,
      runId,
      projectSlug: tc.company ? "_company" : "fixture",
      ...(tc.company ? { companyId: "company-1" } : {}),
      kind: tc.policy.workspace === "none" ? "directory" : "git_worktree",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: tc.policy.workspace === "none" ? null : wsRoot.realPath,
      runDir: root,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });
    await materializeEmpty(
      app,
      {
        kind: "assignment",
        hostKey: state.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: 1,
      },
      handle,
      tc.policy.workspace === "none" ? "emptyDirectory" : "ownWorktree",
    );

    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        assignmentEpoch: 1,
        slot: tc.slotName ?? "default",
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: capDigest,
        workspace: { id: handle, generation: 1 },
      },
      policy: tc.policy,
      policyDigest: isolationPolicyDigest(tc.policy),
      authorityDigest: "b".repeat(64),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const body = envelope(
      "session.create",
      {
        hostKey: state.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: 1,
      },
      {
        executionWorkspaceId: handle,
        ...(tc.omitSessionName
          ? {}
          : { sessionName: tc.requestSessionName ?? "default" }),
        executor: { agent: "codex", model: "fixture" },
        runner: {
          version: 1,
          runnerId: "codex-default",
          adapter: "codex",
          capabilityAgent: "codex",
          model: "fixture",
          provider: { kind: "openai" },
          permissionPolicy: "default",
        },
        isolationIntent: intent,
        ...tc.payloadExtra,
      },
      commandId,
    );
    const beforeStarts = startedSlots.length;
    const res: LightMyRequestResponse = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: {
        [EXECUTION_HOST_KEY_HEADER]: state.hostKey,
        [WORKLOAD_WEB_ORIGIN_HEADER]: webOrigin,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 409, `${tc.name}: ${res.body}`);
    const parsedBody = res.json() as { details?: { reason?: string } };

    if (tc.expectAdmitted) {
      assert.notEqual(
        parsedBody.details?.reason,
        "isolation_unavailable",
        `${tc.name}: ${res.body}`,
      );
      if (!tc.policy.serviceIds.length && !tc.policy.destinationIds.length) {
        assert.equal(startedSlots.length, beforeStarts + 1, tc.name);
      }
    } else {
      assert.equal(
        parsedBody.details?.reason,
        "isolation_unavailable",
        `${tc.name}: ${res.body}`,
      );
      assert.equal(startedSlots.length, beforeStarts, tc.name);
    }
  }
});
