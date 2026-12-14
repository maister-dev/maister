import type { Server, Socket } from "node:net";
import type { ExecutionHostDescriptor } from "../../../../../../../runtime/execution-host-descriptor";
import type { ExecutionHostHello } from "../../../../../../../runtime/execution-host-hello";
import type { ExecutionHostRead } from "../../../../../../../runtime/execution-host-reads";
import type { SupervisorRelease } from "../../../../../../../supervisor/src/release-manifest";
import type { RuntimeEventWireEnvelope } from "@/lib/execution-host/runtime-events";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionDeliveryHandover } from "../../../../../../../runtime/execution-host-http-proof";

import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

import { canonicalCommandJson } from "../../../../../../../runtime/command-json";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../../../../runtime/execution-host-runner-check";
import { runnerSmokeProfileDigest } from "../../../../../../../runtime/runner-smoke-profile";
import { WORKLOAD_WEB_ORIGIN_HEADER } from "../../../../../../../runtime/execution-host-address";
import {
  currentSessionAuthorization,
  deliveryAuthorization,
  deliveryHandoverProofBytes,
} from "../../../../../../../runtime/execution-host-http-proof";
import { OBJECT_DATA_PROTOCOL } from "../../../../../../../runtime/execution-host-object-transfer";
import { executionHostWssOperations } from "../../../../../../../runtime/execution-host-control";
import { facadeHttpsProbeCapability, facadeProbeHeader } from "../../../../../../../runtime/execution-host-facade-probe";
import { LOCAL_SLOT_CLAIMS_CAPABILITY } from "../../../../../../../runtime/execution-host-slot-claims";
import {
  objectDigest,
  objectEtag,
} from "../../../../../../../runtime/object-integrity";
import {
  executionCommands,
  executionEventStreams,
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHostProjectReadiness,
  executionRuntimeObjects,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { storePromptRequest } from "@/lib/execution-host/command-request";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { selectInteractiveProjectHost } from "@/lib/execution-host/project-placement";
import { redactPayload } from "@/lib/execution-host/redact";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let actorId: string;
const exec = promisify(execFile);
const verifyCooledReturn =
  process.env.MAISTER_VERIFY_STAGE_D_WSS_RETURN === "1";

async function connectorFixtureEntry(): Promise<
  Readonly<{
    argv: string[];
    manifest?: SupervisorRelease;
  }>
> {
  const candidate = process.env.MAISTER_STAGE_D_PACKAGED_SUPERVISOR;
  if (!candidate)
    return {
      argv: [
        "--import",
        import.meta.resolve("tsx"),
        "--use-env-proxy",
        resolve("../supervisor/src/main.ts"),
      ],
    };

  const entry = resolve(candidate);
  const { stdout } = await exec(process.execPath, [entry, "--release-info"], {
    cwd: tmpdir(),
  });
  const manifest: SupervisorRelease = JSON.parse(stdout);
  expect(manifest).toMatchObject({
    release: expect.any(String),
    buildId: expect.any(String),
    revision: expect.stringMatching(/^[a-f0-9]{40}$/u),
    target: `${process.platform}-${process.arch}`,
    backend: { id: "host-process", version: "1" },
  });
  return { argv: ["--use-env-proxy", entry], manifest };
}

async function listenLoopback(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected a loopback TCP listener");
  return address.port;
}

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/auth", () => ({ auth: () => ({ user: { id: actorId } }) }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({ databaseName: "stage_d_invites" });
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

it("pages a scoped execution host inventory and closes its live projection on administrator demotion", async () => {
  const { GET: list } = await import("../../route");
  const { GET: stream } = await import("../../stream/route");
  const { POST: drain } = await import("../../[id]/drain/route");
  const { POST: resume } = await import("../../[id]/resume/route");
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", "stage-d-inventory-fixture-secret");
  const originalActor = randomUUID();
  const otherAdmin = randomUUID();
  actorId = originalActor;
  await database.pool.query(`INSERT INTO users (id,email,role,account_status,must_change_password)
    VALUES ($1,$1||'@test.local','admin','active',false),($2,$2||'@test.local','admin','active',false)`, [originalActor, otherAdmin]);
  const { POST: issue } = await import("../route");
  const priorMaintenance = process.env.MAISTER_UPGRADE_MAINTENANCE;
  vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "1");
  try {
    const paused = await issue(new Request(origin + "/api/admin/execution-hosts/invitations", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ label: "Upgrade intake check", owner: { kind: "instance" } }),
    }));
    expect(paused.status).toBe(409);
    expect(await paused.json()).toMatchObject({ details: { reason: "upgrade_maintenance_fence" } });
    expect((await database.pool.query("SELECT id FROM execution_host_invitations WHERE issued_by_user_id=$1", [originalActor])).rows).toEqual([]);
  } finally {
    vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", priorMaintenance);
  }
  const ids = Array.from({ length: 23 }, () => randomUUID());
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    for (const [index, id] of ids.entries()) {
      await tx.execute(sql`INSERT INTO execution_hosts (id, host_key, display_name, kind, transport, capabilities)
        VALUES (${id}, ${`inventory-${id}`}, ${`Inventory host ${index}`}, 'outbound', '{"kind":"outbound"}',
          '{"supervisorVersion":"old","unknownSecret":"secret fixture"}')`);
      await tx.execute(sql`INSERT INTO execution_host_enrollments (host_id,instance_id,store_id)
        VALUES (${id},'fixture-instance',${randomUUID()})`);
    }
  });
  const root = origin + "/api/admin/execution-hosts";
  const response = await list(new Request(root));
  expect(response.status).toBe(200);
  const first = await response.json();
  expect(first.total).toBe(23);
  expect(first.hosts).toHaveLength(20);
  expect(JSON.stringify(first)).not.toContain("secret fixture");
  const secondPage = `${root}?cursor=${encodeURIComponent(first.nextCursor)}`;
  const second = await (await list(new Request(secondPage))).json();
  expect(new Set([...first.hosts, ...second.hosts].map((host) => host.id))).toEqual(new Set(ids));
  actorId = otherAdmin;
  expect((await list(new Request(secondPage))).status).toBe(400);
  actorId = originalActor;

  const live = await stream(new Request(`${root}/stream`));
  expect(live.status).toBe(200);
  const reader = live.body?.getReader();
  if (!reader) throw new Error("Missing inventory event stream");
  const decoder = new TextDecoder();
  try {
    expect(decoder.decode((await reader.read()).value)).toContain("executionHostInventoryChanged");
    const id = ids[0];
    const params = { params: Promise.resolve({ id }) };
    const change = (decision: string, revision: string) => new Request(`${root}/${id}/${decision}`, {
      method: "POST", headers: { origin, "If-Match": `"${revision}"` },
    });
    expect(await (await drain(change("drain", "1"), params)).json()).toEqual({ revision: "2", draining: true });
    expect(await (await drain(change("drain", "1"), params)).json()).toEqual({ revision: "2", draining: true });
    expect((await resume(change("resume", "1"), params)).status).toBe(409);
    const frame = decoder.decode((await reader.read()).value);
    expect(frame).toContain("executionHostInventoryChanged");
    expect(frame).not.toContain(id);
    await database.pool.query("UPDATE users SET role='viewer' WHERE id=$1", [originalActor]);
    expect(decoder.decode((await reader.read()).value)).toContain("scope_changed");
    expect((await list(new Request(root))).status).toBe(403);
  } finally {
    await reader.cancel();
    actorId = otherAdmin;
  }
}, 15_000);

it("IT-EDGE-HBI-02 invalidates quiet lease expiry without releasing the occupied slot", async () => {
  const { GET: list } = await import("../../route");
  const { GET: stream } = await import("../../stream/route");
  actorId = randomUUID();
  await database.pool.query("INSERT INTO users (id,email,role,account_status) VALUES ($1,$2,'admin','active')",
    [actorId, `${actorId}@test.local`]);
  const project = await seedProjectRow(database.db);
  await database.db.update(projects).set({ repoUrl: "https://git.example.test/expiry.git" }).where(eq(projects.id, project.id));
  const runnerId = randomUUID();
  await database.db.insert(platformAcpRunners).values({
    id: runnerId, adapter: "codex", capabilityAgent: "codex", model: "fixture", provider: { kind: "openai" },
  });
  const host = await seedReadyProjectSupervisor(database.db, { projectId: project.id, adminId: actorId, runnerId, slots: 1 });
  const runId = await seedRun(database.db, { projectId: project.id, status: "Running" });
  await database.db.transaction(async (tx) => {
    await mintAssignment(tx, { runId, hostId: host.hostId, reason: "launch" });
    expect(await reserveRunHostCapacity(tx as unknown as Db, runId)).toBeNull();
  });
  await database.pool.query("UPDATE execution_host_delivery SET expires_at=statement_timestamp()+interval '3 seconds' WHERE host_id=$1",
    [host.hostId]);
  const url = "https://maister.test/api/admin/execution-hosts";
  const find = async () => (await (await list(new Request(`${url}?limit=100`))).json()).hosts
    .find(({ id }: { id: string }) => id === host.hostId);
  const open = await stream(new Request(`${url}/stream`, { signal: AbortSignal.timeout(7_000) }));
  const reader = open.body?.getReader();
  if (!reader) throw new Error("The inventory stream is unavailable");
  try {
    const before = await find();
    expect(before).toMatchObject({ outbound: { connected: true, occupiedSlots: 1, observedAt: host.now.toISOString() } });
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain("executionHostInventoryChanged");
    expect(decoder.decode((await reader.read()).value)).toContain("presence_changed");
    expect(await find()).toMatchObject({ outbound: {
      connected: false, occupiedSlots: 1, observedAt: before.outbound.observedAt, descriptor: before.outbound.descriptor,
    } });
  } finally {
    await reader.cancel();
  }
}, 13_000);

it("IT-HCH-02 IT-ONB-09 recovers headless enrollment and rotation across certificate refusal and lost HTTPS replies", async () => {
  const connector = await connectorFixtureEntry();
  const { POST: issue } = await import("../route");
  const { POST: challenge } =
    await import("@/app/api/execution-host/v1/challenge/route");
  const { POST: enroll } =
    await import("@/app/api/execution-host/v1/enroll/route");
  const { POST: rotate } =
    await import("@/app/api/execution-host/v1/credentials/rotate/route");
  const { POST: unpair } =
    await import("@/app/api/execution-host/v1/credentials/unpair/route");
  const { POST: sessions } =
    await import("@/app/api/execution-host/v1/sessions/route");
  const { GET: currentSession } =
    await import("@/app/api/execution-host/v1/sessions/current/route");
  const { POST: receive } =
    await import("@/app/api/execution-host/v1/receive/route");
  const { POST: sendFrames } =
    await import("@/app/api/execution-host/v1/send/route");
  const { POST: attestFacade } = await import("@/app/api/execution-host/v1/facade-probe/route");
  const { PUT: transferRange, GET: inputRange } =
    await import("@/app/api/execution-host/v1/transfers/[id]/route");
  const { createExecutionHostWssGateway } =
    await import("@/lib/execution-host/transports/wss-gateway");
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  actorId = randomUUID();
  await database.pool.query(
    "INSERT INTO users (id, email, role, account_status) VALUES ($1, $2, 'admin', 'active')",
    [actorId, `${actorId}@example.test`],
  );
  const issueInvitation = () => issue(
    new Request(origin + "/api/admin/execution-hosts/invitations", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        label: "HTTPS enrollment CLI",
        owner: { kind: "instance" },
      }),
    }),
  );
  const result = await issueInvitation();
  expect(result.status).toBe(201);
  const { invitation, inviteId } = await result.json();
  const expired = await (await issueInvitation()).json();
  await database.pool.query(
    "UPDATE execution_host_invitations SET issued_at=now()-interval '2 minutes', expires_at=now()-interval '1 minute' WHERE id=$1",
    [expired.inviteId],
  );
  const cancelled = await (await issueInvitation()).json();
  const { DELETE: cancel } = await import("../[inviteId]/route");
  expect((await cancel(new Request(origin + "/api/admin/execution-hosts/invitations/" + cancelled.inviteId, {
    method: "DELETE", headers: { origin, "if-match": '"1"' },
  }), { params: Promise.resolve({ inviteId: cancelled.inviteId }) })).status).toBe(200);
  const root = await mkdtemp(join(tmpdir(), "enroll-"));
  const notifications = () =>
    new Client({
      connectionString: database.databaseUrl,
      connectionTimeoutMillis: 2000,
    });
  const gateway = createExecutionHostWssGateway(database.db, notifications);
  const requestingGateway = createExecutionHostWssGateway(
    database.db,
    notifications,
  );
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  let service: ReturnType<typeof exec> | undefined;
  try {
    const keyFile = join(root, "test-ca.key");
    const certFile = join(root, "test-ca.pem");
    await exec("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=maister.example.test",
      "-addext",
      "subjectAltName=DNS:maister.example.test",
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ]);

    const redemptionStatuses: number[] = [];
    const confirmationStatuses: number[] = [];
    const unpairStatuses: number[] = [];
    const cancellationPostStatuses: number[] = [];
    const lostActivationReplies: number[] = [];
    const activationRecoveryStatuses: number[] = [];
    let blockUpgrade = false;
    let blockedUpgrades = 0;
    let upgradeRestored = false;
    const wssProbeTimes: number[] = [];
    let emptyReceiveInterposed = false;
    let socketGateway = gateway;
    let objectSockets = 0;
    const transferStatuses: number[] = [];
    let corruptObject = false;
    let releaseObject = Promise.withResolvers<void>();
    let startedObject: (() => void) | undefined;
    const tls = httpsServer(
      { cert: await readFile(certFile), key: await readFile(keyFile) },
      (request, response) => {
        void (async () => {
          if (
            request.method === "GET" &&
            request.url === "/api/execution-host/v1/sessions/current"
          ) {
            const reply = await currentSession(
              new Request(origin + request.url, {
                headers: {
                  authorization: request.headers.authorization ?? "",
                },
              }),
            );
            activationRecoveryStatuses.push(reply.status);
            response.writeHead(reply.status, Object.fromEntries(reply.headers));
            response.end(await reply.text());
            return;
          }
          const transferPath =
            /^\/api\/execution-host\/v1\/transfers\/([a-f0-9-]{36})$/u.exec(
              request.url ?? "",
            );
          if (request.method === "GET" && transferPath) {
            const reply = await inputRange(
              new Request(origin + request.url, {
                headers: {
                  authorization: request.headers.authorization ?? "",
                  "if-match": request.headers["if-match"] ?? "",
                  ...(request.headers.range
                    ? { range: request.headers.range }
                    : {}),
                },
              }),
              { params: Promise.resolve({ id: transferPath[1] }) },
            );
            transferStatuses.push(reply.status);
            response.writeHead(reply.status, Object.fromEntries(reply.headers));
            response.end(Buffer.from(await reply.arrayBuffer()));
            return;
          }
          if (request.method === "PUT" && transferPath) {
            const disconnected = new AbortController();
            response.once("close", () => disconnected.abort());
            const headers = new Headers();
            for (let index = 0; index < request.rawHeaders.length; index += 2)
              headers.append(
                request.rawHeaders[index],
                request.rawHeaders[index + 1],
              );
            const iterator: AsyncIterator<Buffer> =
              request[Symbol.asyncIterator]();
            const input: RequestInit & { duplex: "half" } = {
              method: "PUT",
              headers,
              duplex: "half",
              body: new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const next = await iterator.next();
                  if (next.done) controller.close();
                  else controller.enqueue(next.value);
                },
              }),
              signal: disconnected.signal,
            };
            const reply = await transferRange(
              new Request(origin + request.url, input),
              {
                params: Promise.resolve({ id: transferPath[1] }),
              },
            );
            transferStatuses.push(reply.status);
            response.writeHead(reply.status, Object.fromEntries(reply.headers));
            response.end(await reply.text());
            return;
          }
          const input: Buffer[] = [];
          for await (const chunk of request) input.push(Buffer.from(chunk));
          const body = Buffer.concat(input).toString("utf8");
          const isEnrollment = request.url === "/api/execution-host/v1/enroll";
          const isRotation =
            request.url === "/api/execution-host/v1/credentials/rotate";
          const isUnpair =
            request.url === "/api/execution-host/v1/credentials/unpair";
          const isSession = request.url === "/api/execution-host/v1/sessions";
          const isReceive = request.url === "/api/execution-host/v1/receive";
          const isSend = request.url === "/api/execution-host/v1/send";
          if (isReceive && blockUpgrade && !emptyReceiveInterposed) {
            emptyReceiveInterposed = true;
            response.writeHead(204).end();
            return;
          }
          const handler = isEnrollment
            ? enroll
            : isRotation
              ? rotate
              : isUnpair
                ? unpair
                : isSession
                  ? sessions
                  : isReceive
                    ? receive
                    : isSend
                      ? sendFrames
                      : challenge;
          const disconnected = new AbortController();
          response.once("close", () => disconnected.abort());
          const reply = await handler(
            new Request(origin + request.url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(request.headers.authorization
                  ? { authorization: request.headers.authorization }
                  : {}),
              },
              body,
              signal: disconnected.signal,
            }),
          );
          if (isEnrollment) {
            redemptionStatuses.push(reply.status);
            if (reply.status === 201) {
              await database.pool.query(
                "UPDATE execution_host_invitations SET issued_at=now()-interval '2 minutes', consumed_at=now()-interval '90 seconds', expires_at=now()-interval '1 minute' WHERE id=$1",
                [inviteId],
              );
              request.socket.destroy();
              return;
            }
          }
          if (isRotation && JSON.parse(body).kind === "confirm") {
            confirmationStatuses.push(reply.status);
            if (reply.ok && confirmationStatuses.length <= 2) {
              request.socket.destroy();
              return;
            }
          }
          if (
            isSession &&
            reply.ok &&
            JSON.parse(body).kind === "handover" &&
            (await reply.clone().json()).generation === "2"
          ) {
            lostActivationReplies.push(reply.status);
            request.socket.destroy();
            return;
          }
          if (isUnpair) {
            unpairStatuses.push(reply.status);
            if (reply.ok && unpairStatuses.length === 1) {
              request.socket.destroy();
              return;
            }
          }
          if (
            isSend &&
            JSON.parse(body).frames[0]?.payload?.operation === "cancelPrompt"
          ) {
            cancellationPostStatuses.push(reply.status);
            if (reply.status === 204 && cancellationPostStatuses.length === 1) {
              request.socket.destroy();
              return;
            }
          }
          response.writeHead(reply.status, {
            "content-type": "application/json",
          });
          response.end(await reply.text());
        })().catch((error: Error) => response.destroy(error));
      },
    );
    tls.on("upgrade", (request, socket, head) => {
      const data =
        request.headers["sec-websocket-protocol"] === OBJECT_DATA_PROTOCOL;
      if (blockUpgrade) {
        if (!data) blockedUpgrades++;
        if (!data && blockedUpgrades === 1) {
          const html = "<html>Upgrade unavailable</html>";
          socket.end(
            `HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(html)}\r\n\r\n${html}`,
          );
          return;
        }
        socket.end(
          "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 22\r\n\r\nUpgrade blocked here.\n",
        );
        return;
      }
      void socketGateway.upgrade(request, socket, head).then(() => {
        if (data) objectSockets++;
        else if (upgradeRestored) wssProbeTimes.push(performance.now());
      });
    });
    servers.push(tls);
    const tlsPort = await listenLoopback(tls);
    const proxy = httpServer();
    proxy.on("connect", (request, client, head) => {
      if (request.url !== "maister.example.test:443") {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = connect(tlsPort, "127.0.0.1");
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      upstream.once("error", () => client.destroy());
      client.once("error", () => upstream.destroy());
      client.once("close", () => upstream.destroy());
    });
    proxy.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    servers.push(proxy);
    const proxyPort = await listenLoopback(proxy);

    const hostKey = "eh_" + randomUUID();
    const storeId = randomUUID();
    const streamId = randomUUID();
    const fixtureBootId = randomUUID();
    const eventId = randomUUID();
    let runtimeEvent: RuntimeEventWireEnvelope | undefined;
    const runtimeAcknowledgements: string[] = [];
    const commandId = randomUUID();
    const deleteId = randomUUID();
    const deleteFrames: unknown[] = [];
    const retirementFrames: unknown[] = [];
    const workspaceCommandId = randomUUID();
    const materializeId = randomUUID();
    const workspaceWorkloadId = randomUUID();
    const workspaceCancelId = randomUUID();
    const workspaceEffectFrames: unknown[] = [];
    const materializedHandle = asExecutionWorkspaceId(
      "ws_" + randomUUID().replaceAll("-", ""),
    );
    const inputBytes = Buffer.from(
      "bound input manifest fixture\n".repeat(4096),
    );
    const inputSha256 = createHash("sha256").update(inputBytes).digest("hex");
    const materialization = {
      generation: 1,
      manifestDigest: inputSha256,
      objects: [{ objectId: randomUUID(), sha256: inputSha256 }],
    };
    const materializationFrames: unknown[] = [];
    const reservationId = randomUUID();
    const uploadId = randomUUID();
    const deleteObjectId = randomUUID();
    const reservation = {
      ...materialization.objects[0],
      kind: "capability_profile" as const,
      logicalName: "workspace-inputs.json",
      mimeType: "application/json",
      sizeBytes: inputBytes.byteLength,
      generation: 1,
      retentionClass: "run" as const,
    };
    const fallbackUploadId = randomUUID();
    const fallbackReservation = { ...reservation, objectId: randomUUID() };
    const reservationFrames: unknown[] = [];
    const objectDeletionFrames: unknown[] = [];
    const uploads: Array<{
      command: string | string[] | undefined;
      digest: string | string[] | undefined;
      bytes: Buffer;
    }> = [];
    const permissionCommandId = randomUUID();
    const promptId = randomUUID();
    let promptReceiptDigest = "0".repeat(64);
    let promptReceiptReads = 0;
    let promptReceiptMissing = false;
    const hostSessionId = randomUUID();
    let sessionInventoryReads = 0;
    let ownershipWitness = true;
    const retainedHandle = asExecutionWorkspaceId(
      "ws_" + randomUUID().replaceAll("-", ""),
    );
    const retainedBase = "1".repeat(40);
    const patchBytes = Buffer.from("retained diff fixture\n".repeat(8192));
    const patchRange = { start: 21, end: 100_001 };
    const selectedPatch = patchBytes.subarray(
      patchRange.start,
      patchRange.end + 1,
    );
    const retainedDiff = {
      objectId: randomUUID(),
      sha256: createHash("sha256").update(patchBytes).digest("hex"),
    };
    const emptyObject = {
      objectId: randomUUID(),
      sha256: createHash("sha256").digest("hex"),
    };
    const promptManifestBytes = Buffer.from('{"schema":"maister.command-output.v2"}');
    const promptManifest = {
      objectId: randomUUID(),
      generation: 1,
      sizeBytes: promptManifestBytes.length,
      sha256: createHash("sha256").update(promptManifestBytes).digest("hex"),
    };
    const retainedLog = {
      objectId: randomUUID(),
      sha256: createHash("sha256").update("git history fixture").digest("hex"),
    };
    let retainedStatusReads = 0;
    const cancellationFrames: unknown[] = [];
    const checkpointFrames: unknown[] = [];
    const createFrames: unknown[] = [];
    const facadeOriginFrames: Array<string | string[] | undefined> = [];
    const workspaceFrames: unknown[] = [];
    const inputFrames: unknown[] = [];
    const promptFrames: unknown[] = [];
    const bindingFrames: Array<{ kind: string; projectId: string; locator?: string }> = [];
    const repositoryReads: unknown[] = [];
    let readinessDiagnostics: unknown = null;
    let facadeReplayStatus: number | undefined;
    const privateHead = "a".repeat(40);
    let promptReplyId = randomUUID();
    let receiptReads = 0;
    const workloadSocket = join(root, "host.sock");
    const workloadBackend = { id: "host-process", version: "fixture-backend-v2" };
    let workloadProfileAvailable = true;
    let holdDiagnostics = false;
    let diagnosticEntered: () => void = () => {};
    let diagnosticClosed: () => void = () => {};
    const heldDiagnostic = new Promise<void>((resolve) => {
      diagnosticEntered = resolve;
    });
    const closedDiagnostic = new Promise<void>((resolve) => {
      diagnosticClosed = resolve;
    });
    const workload = httpServer((request, response) => {
      if (request.url === "/_workload/profile/v1") {
        if (!workloadProfileAvailable) {
          response.writeHead(404).end();
          return;
        }
        response.end(JSON.stringify({
          profileVersion: 1,
          hostKey,
          storeId,
          bootId: fixtureBootId,
          backend: workloadBackend,
          supervisor: { release: "0.0.1-fixture-workload", buildId: fixtureBootId, revision: "b".repeat(40) },
          supportedWireVersions: [1],
          operations: [...executionHostWssOperations, PROJECT_RUNNER_CHECK_CAPABILITY, facadeHttpsProbeCapability, "future-provider-only"],
        }));
        return;
      }
      if (request.url === "/_workload/identity") {
        response.end(
          JSON.stringify({ hostKey, storeId, bootId: fixtureBootId }),
        );
        return;
      }
      if (request.url === "/_workload/runner-checks/epoch") {
        response.end(JSON.stringify({ epoch: fixtureBootId }));
        return;
      }
      if (request.url === "/_workload/runner-checks") {
        if (request.headers["x-maister-runner-epoch"] !== fixtureBootId) {
          response.writeHead(409).end();
          return;
        }
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          const { runner, profileDigest } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const ready = runner.model === "fixture-model";
          response.end(JSON.stringify({
            runnerId: runner.runnerId, readiness: ready ? "ready" : "runner_configuration_unavailable",
            runnerSmokeProfileDigest: ready ? profileDigest : null, checkedAt: new Date().toISOString(),
          }));
        });
        return;
      }
      if (request.url === "/_workload/project-bindings") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          bindingFrames.push(input);
          const { kind, projectId, repositoryId, revision, digest } = input;
          response.end(JSON.stringify({
            action: kind, outcome: "applied", projectId, repositoryId, revision, digest,
          }));
        });
        return;
      }
      if (request.url === "/v1/repositories/resolve-revision") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          repositoryReads.push(input);
          response.end(JSON.stringify({ ...input, commit: privateHead }));
        });
        return;
      }
      if (request.url === "/diagnostics?refresh=1") {
        if (holdDiagnostics) {
          response.once("close", diagnosticClosed);
          diagnosticEntered();
          return;
        }
        response.end(JSON.stringify(readinessDiagnostics ?? { host: hostKey, probe: "fresh" }));
        return;
      }
      if (request.method === "POST" && request.url?.startsWith("/_workload/project-facade/")) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          void (async () => {
            const { authorization, proof } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const signedProbe = () => new Request(`${origin}/api/execution-host/v1/facade-probe`, {
              method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(proof),
            });
            const attested = await attestFacade(signedProbe());
            if (attested.status !== 204) {
              response.writeHead(attested.status).end(await attested.text());
              return;
            }
            facadeReplayStatus ??= (await attestFacade(signedProbe())).status;
            response.end(JSON.stringify({ state: "ready", toolset: "project-run", challenge: attested.headers.get(facadeProbeHeader) }));
          })().catch((error: Error) => response.destroy(error));
        });
        return;
      }
      if (request.url?.startsWith("/sessions?runId=") && request.url === `/sessions?runId=${runId}`) {
        sessionInventoryReads++;
        if (ownershipWitness)
          response.setHeader("X-Maister-Session-Ownership-Version", "1");
        response.end(
          JSON.stringify([
            { runId, sessionId: hostSessionId, status: "live", pid: 1001 },
          ]),
        );
        return;
      }
      if (request.url?.startsWith("/runtime-events/page?")) {
        const cursor = new URL(request.url, origin).searchParams;
        const after = cursor.get("afterSequence");
        const pendingEvent = () =>
          runtimeEvent &&
          (after === null || BigInt(runtimeEvent.sequence) > BigInt(after))
            ? [runtimeEvent]
            : [];
        const publish = (): void => {
          response.end(JSON.stringify({ streamId, events: pendingEvent() }));
        };
        if (pendingEvent().length > 0) publish();
        else {
          const wake = setTimeout(publish, 300);
          response.once("close", () => clearTimeout(wake));
        }
        return;
      }
      if (request.url === "/runtime-events/ack") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          const input: { streamId: string; throughSequence: string } =
            JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (input.streamId !== streamId) {
            response.writeHead(409).end(
              JSON.stringify({
                code: "PRECONDITION",
                message: "wrong fixture stream",
              }),
            );
            return;
          }
          runtimeAcknowledgements.push(input.throughSequence);
          if (runtimeAcknowledgements.length === 1) return;
          response.end(
            JSON.stringify({
              streamId,
              acknowledgedThrough: input.throughSequence,
            }),
          );
        });
        return;
      }
      if (
        request.url === `/runtime-objects/${retainedDiff.objectId}/content` &&
        request.headers.range === `bytes=${patchRange.start}-${patchRange.end}`
      ) {
        response.writeHead(206, {
          "Content-Length": selectedPatch.length,
          "Content-Range": `bytes ${patchRange.start}-${patchRange.end}/${patchBytes.length}`,
          "Content-Digest": objectDigest(
            createHash("sha256").update(selectedPatch).digest("hex"),
          ),
          "Repr-Digest": objectDigest(retainedDiff.sha256),
          ETag: objectEtag(1, retainedDiff.sha256),
        });
        const bytes = Buffer.from(selectedPatch);
        if (corruptObject) bytes[0] ^= 0xff;
        response.write(bytes.subarray(0, 4096));
        startedObject?.();
        void releaseObject.promise.then(() =>
          response.end(bytes.subarray(4096)),
        );
        return;
      }
      if (request.url === `/runtime-objects/${emptyObject.objectId}/content`) {
        response
          .writeHead(200, {
            "Content-Length": "0",
            "Content-Digest": objectDigest(emptyObject.sha256),
            "Repr-Digest": objectDigest(emptyObject.sha256),
            ETag: objectEtag(1, emptyObject.sha256),
          })
          .end();
        return;
      }
      if (request.url === `/runtime-objects/${promptManifest.objectId}/content`) {
        const digest = objectDigest(promptManifest.sha256);
        response.writeHead(200, {
          "Content-Length": promptManifest.sizeBytes,
          "Content-Digest": digest,
          "Repr-Digest": digest,
          ETag: objectEtag(promptManifest.generation, promptManifest.sha256),
        });
        response.end(promptManifestBytes);
        return;
      }
      if (
        request.method === "POST" &&
        request.url === `/commands/${deleteId}/retirement`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          retirementFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.end(
            JSON.stringify({
              commandId: deleteId,
              requestSha256: null,
              phase: "completed",
              retiredAt: new Date().toISOString(),
              compacted: true,
            }),
          );
        });
        return;
      }
      if (request.url === `/commands/${promptId}`) {
        promptReceiptReads++;
        if (promptReceiptMissing) {
          response.writeHead(404).end();
          return;
        }
        response.end(
          JSON.stringify({
            receiptVersion: 2,
            commandId: promptId,
            kind: "session.prompt",
            hostKey,
            runId,
            assignmentId,
            assignmentEpoch: 1,
            hostSessionId,
            requestSchema: "maister.command.request.v2",
            requestSha256: promptReceiptDigest,
            phase: "accepted",
            httpStatus: 202,
            receivedAt: createdAt.toISOString(),
            terminal: null,
          }),
        );
        return;
      }
      if (request.url?.startsWith("/commands/")) {
        receiptReads++;
        response.end(
          JSON.stringify({
            commandId,
            runId,
            assignmentEpoch: 1,
            kind: "session.create",
            phase: "completed",
            httpStatus: 201,
            body: { sessionId: hostSessionId },
            receivedAt: createdAt.toISOString(),
            completedAt: createdAt.toISOString(),
            eventId: null,
            inflight: false,
          }),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/runtime-objects") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          reservationFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.writeHead(201).end(
            JSON.stringify({
              ...reservation,
              state: "pending",
              sizeBytes: null,
              sha256: null,
              createdAt: new Date().toISOString(),
              sealedAt: null,
              expiresAt: null,
              deletedAt: null,
            }),
          );
        });
        return;
      }
      if (
        request.method === "DELETE" &&
        request.url === `/runtime-objects/${reservation.objectId}`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          objectDeletionFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.writeHead(204).end();
        });
        return;
      }
      if (
        request.method === "PUT" &&
        [reservation, fallbackReservation].some(
          (item) => request.url === `/runtime-objects/${item.objectId}/content`,
        )
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          uploads.push({
            command: request.headers["x-maister-command-id"],
            digest: request.headers["content-digest"],
            bytes: Buffer.concat(chunks),
          });
          const sealedAt = new Date().toISOString();
          response.end(
            JSON.stringify({
              ...(request.url?.includes(fallbackReservation.objectId)
                ? fallbackReservation
                : reservation),
              state: "available",
              createdAt: sealedAt,
              sealedAt,
              expiresAt: null,
              deletedAt: null,
            }),
          );
        });
        return;
      }
      if (
        request.method === "POST" &&
        request.url === `/v1/workspaces/${materializedHandle}/materialization`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          materializationFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.writeHead(202, {
            location: `/v1/commands/${materializeId}`,
          });
          response.end(
            JSON.stringify({ commandId: materializeId, state: "accepted" }),
          );
        });
        return;
      }
      const workloadPath = `/v1/workspaces/${materializedHandle}/commands`;
      const workloadCommandId =
        request.url === workloadPath
          ? workspaceWorkloadId
          : request.url === `${workloadPath}/${workspaceWorkloadId}/cancel`
            ? workspaceCancelId
            : undefined;
      if (request.method === "POST" && workloadCommandId) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          workspaceEffectFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.writeHead(202, {
            location: `/v1/commands/${workloadCommandId}`,
          });
          response.end(
            JSON.stringify({
              commandId: workloadCommandId,
              state: "accepted",
            }),
          );
        });
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/v1/workspaces/prepare"
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          workspaceFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.writeHead(202, {
            location: `/v1/commands/${workspaceCommandId}`,
          });
          response.end(
            JSON.stringify({
              commandId: workspaceCommandId,
              state: "accepted",
            }),
          );
        });
        return;
      }
      if (request.url === `/v1/commands/${workspaceCommandId}`) {
        response.end(
          JSON.stringify({
            commandId: workspaceCommandId,
            phase: "completed",
          }),
        );
        return;
      }
      if (
        request.url === `/v1/workspaces/${retainedHandle}/status?generation=1`
      ) {
        retainedStatusReads++;
        response.end(
          JSON.stringify({
            workspace: {
              handle: retainedHandle,
              generation: 1,
              mode: "emptyDirectory",
              observedCommit: null,
            },
            workingTree: "nonGit",
            headState: "nonGit",
          }),
        );
        return;
      }
      if (
        request.url ===
        `/v1/workspaces/${retainedHandle}/diff?generation=1&base=${retainedBase}`
      ) {
        response.end(
          JSON.stringify({
            generation: 1,
            baseCommit: retainedBase,
            object: retainedDiff,
          }),
        );
        return;
      }
      if (
        request.method === "DELETE" &&
        request.url === `/sessions/${hostSessionId}`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          deleteFrames.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          response.writeHead(204).end();
        });
        return;
      }
      if (
        request.url ===
        `/v1/workspaces/${retainedHandle}/log?generation=1&limit=3`
      ) {
        response.end(JSON.stringify({ generation: 1, object: retainedLog }));
        return;
      }
      if (request.method === "POST" && request.url === "/sessions") {
        facadeOriginFrames.push(request.headers[WORKLOAD_WEB_ORIGIN_HEADER]);
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          createFrames.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          response.writeHead(201);
          response.end(
            JSON.stringify({
              sessionId: hostSessionId,
              pid: 1001,
              acpSessionId: "acp-session",
            }),
          );
        });
        return;
      }
      if (
        request.method === "POST" &&
        request.url === `/sessions/${hostSessionId}/prompts`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          promptFrames.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          response.writeHead(202);
          response.end(
            JSON.stringify({ commandId: promptReplyId, state: "accepted" }),
          );
        });
        return;
      }
      if (request.method === "POST" && request.url === `/sessions/${hostSessionId}/checkpoint`) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          checkpointFrames.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          response.writeHead(200);
          response.end(JSON.stringify({ sessionId: hostSessionId, alreadyCheckpointed: false, monotonicId: 2 }));
        });
        return;
      }
      if (
        request.method === "POST" &&
        request.url === `/sessions/${hostSessionId}/cancel`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          cancellationFrames.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          response.end(
            JSON.stringify({ cancelled: true, sessionId: hostSessionId }),
          );
        });
        return;
      }
      if (
        request.method === "POST" &&
        request.url === `/sessions/${hostSessionId}/input`
      ) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.once("end", () => {
          inputFrames.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          response.setHeader("X-Maister-Command-Replayed", "true");
          response.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    servers.push(workload);
    workload.listen(workloadSocket);
    await once(workload, "listening");

    const run = (args: string[], trusted?: string, token = invitation, directory = root) => {
      const child = exec(
        process.execPath,
        [
          ...connector.argv,
          ...(args[0] === "start-connector"
            ? ["--connector"]
            : ["--connector-cli", ...args]),
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            NODE_ENV: "production",
            MAISTER_CONNECTOR_STATE_DIRECTORY: directory,
            MAISTER_WORKLOAD_SOCKET: workloadSocket,
            HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
            NODE_USE_ENV_PROXY: "1",
            NODE_EXTRA_CA_CERTS: trusted,
          },
          timeout:
            args[0] === "start-connector"
              ? verifyCooledReturn
                ? 420_000
                : 150_000
              : 30_000,
        },
      );
      child.child.stdin?.end(
        args[0] === "enroll" ? token + "\n" : undefined,
      );
      return child;
    };
    const args = [
      "enroll",
      "--instance",
      origin,
      "--invitation-stdin",
      "--slots",
      "2",
    ];
    const [version, instance, id, secret] = invitation.split(".");
    await expect(run(args, certFile, [version, randomUUID(), id, secret].join("."))).rejects.toMatchObject({
      stderr: expect.stringContaining("instance_mismatch"),
    });
    expect(JSON.parse((await run(["status"])).stdout).enrollment).toBe("unenrolled");
    await expect(run(args, certFile, [version, instance, randomUUID(), secret].join("."))).rejects.toMatchObject({
      stderr: expect.stringContaining("invitation_invalid"),
    });
    expect(JSON.parse((await run(["status"])).stdout).enrollment).toBe("unenrolled");
    await expect(run(args, certFile, expired.invitation)).rejects.toMatchObject({
      stderr: expect.stringContaining("invitation_expired"),
    });
    await expect(run(args, certFile, cancelled.invitation)).rejects.toMatchObject({
      stderr: expect.stringContaining("invitation_cancelled"),
    });
    expect(redemptionStatuses).toEqual([403, 403, 403]);
    await expect(run(args)).rejects.toMatchObject({
      stderr: expect.stringContaining("TLS certificate validation failed"),
    });
    expect(redemptionStatuses).toEqual([403, 403, 403]);
    const file = join(root, "state.json");
    const pending = await readFile(file, "utf8");
    expect(pending).not.toContain(invitation);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await run(["status"])).stdout)).toMatchObject({
      enrollment: "pending",
      slots: 2,
    });
    const receipt = JSON.parse((await run(args, certFile)).stdout);
    expect(redemptionStatuses).toEqual([403, 403, 403, 201, 200]);
    const other = await mkdtemp(join(root, "another-connector-"));
    await expect(run(args, certFile, invitation, other)).rejects.toMatchObject({
      stderr: expect.stringContaining("invitation_already_used"),
    });
    expect(JSON.parse((await run(["status"], certFile, invitation, other)).stdout).enrollment).toBe("unenrolled");
    await expect(run(args, certFile, expired.invitation, other)).rejects.toMatchObject({
      stderr: expect.stringContaining("invitation_expired"),
    });
    expect(
      (
        await database.pool.query(
          "SELECT redeemed_host_id FROM execution_host_invitations WHERE id=$1",
          [inviteId],
        )
      ).rows,
    ).toEqual([{ redeemed_host_id: receipt.hostId }]);
    const active = JSON.parse(await readFile(file, "utf8"));
    expect(active.enrollment.attemptId).toBe(
      JSON.parse(pending).enrollment.attemptId,
    );
    expect(active.enrollment.publicKey).toBe(
      JSON.parse(pending).enrollment.publicKey,
    );
    service = run(["start-connector"], certFile);
    // Capture process errors if startup fails before reaching the first poll.
    void service.catch(() => {});
    const activeLease = async () =>
      (
        await database.pool.query(
          "SELECT generation, credential_generation, mode FROM execution_host_delivery WHERE host_id=$1 AND closed_at IS NULL",
          [receipt.hostId],
        )
      ).rows;
    const observedDescriptor = async (): Promise<
      ExecutionHostDescriptor | undefined
    > =>
      (
        await database.pool.query<{ descriptor: ExecutionHostDescriptor }>(
          "SELECT descriptor FROM execution_host_observations WHERE host_id=$1",
          [receipt.hostId],
        )
      ).rows[0]?.descriptor;
    try {
      await vi.waitFor(
        async () => {
          expect(await activeLease()).toEqual([
            { generation: "1", credential_generation: "1", mode: "wss" },
          ]);
        },
        { timeout: 10000, interval: 100 },
      );
    } catch (error) {
      service.child.kill("SIGTERM");
      const diagnostic = await service.catch(
        (failure: { stderr?: string; stdout?: string }) => failure,
      );
      throw new Error(
        `Connector did not activate the WSS lease\n${diagnostic.stdout ?? ""}${diagnostic.stderr ?? ""}`,
        { cause: error },
      );
    }
    const descriptor = await observedDescriptor();
    expect(descriptor).toMatchObject({ backend: workloadBackend, negotiatedWireVersion: 1 });
    expect(descriptor?.capabilities).not.toContain("future-provider-only");
    if (connector.manifest) {
      const { release, buildId, revision } = connector.manifest;
      expect(await observedDescriptor()).toMatchObject({
        supervisor: { release, buildId, revision },
        backend: workloadBackend,
        daemonEnvironment: {
          os: process.platform,
          arch: process.arch,
          version: expect.stringMatching(/\S/u),
        },
        negotiatedWireVersion: 1,
      });
    }
    const { GET: diagnostics } =
      await import("@/app/api/admin/execution-hosts/[id]/diagnostics/route");
    const { registerApplicationLifecycle } =
      await import("@/lib/server-lifecycle");
    const { createOutboundExecutionHostTransport } =
      await import("@/lib/execution-host/transports/outbound");
    registerApplicationLifecycle({
      outboundExecutionHostTransport: (hostId) =>
        createOutboundExecutionHostTransport(hostId, requestingGateway),
      quiesce: () => {},
      drain: requestingGateway.shutdown,
      checkProjectRunner: requestingGateway.checkProjectRunner,
      readExecutionHost: requestingGateway.read,
      openExecutionHostObject: requestingGateway.openObject,
      subscribeExecutionHostReceive: requestingGateway.subscribeReceive,
      ensureHttpsEventConsumer: requestingGateway.ensureHttpsEventConsumer,
      reconcileHttpsBindings: requestingGateway.reconcileHttpsBindings,
    });
    const probe = await diagnostics(
      new Request(
        origin +
          "/api/admin/execution-hosts/" +
          receipt.hostId +
          "/diagnostics?refresh=1",
      ),
      { params: Promise.resolve({ id: receipt.hostId }) },
    );
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ host: hostKey, probe: "fresh" });

    const project = await seedProjectRow(database.db);
    const { GET: readBindings, PATCH: changeBinding } =
      await import("@/app/api/projects/[slug]/settings/execution-host/v2/route");
    const projectUrl = `${origin}/api/projects/${project.slug}/settings/execution-host/v2`;
    const projectParams = { params: Promise.resolve({ slug: project.slug }) };
    const locator = "https://git.example.test/stage-d/bound.git";
    await database.db.update(projects).set({ repoUrl: locator }).where(eq(projects.id, project.id));
    async function changeTestBinding(update: unknown): Promise<void> {
      const version = await readBindings(new Request(projectUrl), projectParams);
      const etag = version.headers.get("etag");
      if (!etag) throw new Error("The project binding response has no revision");
      expect((await changeBinding(
        new Request(projectUrl, {
          method: "PATCH",
          headers: { origin, "if-match": etag, "content-type": "application/json" },
          body: JSON.stringify(update),
        }),
        projectParams,
      )).status).toBe(200);
    }
    async function expectBindingAck(action: string, generation?: bigint) {
      await expect.poll(async () => {
        const [current] = await database.db.select().from(executionHostProjectGrants)
          .where(and(
            eq(executionHostProjectGrants.hostId, receipt.hostId),
            eq(executionHostProjectGrants.projectId, project.id),
          )).orderBy(desc(executionHostProjectGrants.revision)).limit(1);
        return generation === undefined || current?.bindingAckGeneration === generation
          ? current?.bindingAckAction
          : null;
      }, { timeout: 8_000, interval: 200 }).toBe(action);
    }
    await changeTestBinding({
      kind: "approveBinding",
      binding: { hostId: receipt.hostId, repositoryId: project.id, sourceRevision: "1" },
    });
    await expectBindingAck("install");
    expect(bindingFrames).toContainEqual(expect.objectContaining({
      kind: "install", projectId: project.id, locator,
    }));
    const repositoryRead: ExecutionHostRead = {
      operation: "resolveWorkspaceRevision",
      arguments: [project.id, "refs/heads/main"],
    };
    await expect(requestingGateway.read(receipt.hostId, repositoryRead))
      .resolves.toEqual({
        status: 200,
        body: { repositoryId: project.id, ref: "refs/heads/main", commit: privateHead },
      });
    await expect(requestingGateway.read(receipt.hostId, {
      ...repositoryRead, arguments: [randomUUID(), "refs/heads/main"],
    })).rejects.toMatchObject({ details: { reason: "project_binding_required" } });
    expect(repositoryReads).toHaveLength(1);
    const runnerId = `stage-d-runner-${randomUUID()}`;
    await database.db.insert(platformAcpRunners).values({
      id: runnerId, adapter: "opencode", capabilityAgent: "opencode",
      model: "fixture-model", provider: { kind: "agent_native" },
    });
    await database.db.update(projects).set({ defaultRunnerId: runnerId }).where(eq(projects.id, project.id));
    readinessDiagnostics = {
      status: "ready", version: "fixture", checkedAt: new Date().toISOString(),
      adapters: [], envRefs: [],
    };
    const readiness = async () => {
      const [evidence] = await database.db.select().from(executionHostProjectReadiness)
        .where(eq(executionHostProjectReadiness.runnerId, runnerId));
      return evidence;
    };
    await expect.poll(readiness, { timeout: 8_000, interval: 200 }).toMatchObject({
      projectId: project.id,
      hostId: receipt.hostId,
      runnerId,
      grantRevision: 1n,
      reason: "runner_adapter_unavailable",
    });
    const runnerProfile = runnerSmokeProfileDigest({
      version: 1, runnerId, adapter: "opencode", capabilityAgent: "opencode",
      model: "fixture-model", provider: { kind: "agent_native" },
    });
    const checkedAt = new Date().toISOString();
    const diagnosticState = { status: "not_required", reason: null, checkedAt: null, protocolVersion: null };
    const namedProfiles = [{ profileDigest: "b".repeat(64), checkedAt }];
    readinessDiagnostics = {
      status: "ready", version: "fixture", checkedAt, envRefs: [], adapters: [{
        id: "opencode", binary: "opencode", source: "path", path: "/test/bin/opencode", available: true,
        version: "fixture", error: null, smoke: {
          ...diagnosticState, status: "ok", checkedAt, protocolVersion: 1, attestedRunnerProfiles: namedProfiles,
          readOnlySession: { ...diagnosticState, probeVersion: null, staleReason: null },
          capabilityEnforcement: diagnosticState,
        },
      }],
    };
    const rerunReadiness = () => database.db.update(platformAcpRunners)
      .set({ updatedAt: new Date() }).where(eq(platformAcpRunners.id, runnerId));
    await rerunReadiness();
    await expect.poll(readiness, { timeout: 8_000, interval: 200 }).toMatchObject({ reason: "runner_smoke_required" });
    // IT-ONB-09 Exercise relay persistence, authenticated transport and private workload IPC.
    const { POST: checkRunner } = await import("@/app/api/projects/[slug]/settings/execution-host/v2/runner-checks/route");
    async function requestNamedRunner(id: string) {
      const version = await readBindings(new Request(projectUrl + "?runnerId=" + id), projectParams);
      const etag = version.headers.get("etag");
      if (!etag) throw new Error("Missing runner settings revision");
      const settings = await version.json();
      const runnerRevision = settings.bindings.find((binding: { hostId: string }) =>
        binding.hostId === receipt.hostId)?.selectedRunnerReadiness?.runnerRevision;
      return checkRunner(new Request(projectUrl + "/runner-checks", {
        method: "POST", headers: { origin, "if-match": etag, "content-type": "application/json" },
        body: JSON.stringify({ hostId: receipt.hostId, runnerId: id, runnerRevision, acknowledgeProviderCheck: true }),
      }), projectParams);
    }
    async function checkNamedRunner(id: string) {
      const response = await requestNamedRunner(id);
      const evidence = await response.json();
      expect(response.status, JSON.stringify(evidence)).toBe(200);
      expect(Object.keys(evidence).sort()).toEqual(["checkedAt", "readiness", "runnerId", "runnerSmokeProfileDigest"]);
      return evidence;
    }
    await expect(checkNamedRunner(runnerId)).resolves.toMatchObject({
      runnerId, readiness: "ready", runnerSmokeProfileDigest: runnerProfile,
    });
    namedProfiles.push({ profileDigest: runnerProfile, checkedAt });
    await rerunReadiness();
    await expect.poll(readiness, { timeout: 8_000, interval: 200 }).toMatchObject({ reason: null });
    expect(facadeReplayStatus).toBe(409);
    expect(await (await readBindings(new Request(projectUrl), projectParams)).json()).toMatchObject({
      bindings: expect.arrayContaining([expect.objectContaining({ hostId: receipt.hostId, defaultRunnerReadiness: "ready" })]),
    });
    const directId = randomUUID();
    const directKey = `eh_${directId}`;
    await database.db.transaction(async (tx) => {
      await declareExecutionHostRegistryWriter(tx);
      await tx.execute(sql`INSERT INTO execution_hosts (id, host_key, display_name, kind, transport, readiness, capabilities)
        VALUES (${directId}, ${directKey}, 'Selected direct test host', 'local_direct', '{"kind":"local_direct"}',
          'ready', '{"workspaceProtocol":[1]}')`);
    });
    const directSettings = {
      MAISTER_SELECTED_EXECUTION_HOST_KEY: directKey,
      MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS: "100",
      MAISTER_SUPERVISOR_URL: "http://127.0.0.1:12345",
      MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS: JSON.stringify([project.id]),
    };
    const priorDirectSettings = Object.keys(directSettings).map((name) => [name, process.env[name]] as const);
    for (const [name, value] of Object.entries(directSettings)) vi.stubEnv(name, value);
    try {
      await expect(selectInteractiveProjectHost(database.db, project.id, runnerId,
        { kind: "pinned", executionHostId: directId })).resolves.toMatchObject({ hostId: directId });
      await expect(selectInteractiveProjectHost(database.db, project.id, runnerId,
        { kind: "anyEligible" })).resolves.toMatchObject({ hostId: receipt.hostId });
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS", JSON.stringify([randomUUID()]));
      await expect(selectInteractiveProjectHost(database.db, project.id, runnerId,
        { kind: "pinned", executionHostId: receipt.hostId })).resolves.toMatchObject({ hostId: receipt.hostId });
    } finally {
      for (const [name, value] of priorDirectSettings) vi.stubEnv(name, value);
      await database.db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx.execute(sql`DELETE FROM execution_hosts WHERE id=${directId}`);
      });
    }
    // IT-EDGE-HPL-08 exercises named interactive demand with no task or default using that runner.
    const scratchRunnerId = `stage-d-scratch-${randomUUID()}`;
    await database.db.insert(platformRuntimeSettings).values({ id: "singleton", defaultRunnerId: runnerId }).onConflictDoNothing();
    await database.db.insert(platformAcpRunners).values({
      id: scratchRunnerId, adapter: "opencode", capabilityAgent: "opencode",
      model: "scratch-fixture-model", provider: { kind: "agent_native" },
    });
    namedProfiles.push({ checkedAt, profileDigest: runnerSmokeProfileDigest({
      version: 1, runnerId: scratchRunnerId, adapter: "opencode", capabilityAgent: "opencode",
      model: "scratch-fixture-model", provider: { kind: "agent_native" },
    }) });
    await database.db.update(projects).set({ executionHostAutoPlacement: true }).where(eq(projects.id, project.id));
    const { POST: launchScratch } = await import("@/app/api/scratch-runs/route");
    const scratchLaunchKey = randomUUID();
    const startScratch = () => launchScratch(new NextRequest(`${origin}/api/scratch-runs`, {
      method: "POST", headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ projectId: project.id, runnerId: scratchRunnerId, baseBranch: "main",
        launchKey: scratchLaunchKey, visibility: "project", prompt: "Verify the named runner on this project." }),
    }));
    const scratchReadMark = repositoryReads.length;
    const initiallyUnready = await startScratch();
    expect(initiallyUnready.status, await initiallyUnready.text()).toBe(503);
    await expect.poll(async () => (await database.db.select().from(executionHostProjectReadiness)
      .where(eq(executionHostProjectReadiness.runnerId, scratchRunnerId)))[0],
    { timeout: 12_000, interval: 200 }).toMatchObject({ hostId: receipt.hostId, reason: null });
    const scratchResponse = await startScratch();
    expect(scratchResponse.status).toBe(200);
    expect(await scratchResponse.text()).toContain('"runStatus":"Pending"');
    const { rows: scratchPlacement } = await database.pool.query(`
      SELECT assignment.execution_host_id, scratch.launch_key
      FROM scratch_runs scratch JOIN execution_assignments assignment ON assignment.run_id=scratch.run_id
      JOIN execution_host_slot_reservations slot ON slot.assignment_id=assignment.id
      WHERE scratch.launch_key=$1
    `, [scratchLaunchKey]);
    expect(scratchPlacement).toEqual([{ execution_host_id: receipt.hostId, launch_key: scratchLaunchKey }]);
    repositoryReads.splice(scratchReadMark);
    await database.db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, project.id));
    await database.db.update(projects).set({ defaultRunnerId: null }).where(eq(projects.id, project.id));
    readinessDiagnostics = null;
    const runId = await seedRun(database.db, { projectId: project.id });
    const prepareRunId = await seedRun(database.db, {
      projectId: project.id,
      status: "Pending",
    });
    const retainedRunId = await seedRun(database.db, {
      projectId: project.id,
      status: "Completed",
    });
    const assignmentId = randomUUID();
    const preparationAssignmentId = randomUUID();
    const retainedAssignmentId = randomUUID();
    const workspaceId = randomUUID();
    const nodeAttemptId = randomUUID();
    const createdAt = new Date();
    const oldCompletion = new Date(createdAt.getTime() - 8 * 86_400_000);
    const workspacePayload = {
      mode: "emptyDirectory",
      inputDigest: "e".repeat(64),
    };
    const permissionResponse = {
      kind: "permission",
      action: "select",
      requestId: randomUUID(),
      optionId: "allow_once",
    };
    const promptEnvelope = {
      command: {
        id: asCommandId(promptId),
        kind: "session.prompt" as const,
        issuedAt: createdAt.toISOString(),
      },
      fence: {
        hostKey,
        assignmentId: asAssignmentId(assignmentId),
        assignmentEpoch: 1,
        runId,
      },
      payload: {
        stepId: "outbound-prompt",
        nodeAttemptId,
        prompt: "use the original snapshot",
      },
    };
    const createEnvelope = {
      command: {
        id: asCommandId(commandId),
        kind: "session.create" as const,
        issuedAt: createdAt.toISOString(),
      },
      fence: promptEnvelope.fence,
      payload: {
        executionWorkspaceId: asExecutionWorkspaceId(
          "ws_" + randomUUID().replaceAll("-", ""),
        ),
        stepId: "outbound-prompt",
        nodeAttemptId,
        executor: { agent: "claude" as const, model: "claude-sonnet-4-6" },
      },
    };
    await database.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`
        insert into execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason)
        values (${assignmentId}, ${runId}, ${receipt.hostId}, 1, 'active', 'launch'),
          (${preparationAssignmentId}, ${prepareRunId}, ${receipt.hostId}, 1, 'active', 'launch')
      `);
      await tx.execute(sql`
        insert into execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, ended_at, released_reason)
        values (${retainedAssignmentId}, ${retainedRunId}, ${receipt.hostId}, 1, 'released', 'launch', now(), 'workspace-fixture')
      `);
      await tx.insert(workspaces).values({
        id: randomUUID(),
        runId: retainedRunId,
        projectId: project.id,
        branch: "retained-workspace-fixture",
        ownershipKind: "host_owned",
        executionHostId: receipt.hostId,
        executionWorkspaceId: retainedHandle,
        preparationAssignmentId: retainedAssignmentId,
        workspaceGeneration: 1,
        workspaceInputDigest: workspacePayload.inputDigest,
      });
      await tx.execute(
        sql`update runs set execution_assignment_id=${assignmentId} where id=${runId}`,
      );
      await tx.execute(
        sql`update runs set execution_assignment_id=${preparationAssignmentId} where id=${prepareRunId}`,
      );
      await tx.insert(executionRuntimeObjects).values({
        id: retainedDiff.objectId,
        runId: retainedRunId,
        executionHostId: receipt.hostId,
        executionAssignmentId: retainedAssignmentId,
        assignmentEpoch: 1,
        kind: "diagnostic",
        logicalName: "workspace-diff.patch",
        mimeType: "text/x-diff",
        sizeBytes: BigInt(patchBytes.length),
        sha256: retainedDiff.sha256,
        generation: 1,
        retentionClass: "run",
        state: "available",
        sealedAt: createdAt,
      });
      await tx.insert(executionRuntimeObjects).values({
        id: emptyObject.objectId,
        runId: retainedRunId,
        executionHostId: receipt.hostId,
        executionAssignmentId: retainedAssignmentId,
        assignmentEpoch: 1,
        kind: "diagnostic",
        logicalName: "empty.patch",
        mimeType: "text/x-diff",
        sizeBytes: 0n,
        sha256: emptyObject.sha256,
        generation: 1,
        retentionClass: "run",
        state: "available",
        sealedAt: createdAt,
      });
      await tx.insert(workspaces).values({
        id: workspaceId,
        runId: prepareRunId,
        projectId: project.id,
        branch: "outbound-workspace-fixture",
        ownershipKind: "host_owned",
        executionHostId: receipt.hostId,
        preparationAssignmentId,
        workspaceGeneration: 1,
        workspaceInputDigest: workspacePayload.inputDigest,
      });
      await tx.insert(executionCommands).values({
        id: commandId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "session.create",
        state: "delivering",
        attempts: 1,
        maxAttempts: 2,
        createdAt,
        payload: redactPayload("session.create", createEnvelope.payload),
        createIntent: storeCreateIntent({
          owner: { variant: "node", nodeAttemptId, promptOrdinal: 0 },
          generation: 0,
          supersedesCommandId: null,
          sessionFallback: false,
          envelope: createEnvelope,
        }),
      });
      await tx.execute(sql`
        insert into execution_commands (id, run_id, execution_assignment_id, execution_host_id,
          assignment_epoch, kind, target_session_id, state, attempts, max_attempts, created_at)
        values (${deleteId}, ${retainedRunId}, ${retainedAssignmentId}, ${receipt.hostId}, 1, 'session.delete',
          ${hostSessionId}, 'delivering', 1, 2, ${oldCompletion.toISOString()})
      `);
      await tx.insert(executionCommands).values({
        id: workspaceCommandId,
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "workspace.prepare",
        targetSessionId: workspaceId,
        payload: workspacePayload,
        state: "delivering",
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
      await tx.insert(executionCommands).values({
        id: permissionCommandId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "session.input",
        targetSessionId: hostSessionId,
        payload: redactPayload("session.input", permissionResponse),
        state: "delivering",
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
      await tx.insert(executionCommands).values({
        id: promptId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "session.prompt",
        targetSessionId: hostSessionId,
        state: "delivering",
        attempts: 1,
        maxAttempts: 2,
        createdAt,
        ownerKind: "flow_node_attempt",
        ownerRef: {
          version: 1,
          variant: "node",
          runId,
          assignmentId,
          assignmentEpoch: 1,
          runSessionId: randomUUID(),
          incarnationId: randomUUID(),
          nodeAttemptId,
          promptOrdinal: 0,
        },
        logicalOperationKey: `flow_node_attempt:node:${nodeAttemptId}:0`,
        ...storePromptRequest({
          envelope: promptEnvelope,
          targetSessionId: hostSessionId,
        }),
      });
    });
    await expect(
      requestingGateway.createSession(receipt.hostId, commandId),
    ).resolves.toEqual({
      sessionId: hostSessionId,
      pid: 1001,
      acpSessionId: "acp-session",
    });
    await expect(
      requestingGateway.read(receipt.hostId, {
        operation: "listSessionsForRun",
        arguments: [randomUUID()],
      }),
    ).rejects.toMatchObject({
      details: { reason: "execution_host_run_not_owned" },
    });
    expect(sessionInventoryReads).toBe(0);
    const { createExecutionHosts } =
      await import("@/lib/execution-host/client");
    const enrolledClients = createExecutionHosts({ db: database.db });
    await expect(enrolledClients.inventoryForRun(runId)).resolves.toMatchObject(
      [{ runId, sessionId: hostSessionId, status: "live", pid: 1001 }],
    );
    await expect(
      requestingGateway.read(receipt.hostId, {
        operation: "listSessionsForRun",
        arguments: [runId],
      }),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        version: "1",
        records: [{ runId, sessionId: hostSessionId, status: "live" }],
      },
    });
    ownershipWitness = false;
    await expect(
      gateway.read(receipt.hostId, {
        operation: "listSessionsForRun",
        arguments: [runId],
      }),
    ).rejects.toMatchObject({
      details: { reason: "session_inventory_unproven" },
    });
    ownershipWitness = true;
    await expect(
      requestingGateway.sendWorkspacePreparation(
        receipt.hostId,
        workspaceCommandId,
      ),
    ).resolves.toBeUndefined();
    await expect(
      requestingGateway.sendWorkspaceMaterialization(
        receipt.hostId,
        workspaceCommandId,
      ),
    ).rejects.toMatchObject({
      details: { reason: "execution_host_command_not_owned" },
    });
    expect(materializationFrames).toHaveLength(0);
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`
        update execution_assignments
        set execution_workspace_id=${materializedHandle}
        where id=${preparationAssignmentId}
      `);
      await tx
        .update(workspaces)
        .set({ executionWorkspaceId: materializedHandle })
        .where(eq(workspaces.id, workspaceId));
      await tx.insert(executionRuntimeObjects).values({
        id: reservation.objectId,
        runId: prepareRunId,
        executionHostId: receipt.hostId,
        executionAssignmentId: preparationAssignmentId,
        assignmentEpoch: 1,
        kind: reservation.kind,
        logicalName: reservation.logicalName,
        mimeType: reservation.mimeType,
        declaredSizeBytes: BigInt(reservation.sizeBytes),
        declaredSha256: reservation.sha256,
        generation: reservation.generation,
        retentionClass: reservation.retentionClass,
        state: "pending",
      });
      await tx.insert(executionCommands).values({
        id: reservationId,
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "runtime_object.reserve",
        targetSessionId: reservation.objectId,
        state: "delivering",
        payload: reservation,
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
      await tx.insert(executionCommands).values({
        id: uploadId,
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "runtime_object.upload",
        targetSessionId: reservation.objectId,
        state: "delivering",
        payload: {
          objectId: reservation.objectId,
          generation: 1,
          sizeBytes: inputBytes.byteLength,
          sha256: inputSha256,
        },
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
      await tx.insert(executionCommands).values({
        id: deleteObjectId,
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "runtime_object.delete",
        targetSessionId: reservation.objectId,
        state: "delivering",
        payload: { generation: 1 },
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
      await tx.insert(executionCommands).values({
        id: materializeId,
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "workspace.materialize",
        targetSessionId: materializedHandle,
        payload: materialization,
        state: "delivering",
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
    });
    await expect(
      requestingGateway.reserveRuntimeObject(receipt.hostId, reservationId),
    ).resolves.toMatchObject({
      objectId: reservation.objectId,
      state: "pending",
    });
    expect(reservationFrames).toEqual([
      {
        command: {
          id: reservationId,
          kind: "runtime_object.reserve",
          issuedAt: createdAt.toISOString(),
        },
        fence: {
          hostKey,
          assignmentId: preparationAssignmentId,
          assignmentEpoch: 1,
          runId: prepareRunId,
        },
        payload: reservation,
      },
    ]);
    await expect(
      requestingGateway.sendWorkspaceMaterialization(
        receipt.hostId,
        materializeId,
      ),
    ).resolves.toBeUndefined();
    expect(materializationFrames).toEqual([
      {
        workspaceProtocol: 1,
        command: {
          id: materializeId,
          kind: "workspace.materialize",
          issuedAt: createdAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey,
          assignmentId: preparationAssignmentId,
          assignmentEpoch: 1,
          runId: prepareRunId,
        },
        payload: materialization,
      },
    ]);
    const workloadPayload = {
      generation: 1,
      workload: "check",
      declarationId: "fixture-check",
      inputGeneration: 1,
      inputDigest: inputSha256,
    };
    await database.db.transaction(async (tx) => {
      await tx.execute(
        sql`update runs set status='Running' where id=${prepareRunId}`,
      );
      await tx
        .update(executionCommands)
        .set({
          state: "succeeded",
          completedAt: createdAt,
          result: {
            generation: 1,
            inputGeneration: 1,
            manifestDigest: inputSha256,
          },
        })
        .where(eq(executionCommands.id, materializeId));
      await tx
        .update(workspaces)
        .set({ workspaceMaterializationGeneration: 1 })
        .where(eq(workspaces.id, workspaceId));
      const scoped = {
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        targetSessionId: materializedHandle,
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      };
      await tx.insert(executionCommands).values({
        ...scoped,
        id: workspaceWorkloadId,
        kind: "workspace.run",
        state: "accepted",
        payload: workloadPayload,
      });
      await tx.insert(executionCommands).values({
        ...scoped,
        id: workspaceCancelId,
        kind: "workspace.cancel",
        state: "delivering",
        payload: { generation: 1, targetCommandId: workspaceWorkloadId },
      });
    });
    await expect(
      requestingGateway.sendWorkspaceWorkload(
        receipt.hostId,
        workspaceWorkloadId,
      ),
    ).resolves.toBeUndefined();
    await expect(
      requestingGateway.cancelWorkspaceWorkload(
        receipt.hostId,
        workspaceCancelId,
      ),
    ).resolves.toBeUndefined();
    expect(workspaceEffectFrames).toMatchObject([
      {
        command: { id: workspaceWorkloadId, kind: "workspace.run" },
        payload: workloadPayload,
        owner: { assignmentId: preparationAssignmentId, assignmentEpoch: 1 },
      },
      {
        command: { id: workspaceCancelId, kind: "workspace.cancel" },
        payload: { generation: 1 },
        owner: { assignmentId: preparationAssignmentId, assignmentEpoch: 1 },
      },
    ]);
    await expect(
      requestingGateway.read(receipt.hostId, {
        operation: "getWorkspaceStatus",
        arguments: [retainedHandle, 2],
      }),
    ).rejects.toMatchObject({
      details: { reason: "execution_host_workspace_not_owned" },
    });
    expect(retainedStatusReads).toBe(0);
    const [retained] = await database.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, retainedRunId));
    if (!retained)
      throw new Error("The released run must retain its workspace");
    const {
      readAddressedWorkspaceDiff,
      readAddressedWorkspaceLog,
      readAddressedWorkspaceStatus,
    } = await import("@/lib/execution-host/workspace-preparation");
    await expect(
      readAddressedWorkspaceStatus(database.db, retained),
    ).resolves.toMatchObject({
      workspace: { handle: retainedHandle, generation: 1 },
    });
    expect(retainedStatusReads).toBe(1);
    await expect(
      readAddressedWorkspaceDiff(database.db, retained, {
        base: retainedBase,
      }),
    ).resolves.toEqual({
      generation: 1,
      baseCommit: retainedBase,
      object: retainedDiff,
    });
    await expect(
      readAddressedWorkspaceLog(database.db, retained, { limit: 3 }),
    ).resolves.toEqual({ generation: 1, object: retainedLog });
    const { openRuntimeObjectContent } =
      await import("@/lib/execution-host/runtime-objects");
    const patchRequest = {
      db: database.db,
      runId: retainedRunId,
      objectId: retainedDiff.objectId,
      range: patchRange,
    };
    const pendingPatch = openRuntimeObjectContent(patchRequest);
    void pendingPatch.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(objectSockets).toBe(1), {
        timeout: 5000,
      });
      const cancellationStarted = performance.now();
      await expect(
        requestingGateway.cancelPrompt(receipt.hostId, commandId),
      ).rejects.toMatchObject({
        details: { reason: "execution_host_command_not_owned" },
      });
      expect(cancellationFrames).toEqual([]);
      const client = await enrolledClients.forRun(runId);
      await expect(client.cancelPrompt(hostSessionId)).resolves.toEqual({
        cancelled: true,
      });
      expect(performance.now() - cancellationStarted).toBeLessThan(2000);
      const inputStarted = performance.now();
      await expect(requestingGateway.deliverInput(receipt.hostId, permissionCommandId))
        .resolves.toEqual({ ok: true, replayed: true });
      expect(performance.now() - inputStarted).toBeLessThan(2000);
      await expect(client.checkpoint(hostSessionId)).resolves.toEqual({
        sessionId: hostSessionId, alreadyCheckpointed: false, monotonicId: 2,
      });
      const cancellations = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "session.cancel"),
          ),
        );
      expect(cancellations).toMatchObject([
        { state: "succeeded", targetSessionId: hostSessionId, attempts: 1 },
      ]);
      expect(cancellationFrames).toEqual([
        {
          command: {
            id: cancellations[0].id,
            kind: "session.cancel",
            issuedAt: expect.any(String),
          },
          fence: { hostKey, assignmentId, assignmentEpoch: 1, runId },
          payload: {},
        },
      ]);
    } finally {
      releaseObject.resolve();
    }
    const openedPatch = await pendingPatch;
    expect(
      Buffer.from(await new Response(openedPatch.content.body).arrayBuffer()),
    ).toEqual(selectedPatch);
    corruptObject = true;
    await expect(openRuntimeObjectContent(patchRequest)).rejects.toMatchObject({
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    const empty = await openRuntimeObjectContent({
      db: database.db,
      runId: retainedRunId,
      objectId: emptyObject.objectId,
    });
    expect(await new Response(empty.content.body).arrayBuffer()).toEqual(
      new ArrayBuffer(0),
    );
    expect(objectSockets).toBe(3);
    await expect(
      gateway.uploadRuntimeObject(
        receipt.hostId,
        uploadId,
        Buffer.alloc(inputBytes.byteLength),
      ),
    ).rejects.toMatchObject({
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    expect(uploads).toEqual([]);
    const closeSocket = WebSocket.prototype.close;
    let dataClose: Promise<void> | undefined;
    let completedUploadsBeforeClose: number | undefined;
    const delayedClose = vi.spyOn(WebSocket.prototype, "close").mockImplementation(function (
      this: WebSocket,
      ...args: Parameters<WebSocket["close"]>
    ) {
      if (this.protocol !== OBJECT_DATA_PROTOCOL || dataClose) {
        closeSocket.call(this, ...args);
        return;
      }
      // The workload can answer as soon as it receives the declared length.
      dataClose = delay(300).then(() => {
        completedUploadsBeforeClose = uploads.length;
        closeSocket.call(this, ...args);
      });
    });
    try {
      await expect(
        requestingGateway.uploadRuntimeObject(receipt.hostId, uploadId, inputBytes),
      ).resolves.toMatchObject({
        objectId: reservation.objectId,
        state: "available",
        sha256: inputSha256,
        sizeBytes: inputBytes.byteLength,
      });
    } finally {
      await dataClose;
      delayedClose.mockRestore();
    }
    expect(completedUploadsBeforeClose).toBe(0);
    expect(uploads).toEqual([
      {
        command: uploadId,
        digest: objectDigest(inputSha256),
        bytes: inputBytes,
      },
    ]);
    expect(objectSockets).toBe(4);
    await expect(
      requestingGateway.openObject(receipt.hostId, promptManifest.objectId, {}),
    ).rejects.toMatchObject({ details: { reason: "runtime_object_missing" } });
    const readPrivateManifest = async () => {
      const content = await requestingGateway.openObject(
        receipt.hostId,
        promptManifest.objectId,
        { expectedReference: promptManifest },
      );
      return Buffer.from(await new Response(content.body).arrayBuffer());
    };
    await expect(readPrivateManifest()).resolves.toEqual(promptManifestBytes);
    await expect(
      requestingGateway.deleteRuntimeObject(receipt.hostId, deleteObjectId),
    ).rejects.toMatchObject({
      details: { reason: "execution_host_object_not_owned" },
    });
    expect(objectDeletionFrames).toEqual([]);
    await database.db
      .update(executionRuntimeObjects)
      .set({
        state: "deleting",
        sizeBytes: BigInt(inputBytes.byteLength),
        sha256: inputSha256,
        sealedAt: createdAt,
      })
      .where(eq(executionRuntimeObjects.id, reservation.objectId));
    await expect(
      requestingGateway.deleteRuntimeObject(receipt.hostId, deleteObjectId),
    ).resolves.toBeUndefined();
    expect(objectDeletionFrames).toEqual([
      {
        command: {
          id: deleteObjectId,
          kind: "runtime_object.delete",
          issuedAt: createdAt.toISOString(),
        },
        fence: {
          hostKey,
          assignmentId: preparationAssignmentId,
          assignmentEpoch: 1,
          runId: prepareRunId,
        },
        payload: { generation: 1 },
      },
    ]);
    expect(workspaceFrames).toEqual([
      {
        workspaceProtocol: 1,
        command: {
          id: workspaceCommandId,
          kind: "workspace.prepare",
          issuedAt: createdAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey,
          runId: prepareRunId,
          assignmentId: preparationAssignmentId,
          assignmentEpoch: 1,
        },
        payload: workspacePayload,
      },
    ]);
    await expect(
      requestingGateway.read(receipt.hostId, {
        operation: "getWorkspaceCommandReceipt",
        arguments: [workspaceCommandId],
      }),
    ).resolves.toEqual({
      status: 200,
      body: { commandId: workspaceCommandId, phase: "completed" },
    });
    expect(createFrames).toEqual([createEnvelope]);
    expect(facadeOriginFrames).toEqual([origin]);
    expect(inputFrames).toEqual([
      {
        command: {
          id: permissionCommandId,
          kind: "session.input",
          issuedAt: createdAt.toISOString(),
        },
        fence: promptEnvelope.fence,
        payload: permissionResponse,
      },
    ]);
    await expect(
      requestingGateway.startPrompt(receipt.hostId, promptId),
    ).rejects.toMatchObject({ details: { reason: "invalid_prompt_reply" } });
    promptReplyId = promptId;
    await expect(
      requestingGateway.startPrompt(receipt.hostId, promptId),
    ).resolves.toEqual({ state: "accepted", commandId: promptId });
    const addressedPrompt = {
      requestVersion: 2,
      ...promptEnvelope,
      target: { hostSessionId },
    };
    expect(promptFrames).toEqual([addressedPrompt, addressedPrompt]);
    await expect(
      requestingGateway.read(receipt.hostId, {
        operation: "getCommandReceipt",
        arguments: [randomUUID()],
      }),
    ).rejects.toMatchObject({
      details: { reason: "execution_host_command_not_owned" },
    });
    expect(receiptReads).toBe(0);
    const { admin: enrolledRun } = await enrolledClients.executionFor(runId);
    await expect(
      enrolledRun.getCommandReceipt(commandId),
    ).resolves.toMatchObject({
      commandId,
      runId,
      kind: "session.create",
      phase: "completed",
      body: { sessionId: hostSessionId },
    });
    expect(receiptReads).toBe(1);
    await expect(
      requestingGateway.deleteSession(receipt.hostId, deleteId),
    ).resolves.toEqual({ outcome: "terminated" });
    expect(deleteFrames).toEqual([
      {
        command: {
          id: deleteId,
          issuedAt: expect.any(String),
          kind: "session.delete",
        },
        fence: {
          hostKey,
          assignmentId: retainedAssignmentId,
          assignmentEpoch: 1,
          runId: retainedRunId,
        },
        payload: {},
      },
    ]);
    const retirement = {
      expectedRequestSha256: null,
      expectedPhase: "completed" as const,
      assignmentEpoch: 1,
    };
    await expect(
      requestingGateway.retireCommand(receipt.hostId, deleteId, retirement),
    ).rejects.toMatchObject({
      details: { reason: "retirement_evidence_missing" },
    });
    await database.db
      .update(executionCommands)
      .set({ state: "succeeded", completedAt: oldCompletion })
      .where(eq(executionCommands.id, deleteId));
    await expect(
      requestingGateway.retireCommand(receipt.hostId, deleteId, retirement),
    ).rejects.toMatchObject({ details: { reason: "run_retained" } });
    await database.db.execute(
      sql`update runs set status='Done' where id=${retainedRunId}`,
    );
    await expect(
      requestingGateway.retireCommand(receipt.hostId, deleteId, {
        ...retirement,
        assignmentEpoch: 2,
      }),
    ).rejects.toMatchObject({
      details: { reason: "invalid_retirement_proof" },
    });
    expect(retirementFrames).toEqual([]);
    await expect(
      requestingGateway.retireCommand(receipt.hostId, deleteId, retirement),
    ).resolves.toMatchObject({
      commandId: deleteId,
      phase: "completed",
      compacted: true,
    });
    expect(retirementFrames).toEqual([retirement]);
    runtimeEvent = {
      envelopeVersion: 1,
      eventId,
      hostKey,
      hostBootId: fixtureBootId,
      streamId,
      sequence: "0",
      runId,
      assignmentId,
      assignmentEpoch: 1,
      hostSessionId,
      eventType: "session.created",
      occurredAt: createdAt.toISOString(),
      payloadSchema: "maister.session.created.v1",
      payload: {
        sessionName: "default",
        adapter: "claude",
        acpSessionId: "acp-session",
      },
    };
    const readCursor = async () =>
      (
        await database.pool.query<{
          last_contiguous_sequence: string;
          last_ack_confirmed_sequence: string | null;
        }>(
          `select last_contiguous_sequence, last_ack_confirmed_sequence
        from execution_event_streams where execution_host_id=$1 and stream_id=$2`,
          [receipt.hostId, streamId],
        )
      ).rows[0];
    await vi.waitFor(() => expect(runtimeAcknowledgements).toEqual(["0"]), {
      timeout: 5000,
    });
    expect(await readCursor()).toEqual({
      last_contiguous_sequence: "0",
      last_ack_confirmed_sequence: null,
    });
    socketGateway = requestingGateway;
    await gateway.shutdown();
    await vi.waitFor(
      async () => {
        expect(await activeLease()).toEqual([
          { generation: "2", credential_generation: "1", mode: "wss" },
        ]);
      },
      { timeout: 10000 },
    );
    await vi.waitFor(
      async () => {
        expect(await readCursor()).toEqual({
          last_contiguous_sequence: "0",
          last_ack_confirmed_sequence: "0",
        });
      },
      { timeout: 5500 },
    );
    expect(runtimeAcknowledgements).toEqual(["0", "0"]);
    expect(lostActivationReplies).toEqual([200, 200]);
    expect(activationRecoveryStatuses).toEqual([200]);
    expect(
      (
        await database.pool.query(
          "select id from execution_events where id=$1",
          [eventId],
        )
      ).rowCount,
    ).toBe(1);
    await expect(run(["rotate"], certFile)).rejects.toMatchObject({
      stderr: expect.stringContaining(
        "Enrollment HTTPS credentials/rotate failed",
      ),
    });
    expect(
      JSON.parse(await readFile(file, "utf8")).rotation.pending
        .credentialGeneration,
    ).toBe("2");
    const rotated = JSON.parse((await run(["rotate"], certFile)).stdout);
    expect(rotated).toMatchObject({
      hostId: receipt.hostId,
      credentialGeneration: "2",
    });
    expect(confirmationStatuses).toEqual([200, 200, 200]);
    const rotatedState = await readFile(file, "utf8");
    expect(rotatedState).not.toContain(active.enrollment.privateKey);
    expect(JSON.parse(rotatedState).enrollment.credential).toEqual(rotated);
    await vi.waitFor(
      async () => {
        expect(await activeLease()).toEqual([
          { generation: "3", credential_generation: "2", mode: "wss" },
        ]);
      },
      { timeout: 10000, interval: 100 },
    );
    // Pause changes the advertised capacity and triggers a delivery renewal.
    // Arm the proxy first so that renewal selects HTTPS on its first lease.
    blockUpgrade = true;
    await run(["pause"]);
    const status = (await run(["status"])).stdout;
    expect(status).not.toContain(active.enrollment.privateKey);
    expect(JSON.parse(status)).toMatchObject({
      enrollment: "enrolled",
      paused: true,
      slots: 2,
      hostId: receipt.hostId,
    });
    await vi.waitFor(
      async () => {
        expect(await activeLease()).toEqual([
          { generation: "4", credential_generation: "2", mode: "httpsPoll" },
        ]);
      },
      { timeout: 12000, interval: 100 },
    );
    expect(
      (await database.pool.query<{ owner_slots: number }>(
        "SELECT owner_slots FROM execution_host_observations WHERE host_id=$1",
        [receipt.hostId],
      )).rows,
    ).toEqual([{ owner_slots: 0 }]);
    // An attempt can fail during the CONNECT/TLS handshake and never reach this proxy handler.
    // Observe both refusal responses and keep the three-attempt ceiling.
    expect(blockedUpgrades).toBeGreaterThanOrEqual(2);
    expect(blockedUpgrades).toBeLessThanOrEqual(3);
    expect(await observedDescriptor()).toMatchObject({
      transportFallback: {
        reason: "upgrade_unavailable_observed",
        observedStatus: 403,
      },
      ...(connector.manifest
        ? { supervisor: { buildId: connector.manifest.buildId } }
        : {}),
    });
    const dispatchedAt = performance.now();
    const polled = await diagnostics(
      new Request(
        origin +
          "/api/admin/execution-hosts/" +
          receipt.hostId +
          "/diagnostics?refresh=1",
      ),
      { params: Promise.resolve({ id: receipt.hostId }) },
    );
    expect(polled.status).toBe(200);
    expect(emptyReceiveInterposed).toBe(true);
    expect(performance.now() - dispatchedAt).toBeLessThan(2000);
    expect(await polled.json()).toEqual({ host: hostKey, probe: "fresh" });
    await expect(requestingGateway.createSession(receipt.hostId, commandId))
      .resolves.toMatchObject({ sessionId: hostSessionId });
    expect(createFrames).toEqual([createEnvelope, createEnvelope]);
    expect(facadeOriginFrames).toEqual([origin, origin]);
    await expectBindingAck("install", 4n);
    const pausedRunnerId = randomUUID();
    await database.db.insert(platformAcpRunners).values({
      id: pausedRunnerId, adapter: "opencode", capabilityAgent: "opencode",
      model: "fixture-model", provider: { kind: "agent_native" },
    });
    const refused = await requestNamedRunner(pausedRunnerId);
    expect(refused.status, JSON.stringify(await refused.json())).toBe(503);
    await run(["resume"]);
    await expect.poll(activeLease, { timeout: 15_000, interval: 100 }).toEqual([
      { generation: "5", credential_generation: "2", mode: "httpsPoll" },
    ]);
    await expectBindingAck("install", 5n);
    const failedRunnerId = randomUUID();
    await database.db.insert(platformAcpRunners).values({
      id: failedRunnerId, adapter: "opencode", capabilityAgent: "opencode",
      model: "fixture-failure", provider: { kind: "agent_native" },
    });
    await expect(checkNamedRunner(failedRunnerId)).resolves.toMatchObject({
      runnerId: failedRunnerId, readiness: "runner_configuration_unavailable", runnerSmokeProfileDigest: null,
    });
    await expect(requestingGateway.read(receipt.hostId, repositoryRead)).resolves.toMatchObject({
      status: 200,
      body: { repositoryId: project.id, commit: privateHead },
    });
    await changeTestBinding({
      kind: "removeBinding",
      hostId: receipt.hostId,
      grantRevision: "1",
    });
    await expectBindingAck("remove", 5n);
    await expect(requestingGateway.read(receipt.hostId, repositoryRead))
      .rejects.toMatchObject({ details: { reason: "project_binding_required" } });
    expect(repositoryReads).toHaveLength(3);
    await expect(requestingGateway.sendWorkspacePreparation(receipt.hostId, workspaceCommandId))
      .rejects.toMatchObject({ details: { reason: "project_binding_required" } });
    expect(workspaceFrames).toHaveLength(1);
    expect(bindingFrames).toContainEqual(expect.objectContaining({
      kind: "remove", projectId: project.id,
    }));
    const { assertAcceptedTaskLaunchHost } = await import("@/lib/execution-host/project-preference");
    await expect(assertAcceptedTaskLaunchHost(database.db, project.id, receipt.hostId)).rejects.toMatchObject({
      details: { reason: "host_ineligible" },
    });
    await changeTestBinding({
      kind: "approveBinding",
      binding: { hostId: receipt.hostId, repositoryId: project.id, sourceRevision: "1" },
    });
    await expectBindingAck("install", 5n);
    const [newGrant] = await database.db.select().from(executionHostProjectGrants)
      .where(and(eq(executionHostProjectGrants.projectId, project.id), eq(executionHostProjectGrants.hostId, receipt.hostId),
        isNull(executionHostProjectGrants.revokedAt)));
    expect(newGrant.revision).toBeGreaterThan(1n);
    await expect(assertAcceptedTaskLaunchHost(database.db, project.id, receipt.hostId)).resolves.toBeUndefined();
    await changeTestBinding({ kind: "removeBinding", hostId: receipt.hostId, grantRevision: newGrant.revision.toString() });
    await expectBindingAck("remove", 5n);
    const fallbackEventId = randomUUID();
    runtimeEvent = {
      ...runtimeEvent,
      sequence: "1",
      eventId: fallbackEventId,
    };
    await vi.waitFor(
      async () => {
        expect(await readCursor()).toEqual({
          last_contiguous_sequence: "1",
          last_ack_confirmed_sequence: "1",
        });
      },
      { timeout: 5000 },
    );
    expect(runtimeAcknowledgements.filter((value) => value === "1")).toEqual([
      "1",
    ]);
    expect(
      (
        await database.pool.query(
          "select id from execution_events where id=$1",
          [fallbackEventId],
        )
      ).rows,
    ).toHaveLength(1);
    corruptObject = false;
    releaseObject = Promise.withResolvers<void>();
    const previousSocketTransfers = objectSockets;
    const fallbackObjectStarted = Promise.withResolvers<void>();
    startedObject = fallbackObjectStarted.resolve;
    const fallbackPatch = openRuntimeObjectContent(patchRequest);
    void fallbackPatch.catch(() => undefined);
    try {
      await Promise.race([
        fallbackObjectStarted.promise,
        fallbackPatch.then(() => {
          throw new Error("The HTTPS object completed without a workload read");
        }),
      ]);
      const activeTransferId = await vi.waitFor(
        async () => {
          const activeRange = await database.pool.query<{ id: string }>(
            "select id from execution_host_read_relays where host_id=$1 and transfer_claimed=true and transfer_bytes is null",
            [receipt.hostId],
          );
          expect(activeRange.rows).toHaveLength(1);
          return activeRange.rows[0].id;
        },
        { timeout: 2500 },
      );
      const unsigned = await transferRange(
        new Request(
          `${origin}/api/execution-host/v1/transfers/${activeTransferId}`,
          { method: "PUT", headers: { cookie: "web-session=untrusted" } },
        ),
        { params: Promise.resolve({ id: activeTransferId }) },
      );
      expect(unsigned.status).toBe(401);
      const fallbackCancellationAt = performance.now();
      const fallbackClient = await enrolledClients.forRun(runId);
      await expect(fallbackClient.cancelPrompt(hostSessionId)).resolves.toEqual(
        {
          cancelled: true,
        },
      );
      expect(performance.now() - fallbackCancellationAt).toBeLessThan(2000);
      expect(cancellationFrames).toHaveLength(2);
      const fallbackInputAt = performance.now();
      await expect(
        requestingGateway.deliverInput(receipt.hostId, permissionCommandId),
      ).resolves.toEqual({ ok: true, replayed: true });
      expect(performance.now() - fallbackInputAt).toBeLessThan(2000);
      expect(inputFrames).toHaveLength(2);
      expect(inputFrames[1]).toEqual(inputFrames[0]);
      await expect(fallbackClient.checkpoint(hostSessionId)).resolves.toEqual({
        sessionId: hostSessionId, alreadyCheckpointed: false, monotonicId: 2,
      });
      expect(checkpointFrames).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
        command: expect.objectContaining({ kind: "session.checkpoint" }), fence: promptEnvelope.fence, payload: {},
      })));
      expect(checkpointFrames[0]).not.toEqual(checkpointFrames[1]);
    } finally {
      releaseObject.resolve();
    }
    const fallbackContent = await fallbackPatch;
    expect(
      Buffer.from(
        await new Response(fallbackContent.content.body).arrayBuffer(),
      ),
    ).toEqual(selectedPatch);
    expect(objectSockets).toBe(previousSocketTransfers);
    expect(transferStatuses).toEqual([204]);
    corruptObject = true;
    try {
      await expect(openRuntimeObjectContent(patchRequest)).rejects.toMatchObject({
        details: { reason: "runtime_object_integrity_mismatch" },
      });
      expect(transferStatuses).toEqual([204, 400]);
    } catch (cause) {
      service.child.kill("SIGTERM");
      const diagnostic = await service.catch((failure: { stderr?: string; stdout?: string }) => failure);
      throw new Error(`HTTPS corrupt range statuses ${transferStatuses.join(", ")}\n${diagnostic.stdout ?? ""}${diagnostic.stderr ?? ""}`, { cause });
    }
    expect(
      (
        await database.pool.query(
          "select id from execution_host_read_relays where host_id=$1 and transfer_bytes is not null",
          [receipt.hostId],
        )
      ).rowCount,
    ).toBe(0);
    await database.db.transaction(async (tx) => {
      await tx.insert(executionRuntimeObjects).values({
        id: fallbackReservation.objectId,
        runId: prepareRunId,
        executionHostId: receipt.hostId,
        executionAssignmentId: preparationAssignmentId,
        assignmentEpoch: 1,
        kind: fallbackReservation.kind,
        logicalName: fallbackReservation.logicalName,
        mimeType: fallbackReservation.mimeType,
        declaredSizeBytes: BigInt(fallbackReservation.sizeBytes),
        declaredSha256: fallbackReservation.sha256,
        generation: fallbackReservation.generation,
        retentionClass: fallbackReservation.retentionClass,
        state: "pending",
      });
      await tx.insert(executionCommands).values({
        id: fallbackUploadId,
        runId: prepareRunId,
        executionAssignmentId: preparationAssignmentId,
        executionHostId: receipt.hostId,
        assignmentEpoch: 1,
        kind: "runtime_object.upload",
        targetSessionId: fallbackReservation.objectId,
        state: "delivering",
        payload: {
          objectId: fallbackReservation.objectId,
          generation: 1,
          sizeBytes: inputBytes.byteLength,
          sha256: inputSha256,
        },
        attempts: 1,
        maxAttempts: 2,
        createdAt,
      });
    });
    await expect(
      requestingGateway.uploadRuntimeObject(
        receipt.hostId,
        fallbackUploadId,
        inputBytes,
      ),
    ).resolves.toMatchObject({
      objectId: fallbackReservation.objectId,
      state: "available",
      sha256: inputSha256,
      sizeBytes: inputBytes.byteLength,
    });
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toEqual({ ...uploads[0], command: fallbackUploadId });
    expect(transferStatuses).toEqual([204, 400, 206]);
    expect(objectSockets).toBe(previousSocketTransfers);
    await expect(readPrivateManifest()).resolves.toEqual(promptManifestBytes);
    expect(transferStatuses).toEqual([204, 400, 206, 204]);
    corruptObject = false;
    const heldObjectWindow = Promise.withResolvers<void>();
    releaseObject = heldObjectWindow;
    const readPatchBytes = async (): Promise<Buffer> => {
      const { content } = await openRuntimeObjectContent(patchRequest);
      return Buffer.from(await new Response(content.body).arrayBuffer());
    };
    const inFlight = [readPatchBytes(), readPatchBytes()];
    // On failure, consume any held reads before letting the test tear down.
    for (const pending of inFlight) void pending.catch(() => undefined);
    try {
      await vi.waitFor(async () => {
        const { rows: [ranges] } = await database.pool.query<{ count: number }>(
          "SELECT count(*)::int FROM execution_host_read_relays WHERE host_id=$1 AND transfer_claimed AND transfer_bytes IS NULL",
          [receipt.hostId],
        );
        expect(ranges.count).toBe(2);
      }, { timeout: 3000 });
      const thirdRead = readPatchBytes();
      inFlight.push(thirdRead);
      await expect(Promise.race([
        thirdRead.then(() => "completed", () => "refused"),
        new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 150)),
      ])).resolves.toBe("waiting");
    } finally {
      heldObjectWindow.resolve();
      await expect(Promise.all(inFlight)).resolves.toEqual(
        Array.from({ length: inFlight.length }, () => selectedPatch),
      );
    }
    await vi.waitFor(() =>
      expect(cancellationPostStatuses).toEqual([204, 204]),
    );
    expect(cancellationFrames).toHaveLength(2);
    const [retriedPrompt] = await database.db
      .update(executionCommands)
      .set({ attempts: 2 })
      .where(eq(executionCommands.id, promptId))
      .returning({ requestSha256: executionCommands.requestSha256 });
    await expect(
      requestingGateway.startPrompt(receipt.hostId, promptId),
    ).rejects.toMatchObject({
      details: { reason: "command_receipt_untrusted" },
    });
    if (!retriedPrompt?.requestSha256)
      throw new Error("The committed prompt has no request digest");
    promptReceiptMissing = true;
    await expect(requestingGateway.startPrompt(receipt.hostId, promptId)).rejects.toMatchObject({
      details: { reason: "command_receipt_continuity_unproven" },
    });
    expect(promptFrames).toEqual([addressedPrompt, addressedPrompt]);
    promptReceiptMissing = false;
    promptReceiptDigest = retriedPrompt.requestSha256;
    await expect(
      requestingGateway.startPrompt(receipt.hostId, promptId),
    ).resolves.toEqual({ state: "accepted", commandId: promptId });
    expect(promptReceiptReads).toBe(3);
    expect(promptFrames).toEqual([addressedPrompt, addressedPrompt]);
    await vi.waitFor(async () => {
      const heldPoll = await database.pool.query(
        "SELECT poll_nonce FROM execution_host_delivery WHERE host_id=$1",
        [receipt.hostId],
      );
      expect(heldPoll.rows[0]?.poll_nonce).toBeTruthy();
    });
    if (verifyCooledReturn) {
      upgradeRestored = true;
      blockUpgrade = false;
      await vi.waitFor(() => expect(wssProbeTimes).toHaveLength(1), {
        timeout: 335_000,
        interval: 250,
      });
      expect(await activeLease()).toEqual([
        { generation: "5", credential_generation: "2", mode: "httpsPoll" },
      ]);
      await vi.waitFor(
        async () => {
          expect(await activeLease()).toEqual([
            { generation: "6", credential_generation: "2", mode: "wss" },
          ]);
        },
        { timeout: 55_000, interval: 250 },
      );
      expect(wssProbeTimes).toHaveLength(2);
      expect(wssProbeTimes[1] - wssProbeTimes[0]).toBeGreaterThanOrEqual(
        30_000,
      );
      holdDiagnostics = false;
      const promoted = await diagnostics(
        new Request(
          `${origin}/api/admin/execution-hosts/${receipt.hostId}/diagnostics?refresh=1`,
        ),
        {
          params: Promise.resolve({ id: receipt.hostId }),
        },
      );
      expect(promoted.status).toBe(200);
      expect(await promoted.json()).toEqual({ host: hostKey, probe: "fresh" });
      expect(await activeLease()).toEqual([
        { generation: "6", credential_generation: "2", mode: "wss" },
      ]);
      expect(await readCursor()).toEqual({
        last_contiguous_sequence: "1",
        last_ack_confirmed_sequence: "1",
      });
    }
    workloadProfileAvailable = false;
    await run(["set-slots", "3"], certFile);
    await vi.waitFor(async () => {
      const restricted = await observedDescriptor();
      expect(restricted?.backend).toBeUndefined();
      expect(restricted?.capabilities?.toSorted()).toEqual(["capabilities", "diagnostics", "health"]);
    }, { timeout: 20_000 });
    holdDiagnostics = true;
    const heldRead = diagnostics(
      new Request(`${origin}/api/admin/execution-hosts/${receipt.hostId}/diagnostics?refresh=1`),
      { params: Promise.resolve({ id: receipt.hostId }) },
    );
    await heldDiagnostic;
    expect(JSON.parse((await run(["unpair"], certFile)).stdout)).toEqual({
      kind: "unpaired",
    });
    expect((await heldRead).status).toBe(503);
    await closedDiagnostic;
    expect(unpairStatuses).toEqual([200, 200]);
    expect(JSON.parse((await run(["status"])).stdout)).toMatchObject({
      enrollment: "unpaired",
      hostId: receipt.hostId,
      slots: 3,
    });
    expect(
      (
        await database.pool.query(
          "SELECT credential_revoked_at IS NOT NULL AS revoked FROM execution_host_enrollments WHERE host_id=$1",
          [receipt.hostId],
        )
      ).rows,
    ).toEqual([{ revoked: true }]);
    const serviceOutput = await service.catch(
      (failure: { stderr?: string; stdout?: string }) => {
        expect(failure.stderr).toContain("credential_revoked");
        return failure;
      },
    );
    expect(serviceOutput.stdout).toContain("execution host connected");
    expect(await activeLease()).toEqual([]);
  } finally {
    service?.child.kill("SIGKILL");
    await service?.catch(() => {});
    await gateway.shutdown();
    await requestingGateway.shutdown();
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      servers.map(
        (server) => new Promise<void>((done) => server.close(() => done())),
      ),
    );
    await rm(root, { recursive: true, force: true });
  }
}, 465_000);

it("IT-EDGE-HEN-01 redeems one racing key and recovers only its proven committed identity", async () => {
  const { POST: issue } = await import("../route");
  const { POST: challenge } =
    await import("@/app/api/execution-host/v1/challenge/route");
  const { POST: enroll } =
    await import("@/app/api/execution-host/v1/enroll/route");
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  actorId = randomUUID();
  await database.pool.query(
    "INSERT INTO users (id, email, role, account_status) VALUES ($1, $2, 'admin', 'active')",
    [actorId, `${actorId}@example.test`],
  );
  const send = (
    route: (request: Request) => Promise<Response>,
    path: string,
    body: unknown,
  ) =>
    route(
      new Request(origin + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const create = () =>
    send(issue, "/api/admin/execution-hosts/invitations", {
      label: "Racing worker",
      owner: { kind: "instance" },
    });
  await database.db.transaction(async (tx) => {
    await declareExecutionHostRegistryWriter(tx);
    await tx.execute(sql`
      INSERT INTO execution_hosts (id, host_key, kind, display_name, transport)
      VALUES (${randomUUID()}, 'eh_legacy_primary_stage_d', 'local_direct',
              'Stage C primary', '{"kind":"local_direct"}'),
             (${randomUUID()}, 'eh_legacy_peer_stage_d', 'local_direct',
              'Stage C secondary', '{"kind":"local_direct","role":"secondary"}')
    `);
  });
  const issued = await create();
  expect(issued.status).toBe(201);
  const { invitation, inviteId } = await issued.json();
  const [, instanceId] = invitation.split(".");
  const hostKey = "eh_" + randomUUID();
  const storeId = randomUUID();
  const challengePath = "/api/execution-host/v1/challenge";
  const enrollPath = "/api/execution-host/v1/enroll";
  const contenders = Array.from({ length: 2 }, () => ({
    ...generateKeyPairSync("ed25519"),
    attemptId: randomUUID(),
  }));
  const prove = async (
    contender: (typeof contenders)[number],
    token: string = invitation,
  ) => {
    const { attemptId, privateKey } = contender;
    const pending = await send(challenge, challengePath, {
      instanceId,
      attemptId,
      action: "enroll",
    });
    expect(pending.status).toBe(200);
    const { challengeId, nonce } = await pending.json();
    const publicKey = contender.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url");
    const signed = [
      "maister-execution-host-proof-v1",
      "enroll",
      "POST",
      enrollPath,
      instanceId,
      origin,
      challengeId,
      nonce,
      attemptId,
      hostKey,
      storeId,
      createHash("sha256").update(token).digest("hex"),
      publicKey,
    ];
    return {
      instanceId,
      attemptId,
      challengeId,
      hostKey,
      storeId,
      invitation: token,
      publicKey,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(signed), "utf8"),
        privateKey,
      ).toString("base64url"),
    };
  };

  expect(
    (
      await send(challenge, challengePath, {
        instanceId: randomUUID(),
        attemptId: randomUUID(),
        action: "enroll",
      })
    ).status,
  ).toBe(403);
  const initial = await Promise.all(
    contenders.map((contender) => prove(contender)),
  );
  const responses = await Promise.all(
    initial.map((proof) => send(enroll, enrollPath, proof)),
  );
  expect(responses.map((response) => response.status).sort()).toEqual([
    201, 409,
  ]);
  const winnerIndex = responses.findIndex(
    (response) => response.status === 201,
  );
  expect(await responses[1 - winnerIndex].json()).toMatchObject({ reason: "invitation_already_used" });
  expect((await send(enroll, enrollPath, initial[1 - winnerIndex])).status).toBe(401);
  expect((await send(enroll, enrollPath, initial[winnerIndex])).status).toBe(
    401,
  );
  const recovered = await send(
    enroll,
    enrollPath,
    await prove(contenders[winnerIndex]),
  );
  expect(recovered.status).toBe(200);
  const credential = await recovered.json();
  expect(credential).toEqual(await responses[winnerIndex].json());
  const result = await database.pool.query(
    `SELECT h.host_key, e.store_id, c.generation FROM execution_host_invitations i
       JOIN execution_hosts h ON h.id=i.redeemed_host_id
       JOIN execution_host_enrollments e ON e.host_id=h.id
       JOIN execution_host_credentials c ON c.id=i.redeemed_credential_id
       WHERE i.id=$1`,
    [inviteId],
  );
  expect(result.rows).toEqual([
    { host_key: hostKey, store_id: storeId, generation: "1" },
  ]);

  const expired = await (await create()).json();
  await database.pool.query(
    `UPDATE execution_host_invitations SET issued_at=now()-interval '2 minutes',
     expires_at=now()-interval '1 minute' WHERE id=$1`,
    [expired.inviteId],
  );
  const expiredProof = await send(
    enroll, enrollPath, await prove(contenders[0], expired.invitation),
  );
  expect(expiredProof.status).toBe(403);
  expect(await expiredProof.json()).toMatchObject({ reason: "invitation_expired" });

  const { DELETE: cancel } = await import("../[inviteId]/route");
  const cancelledInvite = await (await create()).json();
  expect(
    (
      await cancel(
        new Request(
          origin +
            "/api/admin/execution-hosts/invitations/" +
            cancelledInvite.inviteId,
          {
            method: "DELETE",
            headers: { origin, "if-match": '"1"' },
          },
        ),
        { params: Promise.resolve({ inviteId: cancelledInvite.inviteId }) },
      )
    ).status,
  ).toBe(200);
  const cancelledProof = await send(
    enroll,
    enrollPath,
    await prove(contenders[0], cancelledInvite.invitation),
  );
  expect(cancelledProof.status).toBe(403);
  expect(await cancelledProof.json()).toMatchObject({
    reason: "invitation_cancelled",
  });

  const { POST: revoke } =
    await import("@/app/api/admin/execution-hosts/[id]/revoke/route");
  await database.pool.query(
    `INSERT INTO execution_host_delivery
     (host_id,generation,credential_generation,session_id,boot_id,gateway_id,mode,attempt_id,attempt_digest,successor_public_key,last_contact_at,expires_at)
     VALUES ($1,1,1,$2,'fixture-boot','fixture-gateway','httpsPoll',$3,$4,'fixture-key',now(),now()+interval '1 minute')`,
    [credential.hostId, randomUUID(), randomUUID(), "a".repeat(64)],
  );
  const { POST: rotate } =
    await import("@/app/api/execution-host/v1/credentials/rotate/route");
  const renewal = generateKeyPairSync("ed25519");
  const successorPublicKey = renewal.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const rotationAttemptId = randomUUID();
  async function rotateWith(
    kind: "begin" | "confirm" | "recover",
    credentialId: string,
    generation: string,
    key: typeof renewal.privateKey,
  ): Promise<Response> {
    const action = {
      begin: "beginRotation",
      confirm: "confirmRotation",
      recover: "recoverRotation",
    }[kind];
    const offered = await send(challenge, challengePath, {
      instanceId,
      attemptId: rotationAttemptId,
      action,
    });
    expect(offered.status).toBe(200);
    const { challengeId, nonce } = await offered.json();
    const bytes = Buffer.from(
      JSON.stringify([
        "maister-execution-host-proof-v1",
        action,
        "POST",
        "/api/execution-host/v1/credentials/rotate",
        instanceId,
        origin,
        challengeId,
        nonce,
        rotationAttemptId,
        credential.hostId,
        credentialId,
        generation,
        kind === "begin" ? successorPublicKey : "",
      ]),
    );
    return rotate(
      new Request(origin + "/api/execution-host/v1/credentials/rotate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ehp1.${instanceId}.${credential.hostId}.${credentialId}.${generation}`,
        },
        body: JSON.stringify({
          kind,
          attemptId: rotationAttemptId,
          challengeId,
          signature: sign(null, bytes, key).toString("base64url"),
          ...(kind === "begin" ? { successorPublicKey } : {}),
        }),
      }),
    );
  }
  const begin = await rotateWith(
    "begin",
    credential.credentialId,
    "1",
    contenders[winnerIndex].privateKey,
  );
  expect(begin.status).toBe(200);
  const pending = await begin.json();
  expect(pending).toMatchObject({
    kind: "pending",
    attemptId: rotationAttemptId,
    credentialGeneration: "2",
  });
  expect(
    await (
      await rotateWith(
        "begin",
        credential.credentialId,
        "1",
        contenders[winnerIndex].privateKey,
      )
    ).json(),
  ).toEqual(pending);
  const confirmation = await rotateWith(
    "confirm",
    pending.credentialId,
    "2",
    renewal.privateKey,
  );
  expect(confirmation.status).toBe(200);
  const recoveredRotation = await rotateWith(
    "recover",
    pending.credentialId,
    "2",
    renewal.privateKey,
  );
  expect(recoveredRotation.status).toBe(200);
  expect(await recoveredRotation.json()).toEqual(await confirmation.json());
  expect(
    (
      await rotateWith(
        "begin",
        credential.credentialId,
        "1",
        contenders[winnerIndex].privateKey,
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await database.pool.query(
        "SELECT generation, closed_at IS NOT NULL AS closed FROM execution_host_delivery WHERE host_id=$1",
        [credential.hostId],
      )
    ).rows,
  ).toEqual([{ generation: "1", closed: true }]);
  const { POST: offerSession } =
    await import("@/app/api/execution-host/v1/sessions/route");
  const offerHello: ExecutionHostHello = {
    helloVersion: 1,
    instanceId,
    hostKey,
    storeId,
    observationId: randomUUID(),
    bootId: "new-boot",
    supportedWireVersions: [1],
    capabilities: ["health"],
    ownerSlots: 2,
    supervisor: {
      release: "2.1.0",
      buildId: "actual-host-build",
      revision: "a".repeat(40),
    },
    backend: { id: "host-process", version: "1" },
    daemonEnvironment: {
      os: "linux",
      version: "24.04",
      arch: "arm64",
      substrate: "OpenStack VM",
    },
    executionEnvironment: {
      os: "linux",
      version: "24.04",
      arch: "arm64",
      substrate: "OpenStack VM",
    },
  };
  async function makeOffer(
    hello: typeof offerHello,
    mode: "wss" | "httpsPoll" = "wss",
  ) {
    const attemptId = randomUUID();
    const action = "authenticate";
    const response = await send(challenge, challengePath, {
      action,
      attemptId,
      instanceId,
    });
    expect(response.status).toBe(200);
    const { challengeId, nonce } = await response.json();
    const witness = createHash("sha256")
      .update(canonicalCommandJson({ mode, hello }))
      .digest("hex");
    const bytes = Buffer.from(
      JSON.stringify([
        "maister-execution-host-proof-v1",
        action,
        "POST",
        "/api/execution-host/v1/sessions",
        instanceId,
        origin,
        challengeId,
        nonce,
        attemptId,
        credential.hostId,
        pending.credentialId,
        "2",
        witness,
      ]),
    );
    const proof = {
      kind: "offer",
      mode,
      hello,
      attemptId,
      challengeId,
      signature: sign(null, bytes, renewal.privateKey).toString("base64url"),
    };
    return () =>
      offerSession(
        new Request(origin + "/api/execution-host/v1/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ehp1.${instanceId}.${credential.hostId}.${pending.credentialId}.2`,
          },
          body: JSON.stringify(proof),
        }),
      );
  }
  expect(
    (await (await makeOffer({ ...offerHello, storeId: randomUUID() }))())
      .status,
  ).toBe(409);
  const incompatible = await (
    await makeOffer({ ...offerHello, supportedWireVersions: [8] })
  )();
  expect(incompatible.status).toBe(426);
  expect(await incompatible.json()).toMatchObject({
    reason: "incompatible_wire_version",
    supportedWireVersions: [1],
  });
  const legacyPollOffer = await (
    await makeOffer(
      {
        ...offerHello,
        observationId: randomUUID(),
        capabilities: ["health", "cancelPrompt"],
        transportFallback: {
          reason: "upgrade_unavailable_observed",
          observedStatus: 403,
        },
      },
      "httpsPoll",
    )
  )();
  expect(legacyPollOffer.status).toBe(200);
  const legacyPoll = await legacyPollOffer.json();
  expect(legacyPoll).toMatchObject({
    mode: "httpsPoll",
    effectiveOperations: ["health"],
  });
  const offer = await makeOffer(offerHello);
  const prepared = await offer();
  expect(prepared.status).toBe(200);
  const plan = await prepared.json();
  expect(plan).toMatchObject({
    kind: "offer",
    mode: "wss",
    negotiatedWireVersion: 1,
  });
  expect((await offer()).status).toBe(401);
  expect(
    (
      await database.pool.query(
        "SELECT hello FROM execution_host_session_offers WHERE id=$1",
        [plan.offerId],
      )
    ).rows,
  ).toEqual([{ hello: offerHello }]);
  const { createExecutionHostWssGateway } =
    await import("@/lib/execution-host/transports/wss-gateway");
  const gateways = [
    createExecutionHostWssGateway(database.db),
    createExecutionHostWssGateway(database.db),
  ];
  const listeners = gateways.map((gateway) => {
    const server = httpServer();
    server.on(
      "upgrade",
      (request, socket, head) => void gateway.upgrade(request, socket, head),
    );
    return server;
  });
  try {
    const ports = await Promise.all(listeners.map(listenLoopback));
    const attach = async (port: number, offerId: string) => {
      const wire = new WebSocket(
        `ws://127.0.0.1:${port}/api/execution-host/v1/channel`,
        "maister.execution-host.v1",
        {
          headers: { authorization: `Bearer eho1.${offerId}` },
        },
      );
      const [[response]] = await Promise.all([
        once(wire, "upgrade"),
        once(wire, "open"),
      ]);
      const attachmentId: unknown = response.headers["x-maister-attachment-id"];
      if (typeof attachmentId !== "string")
        throw new Error("WSS did not return an attachment identifier");
      return { wire, attachmentId };
    };
    const successor = generateKeyPairSync("ed25519");
    const replacement = generateKeyPairSync("ed25519");
    const successorPublicKey = successor.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url");
    const replacementPublicKey = replacement.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url");
    const activate = async (
      offerId: string,
      attachmentId: string | undefined,
      attemptId: string,
      handover?: ExecutionDeliveryHandover,
    ) => {
      const offered = await send(challenge, challengePath, {
        instanceId,
        action: "authenticate",
        attemptId,
      });
      expect(offered.status).toBe(200);
      const { challengeId, nonce } = await offered.json();
      const body = {
        kind: handover ? "handover" : "activate",
        offerId,
        ...(attachmentId ? { attachmentId } : {}),
        successorPublicKey: handover
          ? replacementPublicKey
          : successorPublicKey,
        ...(handover ?? {}),
      };
      const witness = createHash("sha256")
        .update(canonicalCommandJson(body))
        .digest("hex");
      const bytes = Buffer.from(
        JSON.stringify([
          "maister-execution-host-proof-v1",
          "authenticate",
          "POST",
          "/api/execution-host/v1/sessions",
          instanceId,
          origin,
          challengeId,
          nonce,
          attemptId,
          credential.hostId,
          pending.credentialId,
          "2",
          witness,
        ]),
      );
      return offerSession(
        new Request(origin + "/api/execution-host/v1/sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ehp1.${instanceId}.${credential.hostId}.${pending.credentialId}.2`,
          },
          body: JSON.stringify({
            ...body,
            attemptId,
            challengeId,
            signature: sign(null, bytes, renewal.privateKey).toString(
              "base64url",
            ),
          }),
        }),
      );
    };
    const legacyActive = await activate(
      legacyPoll.offerId,
      undefined,
      randomUUID(),
    );
    expect(legacyActive.status).toBe(200);
    const legacySession = await legacyActive.json();
    const sessionScope = {
      sessionId: legacySession.sessionId,
      generation: legacySession.generation,
    };
    const { POST: receive } =
      await import("@/app/api/execution-host/v1/receive/route");
    const { POST: submit } =
      await import("@/app/api/execution-host/v1/send/route");
    const serverClock =
      Date.parse(legacySession.serverTime) - performance.now();
    function requestForPoll(
      action: "receive" | "send",
      body: unknown,
      signal: AbortSignal,
    ): Request {
      return new Request(`${origin}/api/execution-host/v1/${action}`, {
        method: "POST",
        headers: {
          authorization: deliveryAuthorization(
            sessionScope,
            action,
            serverClock + performance.now(),
            body,
            successor.privateKey,
          ),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });
    }
    const stopPolling = new AbortController();
    const pollNonce = randomUUID();
    let idle = receive(
      requestForPoll(
        "receive",
        { ...sessionScope, pollNonce },
        stopPolling.signal,
      ),
    );
    const heartbeat = (async () => {
      while (!stopPolling.signal.aborted) {
        await delay(5_000, undefined, { signal: stopPolling.signal });
        expect(
          (
            await submit(
              requestForPoll(
                "send",
                { ...sessionScope, frames: [] },
                stopPolling.signal,
              ),
            )
          ).status,
        ).toBe(204);
      }
    })().catch((error: unknown) => {
      if (!stopPolling.signal.aborted) throw error;
    });
    try {
      await vi.waitFor(async () => {
        const result = await database.pool.query<{ poll_nonce: string }>(
          "select poll_nonce from execution_host_delivery where host_id=$1",
          [credential.hostId],
        );
        expect(result.rows[0]?.poll_nonce).toBe(pollNonce);
      });
      const duplicate = await receive(
        requestForPoll(
          "receive",
          { ...sessionScope, pollNonce: randomUUID() },
          stopPolling.signal,
        ),
      );
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({
        reason: "receive_already_held",
      });
      const superseded = idle;
      idle = receive(
        requestForPoll(
          "receive",
          {
            ...sessionScope,
            pollNonce: randomUUID(),
            previousPollNonce: pollNonce,
          },
          stopPolling.signal,
        ),
      );
      expect((await superseded).status).toBe(409);
      const idleReply = await Promise.race([
        idle,
        heartbeat.then(() => {
          throw new Error("The polling heartbeat stopped early");
        }),
      ]);
      expect(idleReply.status).toBe(204);
      expect(await idleReply.text()).toBe("");
    } finally {
      stopPolling.abort();
      await idle;
      await heartbeat;
    }
    const freshPlan = await (
      await (
        await makeOffer({ ...offerHello, observationId: randomUUID(), capabilities: [...offerHello.capabilities, LOCAL_SLOT_CLAIMS_CAPABILITY] })
      )()
    ).json();
    const activeSocket = await attach(ports[1], freshPlan.offerId);
    const handover = {
      expectedGeneration: sessionScope.generation,
      previousProof: sign(
        null,
        deliveryHandoverProofBytes({
          instanceId,
          hostId: credential.hostId,
          current: sessionScope,
          offerId: freshPlan.offerId,
          attachmentId: activeSocket.attachmentId,
          successorPublicKey: replacementPublicKey,
        }),
        successor.privateKey,
      ).toString("base64url"),
    };
    const forged = await activate(
      freshPlan.offerId,
      activeSocket.attachmentId,
      randomUUID(),
      {
        ...handover,
        previousProof: `${handover.previousProof[0] === "A" ? "B" : "A"}${handover.previousProof.slice(1)}`,
      },
    );
    expect(forged.status).toBe(403);
    expect(await forged.json()).toMatchObject({
      reason: "invalid_handover_proof",
    });
    const retiredReceive = AbortSignal.timeout(6_000);
    const heldNonce = randomUUID();
    const heldPoll = receive(
      requestForPoll(
        "receive",
        { ...sessionScope, pollNonce: heldNonce },
        retiredReceive,
      ),
    );
    await vi.waitFor(async () => {
      const result = await database.pool.query<{ poll_nonce: string }>(
        "select poll_nonce from execution_host_delivery where host_id=$1",
        [credential.hostId],
      );
      expect(result.rows[0]?.poll_nonce).toBe(heldNonce);
    });
    const attempt = randomUUID();
    const activated = await activate(
      freshPlan.offerId,
      activeSocket.attachmentId,
      attempt,
      handover,
    );
    expect(activated.status).toBe(200);
    const active = await activated.json();
    expect(active).toMatchObject({
      kind: "active",
      generation: "3",
      activeMode: "wss",
      negotiatedWireVersion: 1,
    });
    const { POST: slotReleases } = await import("@/app/api/execution-host/v1/slot-releases/route");
    const activeScope = { sessionId: active.sessionId, generation: active.generation };
    const freeAssignmentId = randomUUID();
    const busyAssignmentId = randomUUID();
    const foreignAssignmentId = randomUUID();
    const project = await seedProjectRow(database.db);
    const [freeRunId, busyRunId, foreignRunId] = await Promise.all(Array.from({ length: 3 }, () =>
      seedRun(database.db, { projectId: project.id })));
    const foreignHostId = randomUUID();
    await database.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
        VALUES (${foreignHostId},${`eh_${foreignHostId}`},'Different host','outbound','{"kind":"outbound"}')`);
      await tx.execute(sql`INSERT INTO execution_assignments (id,run_id,execution_host_id,epoch,state,placement_reason,ended_at,released_reason)
        VALUES (${freeAssignmentId},${freeRunId},${credential.hostId},1,'released','launch',now(),'completed'),
               (${busyAssignmentId},${busyRunId},${credential.hostId},1,'released','launch',now(),'manual'),
               (${foreignAssignmentId},${foreignRunId},${foreignHostId},1,'released','launch',now(),'completed')`);
      await tx.insert(executionCommands).values({ id: randomUUID(), runId: busyRunId, executionAssignmentId: busyAssignmentId,
        executionHostId: credential.hostId, assignmentEpoch: 1, kind: "session.create", state: "accepted", attempts: 1, maxAttempts: 3 });
    });
    const held = [freeAssignmentId, busyAssignmentId, foreignAssignmentId, randomUUID()];
    const makeSlotRequest = (scope: typeof activeScope, signer: typeof replacement.privateKey): Request => {
      const body = { ...scope, held };
      return new Request(`${origin}/api/execution-host/v1/slot-releases`, {
        method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", authorization: deliveryAuthorization(scope, "slotReleases",
          serverClock + performance.now(), body, signer) },
      });
    };
    expect((await slotReleases(makeSlotRequest(sessionScope, successor.privateKey))).status).toBe(409);
    const released = await slotReleases(makeSlotRequest(activeScope, replacement.privateKey));
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ ...activeScope, released: [freeAssignmentId] });
    const { GET: currentSession } =
      await import("@/app/api/execution-host/v1/sessions/current/route");
    const recover = (
      activationAttempt: string,
      key: typeof replacement.privateKey,
    ) =>
      currentSession(
        new Request(`${origin}/api/execution-host/v1/sessions/current`, {
          headers: {
            authorization: currentSessionAuthorization(
              {
                instanceId,
                hostId: credential.hostId,
                attemptId: activationAttempt,
              },
              serverClock + performance.now(),
              key,
            ),
          },
        }),
      );
    expect((await recover(attempt, successor.privateKey)).status).toBe(401);
    expect((await recover(randomUUID(), replacement.privateKey)).status).toBe(
      404,
    );
    const recovered = await recover(attempt, replacement.privateKey);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      sessionId: active.sessionId,
      generation: "3",
    });
    expect((await heldPoll).status).toBe(409);
    expect(
      (
        await submit(
          requestForPoll(
            "send",
            { ...sessionScope, frames: [] },
            retiredReceive,
          ),
        )
      ).status,
    ).toBe(409);
    const otherOffer = await (
      await (
        await makeOffer({ ...offerHello, bootId: "duplicate-boot" })
      )()
    ).json();
    const otherSocket = await attach(ports[0], otherOffer.offerId);
    const rejected = await activate(
      otherOffer.offerId,
      otherSocket.attachmentId,
      randomUUID(),
    );
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      reason: "duplicate_host_connection",
    });
    const replay = await activate(
      freshPlan.offerId,
      activeSocket.attachmentId,
      attempt,
      handover,
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      sessionId: active.sessionId,
      generation: "3",
    });
    const streamId = randomUUID();
    await database.db.insert(executionEventStreams).values({
      id: randomUUID(), executionHostId: credential.hostId, streamId, state: "active",
      lastReceivedSequence: 8n, lastContiguousSequence: 8n, lastAckConfirmedSequence: 8n,
    });
    const restored = await (await (await makeOffer({
      ...offerHello, bootId: "restored-same-store", observationId: randomUUID(),
      capabilities: ["health", "diagnostics", "getCommandReceipt", "cancelPrompt", "streamRuntimeEvents"],
      outboxContinuity: { streamId, nextSequence: "6", acknowledgedThrough: "5" },
    }))()).json();
    const restoredSocket = await attach(ports[0], restored.offerId);
    const restoredAttempt = randomUUID();
    const restoredActivation = await activate(restored.offerId, restoredSocket.attachmentId, restoredAttempt, {
      expectedGeneration: active.generation,
      previousProof: sign(null, deliveryHandoverProofBytes({
        instanceId, hostId: credential.hostId, current: activeScope, offerId: restored.offerId,
        attachmentId: restoredSocket.attachmentId, successorPublicKey: replacementPublicKey,
      }), replacement.privateKey).toString("base64url"),
    });
    expect(restoredActivation.status).toBe(200);
    const reconciler = await restoredActivation.json();
    expect(reconciler).toMatchObject({ generation: "4", effectiveOperations: ["health", "diagnostics", "getCommandReceipt"] });
    const { rows: [fenced] } = await database.pool.query(
      `SELECT h.readiness_reason, stream.last_ack_confirmed_sequence, command.state
       FROM execution_hosts h JOIN execution_event_streams stream ON stream.execution_host_id=h.id
       JOIN execution_commands command ON command.execution_host_id=h.id
       WHERE h.id=$1 AND command.execution_assignment_id=$2`, [credential.hostId, busyAssignmentId],
    );
    expect(fenced).toEqual({ readiness_reason: "workload_store_rewound", last_ack_confirmed_sequence: "8", state: "accepted" });
    const closed = once(restoredSocket.wire, "close", {
      signal: AbortSignal.timeout(4000),
    });
    const revokeNow = () =>
      revoke(
        new Request(
          `${origin}/api/admin/execution-hosts/${credential.hostId}/revoke`,
          {
            method: "POST",
            headers: { origin, "if-match": '"2"' },
          },
        ),
        { params: Promise.resolve({ id: credential.hostId }) },
      );
    const revoked = await revokeNow();
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ revision: "3" });
    expect((await recover(restoredAttempt, replacement.privateKey)).status).toBe(403);
    const revokedAt = performance.now();
    expect((await closed)[0]).toBe(1008);
    expect(performance.now() - revokedAt).toBeLessThan(2000);
    expect(await (await revokeNow()).json()).toEqual({ revision: "3" });
    expect(
      (
        await rotateWith(
          "recover",
          pending.credentialId,
          "2",
          renewal.privateKey,
        )
      ).status,
    ).toBe(403);
    const forbidden = await send(
      enroll,
      enrollPath,
      await prove(contenders[winnerIndex]),
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({
      reason: "credential_revoked",
    });
    expect(
      (
        await database.pool.query(
          "SELECT generation, closed_at IS NOT NULL AS closed FROM execution_host_delivery WHERE host_id=$1",
          [credential.hostId],
        )
      ).rows,
    ).toEqual([{ generation: "4", closed: true }]);
  } finally {
    await Promise.all(gateways.map((gateway) => gateway.shutdown()));
    await Promise.all(
      listeners.map(
        (listener) => new Promise<void>((done) => listener.close(() => done())),
      ),
    );
  }
});

it("IT-HEN-01 issues private instance-bound invitations and fences cancellation through the admin routes", async () => {
  const { POST } = await import("../route");
  const { DELETE } = await import("../[inviteId]/route");
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  const url = origin + "/api/admin/execution-hosts/invitations";
  actorId = randomUUID();
  const ownerId = randomUUID();
  await database.pool.query(
    `INSERT INTO users (id, email, role, account_status)
    VALUES ($1, $2, 'member', 'active'), ($3, $4, 'member', 'active')`,
    [actorId, `${actorId}@example.test`, ownerId, `${ownerId}@example.test`],
  );

  const issue = (requestOrigin: string) =>
    POST(
      new Request(url, {
        method: "POST",
        headers: { origin: requestOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          label: "NAT worker",
          owner: { kind: "personal", userId: ownerId },
          ttlSeconds: 60,
        }),
      }),
    );

  expect((await issue(origin)).status).toBe(403);
  await database.pool.query("UPDATE users SET role='admin' WHERE id=$1", [
    actorId,
  ]);
  expect((await issue("https://foreign.example.test")).status).toBe(403);

  const issued = await issue(origin);
  expect(issued.status).toBe(201);
  expect(issued.headers.get("Cache-Control")).toBe("private, no-store");
  expect(issued.headers.get("ETag")).toBe('"1"');
  const { inviteId, invitation, instanceOrigin, expiresAt } =
    await issued.json();
  const {
    rows: [stored],
  } = await database.pool.query(
    `SELECT invite.instance_id, owner_user_id, secret_digest, i.origin, expires_at, issued_at
      FROM execution_host_invitations invite JOIN execution_host_instances i
      ON invite.instance_id=i.instance_id WHERE invite.id=$1`,
    [inviteId],
  );
  expect(instanceOrigin).toBe(origin);
  expect(invitation.split(".").slice(0, 3)).toEqual([
    "eh1",
    stored.instance_id,
    inviteId,
  ]);
  expect(stored.secret_digest).toBe(
    createHash("sha256").update(invitation).digest("hex"),
  );
  expect(stored.owner_user_id).toBe(ownerId);
  expect(stored.origin).toBe(origin);
  expect(stored.expires_at.toISOString()).toBe(expiresAt);
  expect(stored.expires_at.getTime() - stored.issued_at.getTime()).toBe(60_000);

  const cancel = (revision: string) =>
    DELETE(
      new Request(`${url}/${inviteId}`, {
        method: "DELETE",
        headers: { origin, "if-match": revision },
      }),
      { params: Promise.resolve({ inviteId }) },
    );
  expect((await cancel('"2"')).status).toBe(409);
  const cancelled = await cancel('"1"');
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ revision: "2" });
  expect(await (await cancel('"1"')).json()).toEqual({ revision: "2" });
  await database.pool.query(
    "UPDATE users SET account_status='disabled' WHERE id=$1",
    [actorId],
  );
  expect((await cancel('"1"')).status).toBe(403);
});

it("IT-ONB-03 IT-EDGE-ONB-03 IT-EDGE-ONB-04 recovers a committed credential without the invitation after issuer deactivation", async () => {
  const { POST: issue } = await import("../route");
  const { POST: challenge } = await import("@/app/api/execution-host/v1/challenge/route");
  const { POST: enroll } = await import("@/app/api/execution-host/v1/enroll/route");
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  actorId = randomUUID();
  const ownerId = randomUUID();
  await database.pool.query(
    `INSERT INTO users (id,email,role,account_status) VALUES
      ($1,$1||'@example.test','admin','active'), ($2,$2||'@example.test','member','active')`,
    [actorId, ownerId],
  );
  const send = (route: (request: Request) => Promise<Response>, path: string, body: unknown) =>
    route(new Request(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
  const issued = await send(issue, "/api/admin/execution-hosts/invitations", {
    label: "Onboarding receipt recovery", owner: { kind: "personal", userId: ownerId },
  });
  expect(issued.status).toBe(201);
  const { invitation, inviteId } = await issued.json();
  const [, instanceId] = invitation.split(".");
  const invitationDigest = createHash("sha256").update(invitation).digest("hex");
  const identity = { instanceId, attemptId: randomUUID(), hostKey: "eh_" + randomUUID(), storeId: randomUUID() };
  const key = generateKeyPairSync("ed25519");
  const publicKey = key.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  async function prove(action: "enroll" | "recoverEnrollment", path: string, attemptId = identity.attemptId) {
    const pending = await send(challenge, "/api/execution-host/v1/challenge", {
      instanceId, action, attemptId,
    });
    expect(pending.status).toBe(200);
    const { challengeId, nonce } = await pending.json();
    const bytes = JSON.stringify(["maister-execution-host-proof-v1", action, "POST", path,
      instanceId, origin, challengeId, nonce, attemptId, identity.hostKey,
      identity.storeId, invitationDigest, publicKey]);
    return {
      ...identity, attemptId, challengeId, publicKey,
      signature: sign(null, Buffer.from(bytes), key.privateKey).toString("base64url"),
    };
  }
  const path = "/api/execution-host/v1/enroll/recover";
  const { POST: recover } = await import("@/app/api/execution-host/v1/enroll/recover/route");
  const beforeCommit = await send(recover, path, { ...(await prove("recoverEnrollment", path)), invitationDigest });
  expect(beforeCommit.status).toBe(409);
  expect(await beforeCommit.json()).toMatchObject({ reason: "enrollment_pending_redemption" });
  const enrollPath = "/api/execution-host/v1/enroll";
  const started = await send(enroll, enrollPath, { ...(await prove("enroll", enrollPath)), invitation });
  expect(started.status).toBe(201);
  const committed = await started.json();
  await database.pool.query("UPDATE execution_host_invitations SET issued_at=now()-interval '2 minutes', consumed_at=now()-interval '90 seconds', expires_at=now()-interval '1 minute' WHERE id=$1", [inviteId]);
  await database.pool.query("UPDATE users SET account_status='disabled' WHERE id=$1", [actorId]);

  const spentProof = { ...(await prove("recoverEnrollment", path, randomUUID())), invitationDigest };
  const spent = await send(recover, path, spentProof);
  expect(spent.status).toBe(409);
  expect(await spent.json()).toMatchObject({ reason: "invitation_already_used" });
  expect((await send(recover, path, spentProof)).status).toBe(401);
  const proof = { ...(await prove("recoverEnrollment", path)), invitationDigest };
  const reply = await send(recover, path, proof);
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual(committed);
  expect((await send(recover, path, proof)).status).toBe(401);
  const second = await send(recover, path, { ...(await prove("recoverEnrollment", path)), invitationDigest });
  expect(await second.json()).toEqual(committed);
  await database.pool.query("UPDATE users SET account_status='disabled' WHERE id=$1", [ownerId]);
  const ownerProof = { ...(await prove("recoverEnrollment", path)), invitationDigest };
  const refused = await send(recover, path, ownerProof);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ reason: "host_owner_inactive" });
  expect((await send(recover, path, ownerProof)).status).toBe(401);
  await database.pool.query("UPDATE users SET account_status='active' WHERE id=$1", [ownerId]);
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.update(executionHostEnrollments).set({ credentialRevokedAt: new Date() })
      .where(eq(executionHostEnrollments.hostId, committed.hostId));
  });
  const revokedProof = { ...(await prove("recoverEnrollment", path)), invitationDigest };
  const revoked = await send(recover, path, revokedProof);
  expect(revoked.status).toBe(403);
  expect(await revoked.json()).toMatchObject({ reason: "credential_revoked" });
  expect((await send(recover, path, revokedProof)).status).toBe(401);
  expect((await database.pool.query(
    "SELECT id FROM execution_host_credentials WHERE host_id=$1", [committed.hostId],
  )).rows).toEqual([{ id: committed.credentialId }]);
}, 30_000);
