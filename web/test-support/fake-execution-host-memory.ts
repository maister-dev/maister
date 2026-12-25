import type { FakeExecutionHost } from "./fake-execution-host";
import type { ExecutionAssignment, ExecutionHost } from "@/lib/db/schema";
import type {
  CommandKind,
  ExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import type { PromptResult } from "@/lib/supervisor-client";

import { randomUUID } from "node:crypto";

import { MaisterError } from "@/lib/errors";
import { isReadoptableWorkspaceError } from "@/lib/execution-host/adoption";
import {
  type BoundClient,
  type ExecutionHosts,
  type HostAdminClient,
} from "@/lib/execution-host/client";
import { buildEnvelope } from "@/lib/execution-host/ledger";
import {
  asExecutionWorkspaceId,
  asHostSessionId,
} from "@/lib/execution-host/types";

// ---------------------------------------------------------------------------
// DB-less doubles for unit-level driver tests (runner-agent, hooks): a
// `BoundClient` whose commands go straight to the fake transport with a
// synthesized fence — no ledger, no database. Integration tests bind through
// `createExecutionHosts({ db, transport })` instead.
// ---------------------------------------------------------------------------

export function memoryHost(
  fake: FakeExecutionHost,
  id = "host-fake",
): ExecutionHost {
  const now = new Date(0);

  return {
    id,
    hostKey: fake.identity.hostKey,
    kind: "local_direct",
    displayName: "fake host",
    transport: { kind: "local_direct" },
    capabilities: {
      protocolVersion: 1,
      supervisorVersion: "fake",
      adapters: [],
    },
    readiness: "ready",
    readinessReason: null,
    lastBootId: fake.identity.bootId,
    lastSeenAt: now,
    registeredAt: now,
    updatedAt: now,
    retiredAt: null,
  };
}

export function memoryAssignment(input: {
  runId: string;
  id?: string;
  epoch?: number;
  hostId?: string;
  executionWorkspaceId?: string | null;
}): ExecutionAssignment {
  const now = new Date(0);

  return {
    id: input.id ?? randomUUID(),
    runId: input.runId,
    executionHostId: input.hostId ?? "host-fake",
    epoch: input.epoch ?? 1,
    state: "active",
    placementReason: "launch",
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    workspaceAdoptedAt: null,
    leaseExpiresAt: null,
    supersededById: null,
    releasedReason: null,
    addressedStopRequestedAt: null,
    addressedStopRequestedBy: null,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
  };
}

export function memoryBoundClient(args: {
  fake: FakeExecutionHost;
  runId: string;
  assignment?: ExecutionAssignment;
  host?: ExecutionHost;
  projectSlug?: string;
  workspacePath?: string;
}): BoundClient {
  const { fake } = args;
  const host = args.host ?? memoryHost(fake);
  let current =
    args.assignment ?? memoryAssignment({ runId: args.runId, hostId: host.id });
  const envelope = <TPayload>(kind: CommandKind, payload: TPayload) =>
    buildEnvelope({
      commandId: randomUUID(),
      kind,
      hostKey: host.hostKey,
      assignmentId: current.id,
      assignmentEpoch: current.epoch,
      runId: current.runId,
      payload,
    });
  const promptCompletions = new Map<string, Promise<PromptResult>>();
  const adopt = async () => {
    const result = await fake.transport.adoptWorkspace(
      envelope("workspace.adopt", {
        runId: current.runId,
        projectSlug: args.projectSlug ?? "fake",
        kind: "directory" as const,
        path: args.workspacePath ?? `/tmp/fake/${current.runId}`,
      }),
    );

    current = {
      ...current,
      executionWorkspaceId: result.executionWorkspaceId,
      workspaceAdoptedAt: new Date(),
    };

    return result;
  };
  const client: BoundClient = {
    get assignment() {
      return current;
    },
    host,
    adoptWorkspace: (spec) =>
      fake.transport.adoptWorkspace(envelope("workspace.adopt", spec)),
    async ensureWorkspace(opts) {
      if (!opts?.force && current.executionWorkspaceId) {
        return asExecutionWorkspaceId(current.executionWorkspaceId);
      }

      return (await adopt()).executionWorkspaceId;
    },
    releaseWorkspace: (id) =>
      fake.transport.releaseWorkspace(id, envelope("workspace.release", {})),
    async registerWaitWorkspaceHead(waitId) {
      const id = await client.ensureWorkspace();

      return fake.transport.observeWaitWorkspaceHead(
        id,
        envelope("workspace.observe_head", {
          waitId,
          workspaceGeneration: current.epoch,
          register: true,
        }),
      );
    },
    async workspacePublication(request) {
      const id = await client.ensureWorkspace();

      return fake.transport.workspacePublication(
        id,
        envelope("workspace.publication", request),
      );
    },
    async observeWaitWorkspaceHead(waitId) {
      if (!current.executionWorkspaceId)
        throw new MaisterError(
          "PRECONDITION",
          "Missing fake execution workspace",
        );

      return fake.transport.observeWaitWorkspaceHead(
        current.executionWorkspaceId,
        envelope("workspace.observe_head", {
          waitId,
          workspaceGeneration: current.epoch,
        }),
      );
    },
    async createSession(payload, opts) {
      const sessionName = opts?.sessionName ?? payload.sessionName ?? "default";
      const attempt = async (executionWorkspaceId: ExecutionWorkspaceId) => {
        const result = await fake.transport.createSession(
          envelope("session.create", {
            ...payload,
            sessionName,
            executionWorkspaceId,
          }),
        );

        return { ...result, hostSessionId: asHostSessionId(result.sessionId) };
      };

      try {
        return await attempt(await client.ensureWorkspace());
      } catch (err) {
        // X-EH-11/X-EH-12: like the real client, re-adopt ONCE.
        if (!isReadoptableWorkspaceError(err)) throw err;

        return attempt(await client.ensureWorkspace({ force: true }));
      }
    },
    async createOwnedSession() {
      throw new MaisterError(
        "PRECONDITION",
        "durable create recovery requires the Postgres-backed execution client",
      );
    },
    async prompt(sessionId, input, opts) {
      const env = envelope("session.prompt", input);
      const completion = fake.transport.sendPrompt(sessionId, env, {
        signal: opts?.signal,
      });

      promptCompletions.set(env.command.id, completion);

      return {
        commandId: env.command.id,
      };
    },
    async waitForPrompt(handle) {
      const completion = promptCompletions.get(handle.commandId);

      if (!completion) {
        throw new MaisterError(
          "PRECONDITION",
          "prompt command is not available",
          {
            details: {
              reason: "prompt_command_missing",
              commandId: handle.commandId,
            },
          },
        );
      }

      return completion;
    },
    // The memory client keeps no owner ledger, so every settled turn is
    // "applied" at once and this never yields the real client's `null`
    // (pending application). That branch is covered against a stub client in
    // lib/flows/graph/__tests__/consensus-application-wait.test.ts.
    waitForPromptOwnerApplication: (handle) => client.waitForPrompt(handle),
    deliverInput: (sessionId, payload) =>
      fake.transport.deliverInput(
        sessionId,
        envelope("session.input", payload),
      ),
    async prepareInput(_tx, sessionId, payload) {
      const env = envelope("session.input", payload);

      return {
        commandId: env.command.id,
        payload,
        deliver: async (opts) => {
          const result = await fake.transport.deliverInput(sessionId, env);

          await opts?.onAck?.(null as never, result);

          return result;
        },
      };
    },
    async reattachPermissionInput() {
      throw new MaisterError(
        "PRECONDITION",
        "durable permission replay requires the Postgres-backed test client",
      );
    },
    // A steer's outcome is settled in its ledger transaction (ADR-182); this
    // client has no ledger to settle it in.
    async prepareSteer() {
      throw new MaisterError(
        "PRECONDITION",
        "durable steering requires the Postgres-backed test client",
      );
    },
    async sessionsForRun() {
      return fake.transport.listSessionsForRun(current.runId);
    },
    cancelPrompt: (sessionId) =>
      fake.transport.cancelPrompt(sessionId, envelope("session.cancel", {})),
    prepareQuestionCheckpoint: async () => {
      throw new Error(
        "Durable question checkpoints require the DB-backed fake execution host",
      );
    },
    checkpoint: (sessionId) =>
      fake.transport.checkpointSession(
        sessionId,
        envelope("session.checkpoint", {}),
      ),
    deleteSession: (sessionId) =>
      fake.transport.deleteSession(sessionId, envelope("session.delete", {})),
    reserveRuntimeObject: (payload) =>
      fake.transport.reserveRuntimeObject(
        envelope("runtime_object.reserve", payload),
      ),
    uploadRuntimeObject: (input) =>
      fake.transport.uploadRuntimeObject({
        objectId: input.objectId,
        envelope: envelope("runtime_object.upload", {
          generation: input.generation,
          sizeBytes: input.bytes?.byteLength ?? input.sizeBytes ?? 0,
          sha256: input.sha256,
        }),
        ...(input.bytes ? { bytes: input.bytes } : {}),
        ...(input.readWindow ? { readWindow: input.readWindow } : {}),
      }),
    deleteRuntimeObject: (input) =>
      fake.transport.deleteRuntimeObject(
        input.objectId,
        envelope("runtime_object.delete", { generation: input.generation }),
      ),
  };

  return client;
}

export function memoryAdminClient(fake: FakeExecutionHost): HostAdminClient {
  return {
    health: (opts) => fake.transport.health(opts),
    diagnostics: (opts) => fake.transport.diagnostics(opts),
    checkEnvRefs: (names, opts) => fake.transport.checkEnvRefs(names, opts),
    platformStatus: (opts) => fake.transport.platformStatus(opts),
    resolveModelSuggestions: (draft, opts) =>
      fake.transport.resolveModelSuggestions(draft, opts),
    probeMcp: (req) => fake.transport.probeMcp(req),
    listSessions: () => fake.transport.listSessions(),
    listSessionsForRun: (runId) => fake.transport.listSessionsForRun(runId),
    streamSession: (sessionId, opts) =>
      fake.transport.streamSession(sessionId, opts),
    getCommandReceipt: (id) => fake.transport.getCommandReceipt(id),
    retireCommand: (id, proof) => fake.transport.retireCommand(id, proof),
    getWorkspace: (id) => fake.transport.getWorkspace(id),
  };
}

// A DB-less `ExecutionHosts` over the fake: every run binds a memory client
// (synthesized fence, no ledger) — for dep-injected unit suites that never
// touch Postgres (workbench lifecycle). One assignment per run, like the
// run's ACTIVE assignment: a second `forRun` of the same run binds the same
// generation instead of minting a competing one the fence would refuse.
export function memoryExecutionHosts(fake: FakeExecutionHost): ExecutionHosts {
  const host = memoryHost(fake);
  const assignments = new Map<string, ExecutionAssignment>();
  const admin = memoryAdminClient(fake);
  const forRun = async (runId: string) => {
    let assignment = assignments.get(runId);

    if (!assignment) {
      assignment = memoryAssignment({ runId, hostId: host.id });
      assignments.set(runId, assignment);
    }

    return memoryBoundClient({ fake, runId, assignment, host });
  };
  const forAssignment = async (
    assignment: ExecutionAssignment | { id: string },
  ) =>
    memoryBoundClient({
      fake,
      runId: (assignment as ExecutionAssignment).runId ?? "run-memory",
      assignment: assignment as ExecutionAssignment,
      host,
    });

  return {
    transport: fake.transport,
    forAssignment,
    forRun,
    async executionFor(runId, opts) {
      const client = opts?.assignmentId
        ? await forAssignment({ id: opts.assignmentId })
        : await forRun(runId);

      return { client, admin };
    },
    inventoryForRun: (runId) => admin.listSessionsForRun(runId),
    local: () => admin,
  };
}
