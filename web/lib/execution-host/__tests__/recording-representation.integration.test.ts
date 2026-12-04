import type { Db } from "../db";

import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";

import SwaggerParser from "@apidevtools/swagger-parser";
import { chromium } from "@playwright/test";
import { eq } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";

import {
  InvalidRecording,
  validateRecording,
} from "../../../../runtime/recording-media";
import { projectMembers, users } from "@/lib/db/schema";
import { issueToken } from "@/lib/tokens/issue";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { startRealSupervisor, useRealSupervisorUrl as pinRealSupervisorUrl } from "@/test-support/real-supervisor";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import { mintAssignment } from "../assignments";
import { createExecutionHosts } from "../client";
import { defaultTransport } from "../default-transport";
import { ingestRuntimeEvent } from "../events/ingest";
import { projectCanonicalRuntimeObjects } from "../events/runtime-object-projector";
import { bindMediaPublicationSeal, reserveMediaPublication } from "../media-publication-evidence";
import { ensureLocalExecutionHost, resetRegistrarStateForTests } from "../registrar";
import { primeResolverForTests, resetResolverForTests } from "../resolver";
import { publishRuntimeObject } from "../runtime-objects";

const session = vi.hoisted(() => ({ userId: "" }));
let db: Db;
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.userId } }) }));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const webRepresentations = [
  "/api/runs/{runId}/attachments/{attachmentId}/representations/{kind}",
  "/api/librarian/cards/{cardId}/attachments/{attachmentId}/representations/{kind}",
  "/api/space-discussions/{discussionId}/messages/{messageId}/question/attachments/{attachmentId}/representations/{kind}",
  "/api/runs/{runId}/artifacts/{artifactId}/representation",
  "/api/runs/{runId}/changes/media",
];

type DocumentedParameter = { in: string; name: string };
type DocumentedRepresentation = {
  parameters?: DocumentedParameter[];
  get: {
    parameters?: DocumentedParameter[];
    responses: Record<
      string,
      {
        headers?: Record<string, unknown>;
        content?: Record<string, { schema: { type: string; format: string } }>;
      }
    >;
  };
};

type RecordingResponses = {
  full: Response;
  suffix: Response;
  refused: Response;
};

async function assertRecordingContracts(web: RecordingResponses, personal: RecordingResponses): Promise<void> {
  const recordingHeaders = [
    "accept-ranges",
    "etag",
    "repr-digest",
    "content-length",
    "content-range",
    "content-digest",
    "content-disposition",
  ];
  const documents = [
    { file: "web.openapi.yaml", paths: webRepresentations, responseSet: web },
    {
      file: "external/operations.openapi.yaml",
      paths: [
        "/api/v1/ext/runs/{runId}/attachments/{attachmentId}/representations/{kind}",
      ],
      responseSet: personal,
    },
  ];

  for (const { file, paths, responseSet } of documents) {
    const api = await SwaggerParser.dereference(resolve("../docs/api", file));
    const documented = api.paths as unknown as Record<
      string,
      DocumentedRepresentation
    >;

    for (const path of paths) {
      const operation = documented[path];
      const parameters = [
        ...(operation.parameters ?? []),
        ...(operation.get.parameters ?? []),
      ];

      expect(parameters, path).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Range", in: "header" }),
          expect.objectContaining({ name: "If-Range", in: "header" }),
        ]),
      );
      for (const response of Object.values(responseSet)) {
        const contract = operation.get.responses[String(response.status)];

        expect(contract, `${path} HTTP ${response.status}`).toBeDefined();
        const headerNames = Object.keys(contract.headers ?? {}).map((name) =>
          name.toLowerCase(),
        );

        for (const name of recordingHeaders) {
          if (response.headers.has(name))
            expect(headerNames, `${path} HTTP ${response.status}`).toContain(
              name,
            );
        }
        if (response.status === 416) continue;
        const binary = { schema: { type: "string", format: "binary" } };

        expect(response.headers.get("content-type")).toBe("video/webm");
        expect(contract.content, path).toMatchObject({
          "video/webm": binary,
          "video/mp4": binary,
        });
      }
    }
  }
}

async function publishRecordingFixture(bytes: Buffer) {
  const database = await startMainPostgresTestDb({ databaseName: "r3_recording_representations" });
  onTestFinished(() => database.stop());
  db = database.db as Db;
  const supervisor = await startRealSupervisor();
  const restore = pinRealSupervisorUrl(supervisor.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
  onTestFinished(async () => { restore(); resetResolverForTests(); resetRegistrarStateForTests(); await supervisor.stop(); });
  const transport = defaultTransport();
  const registration = await ensureLocalExecutionHost({ db, transport });
  if (registration.status !== "registered") throw new Error("Recording supervisor did not register");
  primeResolverForTests(registration.host);

  const { id: projectId } = await seedProjectRow(database.db);
  const runId = await seedRun(database.db, { projectId, runKind: "flow" });
  const userId = randomUUID();
  session.userId = userId;
  await db.insert(users).values({ id: userId, email: "recording-preview@example.test", accountStatus: "active" });
  await db.insert(projectMembers).values({ projectId, userId, role: "member" });
  const token = await issueToken({ projectId: null, ownerUserId: userId, name: "Recording reader",
    tokenKind: "user", scopes: ["runs:media:read"] }, db);
  const assignment = await db.transaction((tx) => mintAssignment(tx, { runId, hostId: registration.host.id, reason: "launch" }));
  const client = await createExecutionHosts({ db, transport }).forAssignment(assignment);
  const name = "layout.webm";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const intent = await reserveMediaPublication(db, {
    runId, producerScope: "recorded-output", intentKey: name, requestDigest: sha256,
    source: { kind: "named_output", attemptId: randomUUID(), outputName: name, displayName: name },
  });
  await publishRuntimeObject({ client, objectId: intent.reservedObjectId, kind: "generated_artifact",
    logicalName: name, mimeType: "video/webm", retentionClass: "run", bytes });
  for await (const event of transport.streamRuntimeEvents({ signal: AbortSignal.timeout(5_000) })) {
    await ingestRuntimeEvent({ db, executionHostId: registration.host.id, envelope: event });
    await projectCanonicalRuntimeObjects({ db, runId });
    if (event.eventType === "runtime_object.available") break;
  }
  await db.transaction((tx) => bindMediaPublicationSeal(tx, intent, {
    generation: 1, sha256, sizeBytes: BigInt(bytes.length), verifiedMediaType: "video/webm",
  }));
  return { runId, attachmentId: intent.id, userId, token: token.secret };
}

it("E2E-MRV-07 E2E-MRV-08 validates a finalized Playwright recording and plays and seeks in Chromium", async () => {
  const directory = await mkdtempReal("r3-recordings-");
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const capture = await browser.newContext({
    viewport: { width: 480, height: 300 },
    recordVideo: { dir: directory, size: { width: 480, height: 300 } },
  });
  const demo = await capture.newPage();
  await demo.setContent("<main><h1>Initial layout</h1><button>Compare</button></main>");
  await demo.getByRole("button", { name: "Compare" }).click();
  await demo.locator("h1").evaluate((heading) => { heading.textContent = "Proposed layout"; });
  await demo.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1600)));
  const video = demo.video();
  if (!video) throw new Error("Playwright recording did not start");
  await capture.close();
  const bytes = await readFile(await video.path());
  expect(validateRecording(bytes, "video/webm")).toMatch(/^vp[89]$/);
  expect(() => validateRecording(bytes.subarray(0, bytes.length - 1), "video/webm")).toThrow(InvalidRecording);
  const { runId, attachmentId, userId, token } = await publishRecordingFixture(bytes);
  const browserPath = `/api/runs/${runId}/attachments/${attachmentId}/representations/preview`;
  const personalPath = `/api/v1/ext/runs/${runId}/attachments/${attachmentId}/representations/preview`;
  const [{ GET: getBrowserMedia }, { GET: getPersonalMedia }] = await Promise.all([
    import("@/app/api/runs/[runId]/attachments/[attachmentId]/representations/[kind]/route"),
    import("@/app/api/v1/ext/runs/[runId]/attachments/[attachmentId]/[[...tail]]/route"),
  ]);
  const intervals: Array<string | undefined> = [];
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.url === "/") {
      outgoing.writeHead(200, { "Content-Type": "text/html" });
      outgoing.end(`<video aria-label="Recorded layout" controls preload="metadata" src="${browserPath}"></video>`);
      return;
    }
    try {
      const headers = new Headers();
      for (const name of ["range", "if-range", "authorization"]) {
        const value = incoming.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const request = new Request(new URL(incoming.url ?? "/", "http://localhost"), { headers });
      const common = { runId, attachmentId };
      let response: Response;
      if (incoming.url === browserPath) {
        intervals.push(incoming.headers.range);
        response = await getBrowserMedia(request, { params: Promise.resolve({ ...common, kind: "preview" }) });
      } else if (incoming.url === personalPath) {
        response = await getPersonalMedia(request, { params: Promise.resolve({ ...common, tail: ["representations", "preview"] }) });
      } else {
        response = new Response(null, { status: 404 });
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      outgoing.destroy(error instanceof Error ? error : undefined);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No recording fixture listener");
    const origin = `http://127.0.0.1:${address.port}`;
    const reviewer = await browser.newPage();
    await reviewer.goto(origin);
    const player = reviewer.locator("video");
    await player.evaluate(async (element) => {
      const video = element as HTMLVideoElement;
      video.muted = true;
      await video.play();
    });
    await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0.08);
    const target = await player.evaluate((element) => {
      const video = element as HTMLVideoElement;
      video.pause();
      video.currentTime = video.duration * 0.75;
      return video.currentTime;
    });
    expect(target).toBeGreaterThan(0.65);
    await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).seeking)).toBe(false);
    expect(intervals.some((header) => header?.startsWith("bytes="))).toBe(true);
    const assertRouteResponses = async (path: string, scope: Record<string, string>): Promise<RecordingResponses> => {
      const read = (headers: Record<string, string>) => fetch(origin + path, { headers: { ...scope, ...headers } });
      const suffix = await read({ Range: "bytes=-10" });
      expect(suffix.status).toBe(206);
      expect(Buffer.from(await suffix.arrayBuffer())).toEqual(bytes.subarray(-10));
      expect(suffix.headers.get("content-range")).toBe(`bytes ${bytes.length - 10}-${bytes.length - 1}/${bytes.length}`);

      const refused = await read({ Range: `bytes=${bytes.length}-` });
      expect(refused.status).toBe(416);
      expect(refused.headers.get("content-range")).toBe(`bytes */${bytes.length}`);
      expect((await refused.arrayBuffer()).byteLength).toBe(0);

      const full = await read({ Range: "bytes=-10", "If-Range": '"stale-generation"' });
      expect(full.status).toBe(200);
      expect(full.headers.has("content-range")).toBe(false);
      expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
      return { full, suffix, refused };
    };
    const personalHeaders = { Authorization: `Bearer ${token}` };
    await assertRecordingContracts(await assertRouteResponses(browserPath, {}),
      await assertRouteResponses(personalPath, personalHeaders));
    await db.delete(projectMembers).where(eq(projectMembers.userId, userId));
    for (const [path, headers] of [[browserPath, {}], [personalPath, personalHeaders]] as const) {
      const revoked = await fetch(origin + path, { headers });
      expect(revoked.status).toBe(404);
      expect(revoked.headers.has("etag")).toBe(false);
    }
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}, 90_000);
