import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve, sep } from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { POST as postSpecialistAssignment } from "@/app/api/specialist-assignments/route";
import { GET as getSpecialistAttachment } from "@/app/api/specialist-assignments/[assignmentId]/attachments/[attachmentId]/route";
import {
  dialogueAttachments,
  specialistIntakeReceipts,
  specialistRunLinks,
} from "@/lib/db/schema";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { parseAgentDefinition } from "@/lib/agents/definition";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { createCompanyGrants } from "@/lib/company/grants";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import { seedLibrarianPlatform } from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let root: string;
let companyOwner: { kind: "company"; companyId: string };
let liveBindingId: string;
let testHosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
const administratorId = randomUUID();
const requesterId = randomUUID();
const outsiderId = randomUUID();

const sessionState = vi.hoisted(() => ({ userId: null as string | null }));

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: async () => {
      if (!sessionState.userId) {
        throw new MaisterError("UNAUTHENTICATED", "Sign in required");
      }
      return actual.requireActiveUserById(sessionState.userId);
    },
  };
});
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/lib/specialist-assignments/admission-wake", () => ({
  wakePendingSpecialistAssignment: vi.fn(async () => undefined),
}));

async function makePngFile(name: string, r: number): Promise<File> {
  const buf = await sharp({
    create: { width: 14, height: 14, channels: 4, background: { r, g: 70, b: 190, alpha: 1 } },
  })
    .png()
    .toBuffer();
  return new File([new Uint8Array(buf)], name, { type: "image/png" });
}

function makeMultipartRequest(
  payload: Record<string, unknown>,
  files: File[],
  headers: Record<string, string> = { origin: "http://localhost:3000" },
): NextRequest {
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  for (const f of files) form.append("files", f);
  return new NextRequest("http://localhost:3000/api/specialist-assignments", {
    method: "POST",
    headers,
    body: form,
  });
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "specialist_assignment_attachments",
  });
  root = await mkdtemp(join(os.tmpdir(), "specialist-att-"));
  vi.spyOn(os, "homedir").mockReturnValue(root);
  await database.pool.query(
    `INSERT INTO users(id, email, role, account_status)
     VALUES ($1, $2, 'admin', 'active'),
            ($3, $4, 'member', 'active'),
            ($5, $6, 'member', 'active')`,
    [
      administratorId,
      `${administratorId}@example.test`,
      requesterId,
      `${requesterId}@example.test`,
      outsiderId,
      `${outsiderId}@example.test`,
    ],
  );
  const grants = await createCompanyGrants(database.db as unknown as Db, administratorId, {
    principalKind: "user",
    principalId: requesterId,
    actions: [
      "assignments:read",
      "assignments:submit",
      "assignments:update",
      "assignments:cancel",
      "assignments:recover",
    ],
    idempotencyKey: randomUUID(),
  });
  companyOwner = { kind: "company", companyId: grants.page.companyId };
  await createCompanyGrants(database.db as unknown as Db, administratorId, {
    principalKind: "user",
    principalId: administratorId,
    actions: ["specialists:manage", "specialists:read", "assignments:read", "assignments:submit"],
    idempotencyKey: randomUUID(),
  });
  const source = join(root, "rah-specialist-pkg");
  await cp(resolve("test-fixtures/rah-native"), source, {
    recursive: true,
    filter: (p) => !p.split(sep).includes(".git"),
  });
  const defFile = join(source, "maister-agents/evidence-researcher.md");
  const defText = (await readFile(defFile, "utf8")).replace(
    "workspace: none",
    "kind: operational\ncompletion:\n  contract: operational_v1\nspecialist:\n  responsibilities: [Inspect visual evidence]\n  targetClasses: [stand]\nworkspace: none",
  );
  await writeFile(defFile, defText);
  await initRepo(source);
  await git(source, "tag", "-a", "rah/clip-spec-v1", "-m", "Clip specialist fixture");
  const installed = await installPackageRevision({
    source,
    version: "rah/clip-spec-v1",
    db: database.db as unknown as Db,
  });
  await trustPackageRevision({
    packageInstallId: installed.id,
    db: database.db as unknown as Db,
  });
  const pin = (
    await database.pool.query<{ installed_path: string; resolved_revision: string }>(
      "SELECT installed_path, resolved_revision FROM package_installs WHERE id=$1",
      [installed.id],
    )
  ).rows[0]!;
  const agentId = "rah:evidence-researcher";
  const parsed = parseAgentDefinition(
    agentId,
    await readFile(join(pin.installed_path, "maister-agents/evidence-researcher.md"), "utf8"),
  );
  const { runnerId } = await seedLibrarianPlatform(database.db);
  const binding = await createCompanySpecialistBinding(
    database.db as unknown as Db,
    administratorId,
    agentId,
    {
      owner: companyOwner,
      packageInstallId: installed.id,
      packageRevision: pin.resolved_revision,
      definitionSha256: agentDefinitionSha256(parsed),
      enabled: true,
      configuration: {},
      grantActions: ["assignments:read"],
      runnerId,
      idempotencyKey: randomUUID(),
    },
  );
  liveBindingId = binding.specialist.bindingId;
  ({ hosts: testHosts } = await fakeExecutionHosts(database.db as unknown as Db));
}, 180_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("Specialist Assignments clipboard image attachments", () => {
  it("IT-CLIP-11 & IT-EDGE-CLIP-03 & IT-EDGE-CLIP-04 stores multipart attachments without mutating objective_input, preserves legacy digest, enforces 409 conflict, materializes for initial/flow turns, and restricts preview", async () => {
    const db = database.db as unknown as Db;
    sessionState.userId = requesterId;

    // 1. Legacy text-only JSON request preserves exact original contentDigest(parsed.data)
    const textOnlyKey = `text-only-${randomUUID()}`;
    const basePayload = {
      owner: companyOwner,
      specialistBindingId: liveBindingId,
      objective: "Audit dashboard screenshot",
      expectedOutcome: "Return checklist",
      input: "Focus on spacing",
      targetIds: [],
      inputRefs: [],
      constraints: [],
      verification: [],
    };
    const jsonRes = await postSpecialistAssignment(
      new NextRequest("http://localhost:3000/api/specialist-assignments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ ...basePayload, idempotencyKey: textOnlyKey }),
      }),
    );
    const jsonAssignment = await jsonRes.json();
    expect(jsonRes.status, JSON.stringify(jsonAssignment)).toBe(201);
    const [textReceipt] = await database.db
      .select({ requestDigest: specialistIntakeReceipts.requestDigest })
      .from(specialistIntakeReceipts)
      .where(eq(specialistIntakeReceipts.assignmentId, jsonAssignment.id));
    expect(textReceipt?.requestDigest).toBe(contentDigest(basePayload));

    // 2. Multipart POST with pasted PNG stores dialogue_attachments (revision 1) without altering objective_input
    const pngA = await makePngFile("bug.png", 220);
    const pngB = await makePngFile("bug.png", 40);
    const multiKey = `multi-${randomUUID()}`;

    const createRes = await postSpecialistAssignment(
      makeMultipartRequest({ ...basePayload, idempotencyKey: multiKey }, [pngA]),
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    const storedAtts = await database.db
      .select()
      .from(dialogueAttachments)
      .where(eq(dialogueAttachments.specialistAssignmentId, created.id));
    expect(storedAtts).toHaveLength(1);
    expect(storedAtts[0]?.specialistInputRevision).toBe(1);
    const attId = storedAtts[0]!.id;

    // Identical replay -> 200
    const replayRes = await postSpecialistAssignment(
      makeMultipartRequest({ ...basePayload, idempotencyKey: multiKey }, [pngA]),
    );
    expect(replayRes.status).toBe(200);
    const replayed = await replayRes.json();
    expect(replayed.id).toBe(created.id);

    // Same idempotencyKey with different image -> 409 specialist_intake_payload_conflict
    const conflictRes = await postSpecialistAssignment(
      makeMultipartRequest({ ...basePayload, idempotencyKey: multiKey }, [pngB]),
    );
    expect(conflictRes.status).toBe(409);
    const conflictJson = await conflictRes.json();
    expect(conflictJson.details?.reason).toBe("specialist_intake_payload_conflict");

    // 3. Preview endpoint: authorized assignments:read principal -> 200 image/png; outsider -> 404
    sessionState.userId = requesterId;
    const previewOk = await getSpecialistAttachment(
      new NextRequest(
        `http://localhost:3000/api/specialist-assignments/${created.id}/attachments/${attId}`,
      ),
      { params: Promise.resolve({ assignmentId: created.id, attachmentId: attId }) },
    );
    expect(previewOk.status).toBe(200);
    expect(previewOk.headers.get("content-type")).toBe("image/png");
    expect(previewOk.headers.get("content-security-policy")).toContain("sandbox");

    sessionState.userId = outsiderId;
    const previewDenied = await getSpecialistAttachment(
      new NextRequest(
        `http://localhost:3000/api/specialist-assignments/${created.id}/attachments/${attId}`,
      ),
      { params: Promise.resolve({ assignmentId: created.id, attachmentId: attId }) },
    );
    expect(previewDenied.status).toBe(404);

    // 4. Materialization for linked run (initial turn & coordinator flow node attempt 0, NOT rework)
    const [linked] = await database.db
      .select()
      .from(specialistRunLinks)
      .where(eq(specialistRunLinks.assignmentId, created.id));
    let linkedRunId = linked?.runId;
    if (!linkedRunId) {
      const projId = await seedProject(database.db);
      linkedRunId = await seedRun(database.db, {
        projectId: projId,
        createdByUserId: requesterId,
      });
      await database.db.insert(specialistRunLinks).values({
        assignmentId: created.id,
        runId: linkedRunId,
        inputRevision: 1,
        role: "specialist",
      });
    }

    const client = await testHosts.forRun(linkedRunId, { reason: "launch" });
    const { prepareAgentSpecialistInputMedia } = await import("@/lib/agents/launch");
    const { prepareFlowSpecialistInputMedia } = await import("@/lib/flows/runner-agent");

    // Initial agent turn (variant === "initial", ordinal === 0) materializes attachments
    const agentMat = await prepareAgentSpecialistInputMedia(db, {
      client,
      turn: { id: "turn-0", runId: linkedRunId, variant: "initial", ordinal: 0 },
      existingBlockCount: 1,
    });
    expect(agentMat.contentBlocks).toHaveLength(1);
    expect(agentMat.contentBlocks[0]?.type).toBe("runtime_object");
    await db.transaction((tx) =>
      assertRuntimeObjectsReferenceable(tx, agentMat.objectIds),
    );

    // Rework turns and ordinal > 0 turns MUST omit specialist input attachments
    const reworkMat = await prepareAgentSpecialistInputMedia(db, {
      client,
      turn: { id: "turn-rework", runId: linkedRunId, variant: "rework", ordinal: 0 },
      existingBlockCount: 1,
    });
    expect(reworkMat.contentBlocks).toHaveLength(0);
    const ordinal1Mat = await prepareAgentSpecialistInputMedia(db, {
      client,
      turn: { id: "turn-1", runId: linkedRunId, variant: "initial", ordinal: 1 },
      existingBlockCount: 1,
    });
    expect(ordinal1Mat.contentBlocks).toHaveLength(0);

    // Cross-site multipart request is refused with 403 CSRF
    const csrfRes = await postSpecialistAssignment(
      makeMultipartRequest({ ...basePayload, idempotencyKey: `csrf-${randomUUID()}` }, [pngA], {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      }),
    );
    expect(csrfRes.status).toBe(403);

    // Unprivileged outsider with uploaded images is rejected BEFORE decoding images
    const dialogueAttachmentsMod = await import(
      "@/lib/attachments/dialogue-attachments"
    );
    const decodeSpy = vi.spyOn(dialogueAttachmentsMod, "validateDialogueImages");
    sessionState.userId = outsiderId;
    try {
      const outsiderSubmitRes = await postSpecialistAssignment(
        makeMultipartRequest(
          { ...basePayload, idempotencyKey: `outsider-${randomUUID()}` },
          [pngA],
        ),
      );
      expect(outsiderSubmitRes.status).toBe(403);
      expect(decodeSpy).not.toHaveBeenCalled();
    } finally {
      decodeSpy.mockRestore();
      sessionState.userId = requesterId;
    }

    // Coordinator Flow node attempts share per-run deterministic scopeKey within an assignment
    const flowMat1 = await prepareFlowSpecialistInputMedia(db, {
      client,
      runId: linkedRunId,
      promptOwner: { variant: "node", promptOrdinal: 0 },
      existingBlockCount: 1,
    });
    const flowMat2 = await prepareFlowSpecialistInputMedia(db, {
      client,
      runId: linkedRunId,
      promptOwner: { variant: "node", promptOrdinal: 0 },
      existingBlockCount: 1,
    });
    expect(flowMat1.objectIds).toEqual(flowMat2.objectIds);
    expect(flowMat1.contentBlocks).toHaveLength(1);

    // Non-zero promptOrdinal on Flow node MUST omit specialist input attachments
    const flowOrdinal1 = await prepareFlowSpecialistInputMedia(db, {
      client,
      runId: linkedRunId,
      promptOwner: { variant: "node", promptOrdinal: 1 },
      existingBlockCount: 1,
    });
    expect(flowOrdinal1.contentBlocks).toHaveLength(0);

    // Assignment rollover (A1 -> A2 on resume/recovery) MUST reserve a fresh assignment-bound objectId without CONFLICT
    const { mintAssignment, releaseAssignmentForRun } = await import(
      "@/lib/execution-host/assignments"
    );
    await releaseAssignmentForRun(db, linkedRunId, "idle");
    await db.transaction((tx) =>
      mintAssignment(tx, {
        runId: linkedRunId,
        hostId: client.assignment.executionHostId,
        reason: "recover",
      }),
    );
    const client2 = await testHosts.forRun(linkedRunId, { reason: "recover" });
    expect(client2.assignment.id).not.toBe(client.assignment.id);
    expect(client2.assignment.epoch).toBeGreaterThan(client.assignment.epoch);
    const flowAfterResume = await prepareFlowSpecialistInputMedia(db, {
      client: client2,
      runId: linkedRunId,
      promptOwner: { variant: "node", promptOrdinal: 0 },
      existingBlockCount: 1,
    });
    expect(flowAfterResume.contentBlocks).toHaveLength(1);
    expect(flowAfterResume.objectIds).not.toEqual(flowMat1.objectIds);
    await db.transaction((tx) =>
      assertRuntimeObjectsReferenceable(tx, flowAfterResume.objectIds),
    );

    const agentAfterRecover = await prepareAgentSpecialistInputMedia(db, {
      client: client2,
      turn: { id: "turn-0", runId: linkedRunId, variant: "initial", ordinal: 0 },
      existingBlockCount: 1,
    });
    expect(agentAfterRecover.contentBlocks).toHaveLength(1);
    expect(agentAfterRecover.objectIds).not.toEqual(agentMat.objectIds);
  });
});
