import type { CreateSessionPayload } from "../../contracts";

import { readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";

import { eq } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";

import { EXECUTION_HOST_KEY_HEADER } from "../../../../../runtime/execution-host-address";
import { readWssCommand } from "../../../../../runtime/execution-host-control";
import { createExecutionHosts } from "../../client";
import { resetResolverForTests } from "../../resolver";
import { asAssignmentId, asCommandId } from "../../types";
import { claimAddressedRunStop } from "../../workspace-stop";
import { createLocalDirectTransport } from "../local-direct";
import {
  assertAddressedStopBindingsQuiescent,
  assertAddressedStopExecutionQuiescent,
} from "@/lib/agents/execution-quiescence";
import { executionCommands } from "@/lib/db/schema";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  seedOrdinaryOwnedCreate,
  seedOwnedCreate,
} from "@/test-support/owned-offline-agent";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";

const examples = parse(
  readFileSync(
    new URL(
      "../../../../../docs/api/execution-isolation.schema.yaml",
      import.meta.url,
    ),
    "utf8",
  ),
)["x-examples"];
const frame = readWssCommand(examples.protectedCreate.wssCommand);

if (frame.payload.operation !== "createSession")
  throw new Error("Expected a protected session create contract example");

const [wire] = frame.payload.arguments;
const envelope = {
  ...wire,
  command: { ...wire.command, id: asCommandId(wire.command.id) },
  fence: {
    ...wire.fence,
    assignmentId: asAssignmentId(wire.fence.assignmentId),
  },
  // readWssCommand validates create payloads but exposes the generic wire record.
  payload: wire.payload as unknown as CreateSessionPayload,
};
const protectedReply: unknown = examples.protectedCreate.response.body;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();

  if (!address || typeof address === "string")
    throw new Error("Missing HTTP fixture port");

  return `http://127.0.0.1:${address.port}`;
}

function sendInventory(response: ServerResponse): void {
  response
    .writeHead(200, {
      "content-type": "application/json",
      "x-maister-session-ownership-version": "1",
    })
    .end("[]");
}

it.each([
  ["protected", "first delivery", seedOwnedCreate],
  ["protected", "lost reply", seedOwnedCreate],
  ["ordinary", "first delivery", seedOrdinaryOwnedCreate],
  ["ordinary", "lost reply", seedOrdinaryOwnedCreate],
  ["ordinary", "inventory deferred", seedOrdinaryOwnedCreate],
] as const)(
  "IT-ISO-04 fences %s POST when Stop commits at direct inventory (%s)",
  async (mode, scenario, seed) => {
    const resources = new AsyncDisposableStack();

    onTestFinished(() => resources.disposeAsync());
    const database = await startMainPostgresTestDb({
      databaseName: "isolation_direct_inventory_stop",
    });

    resources.defer(() => database.stop());
    await declareCurrentTestDatabaseWriter(database);
    const root = await ownedTempDirectory(resources, "direct-inventory-stop-");

    resources.defer(resetResolverForTests);
    const { db } = database;
    const { fixture, host, bootId, storeId, assignment, owner, payload } =
      await seed(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    let stop: ReturnType<typeof claimAddressedRunStop> | undefined;
    let posts = 0;
    const server = createServer((request, response) => {
      if (
        request.method === "GET" &&
        request.url === `/sessions?runId=${assignment.runId}`
      ) {
        if (scenario === "inventory deferred") {
          response
            .writeHead(200, { "content-type": "application/json" })
            .end("[]");
          return;
        }
        if (scenario === "lost reply" && !posts) return sendInventory(response);
        stop = claimAddressedRunStop(db, assignment.runId, fixture.userId);
        void stop.then(
          () => sendInventory(response),
          () => response.writeHead(500).end(),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/sessions") {
        posts++;
        if (scenario === "lost reply" && posts === 1) {
          response.destroy();
          return;
        }
      }
      response.writeHead(409, { "content-type": "application/json" }).end("{}");
    });

    const url = await listen(resources.use(server));
    const direct = createLocalDirectTransport({
      endpoint: { url, hostKey: host.hostKey },
    });
    const hosts = createExecutionHosts({
      db,
      transport: { ...fake.transport, createSession: direct.createSession },
    });
    const client = await hosts.forAssignment(assignment);
    const create = () => client.createOwnedSession(owner, async () => payload);
    const sessionCreate = eq(executionCommands.kind, "session.create");
    const identity = {
      id: assignment.runId,
      executionAssignmentId: assignment.id,
    };

    if (scenario === "lost reply") {
      await expect(create()).rejects.toMatchObject({
        details: { reason: "session_create_pending" },
      });
      expect(posts).toBe(1);
      const retry = await db
        .update(executionCommands)
        .set({ nextAttemptAt: new Date(0) })
        .where(sessionCreate)
        .returning({ transportState: executionCommands.transportState });

      expect(retry).toEqual([{ transportState: "unknown" }]);
    }
    const [outcome] = await Promise.allSettled([create()]);

    if (scenario === "inventory deferred") {
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { details: { reason: "session_create_pending" } },
      });
      stop = claimAddressedRunStop(db, assignment.runId, fixture.userId);
    }
    expect(await stop).toMatchObject({ alreadyStopped: false });
    expect(posts).toBe(scenario === "lost reply" ? 1 : 0);
    const commands = await db
      .select()
      .from(executionCommands)
      .where(sessionCreate);

    if (scenario === "lost reply") {
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { details: { reason: "session_create_pending" } },
      });
      expect(commands).toMatchObject([
        {
          attempts: 2,
          transportState: "reconciliation_required",
        },
      ]);
      expect(commands[0].lastError).not.toHaveProperty("isolationRetirement");
      await expect(
        assertAddressedStopBindingsQuiescent(db, identity),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      return;
    }
    if (scenario === "first delivery")
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { code: "CONFLICT", details: { reason: "assignment_fenced" } },
      });
    const reason =
      scenario === "inventory deferred"
        ? "addressed_stop_before_session_delivery"
        : "assignment_fenced";

    expect(commands).toMatchObject([
      {
        state: scenario === "inventory deferred" ? "failed" : "fenced",
        attempts: 1,
        transportState: "not_sent",
        lastError: {
          details: { reason, transport: "not_sent", commandId: commands[0].id },
        },
      },
    ]);
    if (mode === "protected")
      expect(commands[0].lastError).toMatchObject({
        isolationRetirement: { reason: "no_start" },
      });
    else {
      expect(commands[0].createIntent).not.toHaveProperty("isolationIntent");
      expect(commands[0].lastError).not.toHaveProperty("isolationRetirement");
    }
    await assertAddressedStopExecutionQuiescent(db, identity, hosts);
    if (mode === "ordinary") {
      await db
        .update(executionCommands)
        .set({
          lastError: {
            ...commands[0].lastError,
            details: { reason, transport: "not_sent", commandId: "unrelated" },
          },
        })
        .where(sessionCreate);
      await expect(
        assertAddressedStopBindingsQuiescent(db, identity),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    }
  },
);

it.each(["local", "addressed"] as const)(
  "IT-EDGE-ISO-16 carries the protected payload and reply over %s direct HTTP",
  async (mode) => {
    const requests: {
      method?: string;
      path?: string;
      hostKey?: string;
      body?: unknown;
    }[] = [];
    const server = createServer(async (request, response) => {
      const raw = await buffer(request);
      const header = request.headers[EXECUTION_HOST_KEY_HEADER];

      requests.push({
        method: request.method,
        path: request.url,
        hostKey: typeof header === "string" ? header : undefined,
        body: raw.length ? JSON.parse(raw.toString()) : undefined,
      });
      if (request.method === "GET") {
        sendInventory(response);
      } else {
        response
          .writeHead(201, { "content-type": "application/json" })
          .end(JSON.stringify(protectedReply));
      }
    });

    const url = await listen(server);
    try {
      const hostKey = mode === "addressed" ? envelope.fence.hostKey : undefined;

      if (mode === "local") vi.stubEnv("MAISTER_SUPERVISOR_URL", url);
      const transport = createLocalDirectTransport(
        hostKey ? { endpoint: { url, hostKey } } : {},
      );

      await expect(transport.createSession(envelope)).resolves.toEqual(
        protectedReply,
      );
      expect(requests).toEqual([
        {
          method: "GET",
          path: `/sessions?runId=${envelope.fence.runId}`,
          hostKey,
          body: undefined,
        },
        { method: "POST", path: "/sessions", hostKey, body: envelope },
      ]);
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
