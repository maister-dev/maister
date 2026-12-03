import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { artifactInstances, projectMembers, projects } from "@/lib/db/schema";
import { issueToken } from "@/lib/tokens/issue";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let db: Db;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "ext_artifact_preview_test",
  });
  db = database.db;
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("R1-09 serves only authorized bounded artifact text and preserves stale history", async () => {
  const { GET: list } = await import("../route");
  const { GET: read } = await import("../[artifactId]/route");
  const projectId = await seedProject(database.db);
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Done",
  });
  const otherRunId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Done",
  });
  const ownerUserId = await seedActiveUser(database.db);

  await db
    .insert(projectMembers)
    .values({ projectId, userId: ownerUserId, role: "member" });
  const artifactId = randomUUID();
  const privateId = randomUUID();
  const secretId = randomUUID();
  const content = "é".repeat(40_000);

  await db.insert(artifactInstances).values([
    {
      id: artifactId,
      runId,
      kind: "plan",
      visibility: "shared",
      validity: "stale",
      producer: "runner",
      locator: { kind: "inline", text: content },
      sizeBytes: Buffer.byteLength(content),
    },
    {
      id: privateId,
      runId,
      kind: "human_note",
      visibility: "internal",
      validity: "current",
      producer: "human",
      locator: { kind: "inline", text: "private note" },
    },
    {
      id: secretId,
      runId,
      kind: "log",
      visibility: "shared",
      validity: "current",
      producer: "runner",
      locator: {
        kind: "inline",
        text: "-----BEGIN PRIVATE KEY-----\nprivate key material",
      },
    },
  ]);
  const [token, wildcard] = await Promise.all([
    issueToken(
      {
        name: "Artifact reader",
        tokenKind: "user",
        projectId: null,
        ownerUserId,
        scopes: ["runs:artifacts:read"],
      },
      db,
    ),
    issueToken(
      {
        name: "Broad",
        tokenKind: "user",
        projectId: null,
        ownerUserId,
        scopes: ["*"],
      },
      db,
    ),
  ]);
  const request = (id: string, secret: string, artifact?: string) =>
    new NextRequest(
      "http://localhost/api/v1/ext/runs/" +
        id +
        "/artifacts" +
        (artifact ? "/" + artifact : ""),
      { headers: { authorization: "Bearer " + secret } },
    );
  const listArtifacts = (secret: string) =>
    list(request(runId, secret), { params: Promise.resolve({ runId }) });
  const readArtifact = (id: string, artifact: string) =>
    read(request(id, token.secret, artifact), {
      params: Promise.resolve({ runId: id, artifactId: artifact }),
    });

  expect((await listArtifacts(wildcard.secret)).status).toBe(403);
  const page = await listArtifacts(token.secret);

  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("private, no-store");
  const { items } = await page.json();

  expect(
    items.map((item: { artifactId: string }) => item.artifactId).sort(),
  ).toEqual([artifactId, secretId].sort());
  expect(items).toContainEqual({
    artifactId,
    kind: "plan",
    validity: "stale",
    contentType: "text/plain",
    size: Buffer.byteLength(content),
    availability: "available",
    representations: ["text"],
  });
  const received = await readArtifact(runId, artifactId);

  expect(received.status).toBe(200);
  expect((await received.json()).preview).toEqual({
    text: "é".repeat(32768),
    truncated: true,
    bytesReturned: 65536,
    byteLimit: 65536,
  });
  expect((await readArtifact(runId, privateId)).status).toBe(404);
  expect((await readArtifact(otherRunId, artifactId)).status).toBe(404);
  expect((await readArtifact(runId, secretId)).status).toBe(415);
  const root = await mkdtemp(join(tmpdir(), "r1-file-artifact-"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", root);
  try {
    const slug = `fixture-${projectId}`;
    await db.update(projects).set({ slug }).where(eq(projects.id, projectId));
    const directory = join(root, ".maister", slug, "runs", runId, "artifacts");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plan.md"), "Deploy gradually.\n");
    await writeFile(join(root, "outside.md"), "private outside file");
    await symlink(join(root, "outside.md"), join(directory, "alias.md"));
    const fileArtifactId = randomUUID();
    await db.insert(artifactInstances).values({
      id: fileArtifactId, runId, kind: "plan", producer: "runner", visibility: "shared",
      locator: { kind: "file", path: "artifacts/plan.md" },
    });
    const file = await readArtifact(runId, fileArtifactId);

    expect(file.status).toBe(409);
    expect(await file.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "artifact_revision_unsealed" },
    });
    const { captureExternalArtifactText } =
      await import("@/lib/flows/graph/artifact-content");
    const { recordCurrentArtifact } =
      await import("@/lib/flows/graph/artifact-store");
    const source = { projectSlug: slug, runId, runtimeRoot: root };
    const artifact = {
      runId,
      nodeId: "rollout",
      artifactDefId: "plan",
      kind: "plan",
      producer: "runner",
      visibility: "shared",
    } as const;
    const locatorPath = "artifacts/plan.md";
    const first = await captureExternalArtifactText({ ...source, locatorPath });

    expect(first?.text).toBe("Deploy gradually.\n");
    await recordCurrentArtifact(
      {
        ...artifact,
        id: "plan-first",
        locator: {
          kind: "file",
          path: locatorPath,
          externalTextPreview: first,
        },
      },
      db,
    );
    await writeFile(
      join(directory, "plan.md"),
      "Different output from a later attempt.\n",
    );
    const second = await captureExternalArtifactText({
      ...source,
      locatorPath,
    });

    expect(second?.text).toBe("Different output from a later attempt.\n");
    for (const id of ["plan-first", "plan-second"])
      await recordCurrentArtifact(
        {
          ...artifact,
          id,
          locator: {
            kind: "file",
            path: locatorPath,
            externalTextPreview: second,
          },
        },
        db,
      );
    expect(
      await (await readArtifact(runId, "plan-first")).json(),
    ).toMatchObject({
      artifact: { validity: "superseded" },
      preview: { text: "Deploy gradually.\n" },
    });
    expect(
      await (await readArtifact(runId, "plan-second")).json(),
    ).toMatchObject({
      artifact: { validity: "current" },
      preview: { text: "Different output from a later attempt.\n" },
    });
    expect(
      await captureExternalArtifactText({
        ...source,
        locatorPath: "artifacts/alias.md",
      }),
    ).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
  await db
    .update(projectMembers)
    .set({ role: "viewer" })
    .where(eq(projectMembers.userId, ownerUserId));
  expect((await readArtifact(runId, artifactId)).status).toBe(404);
});
