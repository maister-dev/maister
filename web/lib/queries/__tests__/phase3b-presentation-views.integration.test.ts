import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { loadAppliedProposalDraft } from "@/lib/brain/proposal-draft-view";
import { loadAuthorizedScratchLessonEvidence } from "@/lib/knowledge-learning/scratch-evidence-view";
import { loadProjectConversationDraftView } from "@/lib/product-workspace/conversation-draft-view";
import { loadTaskClarificationParticipants } from "@/lib/queries/task-detail-page";
import { loadRetainedResultPageView } from "@/lib/run-results/retained-result-view";
import { loadProductDiscussionPageData } from "@/lib/spaces/discussion-page-view";
import { loadEngineeringInitiativePageData } from "@/lib/spaces/initiative-page-view";
import * as schema from "@/lib/db/schema";
import { seedProjectRow, seedScratchRun } from "@/test-support/execution-host-seed";
import { addProjectMember, seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "r4_phase3b_views_test",
  });
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("Phase 3b separated presentation view loaders (R4)", () => {
  it("loadTaskClarificationParticipants enforces the exact recipientEligibleById matrix within 1 query", async () => {
    const project = await seedProjectRow(testDb.db);
    const adminId = await seedActiveUser(testDb.db, { role: "admin" });
    const memberId = await seedActiveUser(testDb.db, { role: "member" });
    const ownerId = await seedActiveUser(testDb.db, { role: "member" });
    const viewerId = await seedActiveUser(testDb.db, { role: "member" });
    const disabledMemberId = await seedActiveUser(testDb.db, {
      role: "member",
    });

    await testDb.db
      .update(schema.users)
      .set({ name: "Alice Admin" })
      .where(eq(schema.users.id, adminId));
    await testDb.db
      .update(schema.users)
      .set({ name: "Bob Disabled", accountStatus: "disabled" })
      .where(eq(schema.users.id, disabledMemberId));

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });
    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: ownerId,
      role: "owner",
    });
    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: viewerId,
      role: "viewer",
    });
    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: disabledMemberId,
      role: "member",
    });

    const spy = vi.spyOn(testDb.pool, "query");

    try {
      const result = await loadTaskClarificationParticipants(
        project.id,
        [adminId, memberId, ownerId, viewerId, disabledMemberId],
        testDb.db,
      );

      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(result.nameById[adminId]).toBe("Alice Admin");
      expect(result.recipientEligibleById).toEqual({
        [adminId]: true,
        [memberId]: true,
        [ownerId]: true,
        [viewerId]: false,
        [disabledMemberId]: false,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("loadProjectConversationDraftView resolves valid linked tasks and refuses missing or malformed task numbers", async () => {
    const project = await seedProjectRow(testDb.db, { taskKey: "CONVO" });
    const memberId = await seedActiveUser(testDb.db, { role: "member" });

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });

    const taskId = randomUUID();

    await testDb.db.insert(schema.tasks).values({
      id: taskId,
      projectId: project.id,
      number: 7,
      title: "Linked task",
      prompt: "Details",
      status: "Backlog",
    });

    const found = await loadProjectConversationDraftView(
      { id: memberId, role: "member" },
      project.slug,
      { task: "7" },
      testDb.db,
    );

    expect(found.kind).toBe("ok");
    if (found.kind === "ok") {
      expect(found.linkedTask).toEqual({
        id: taskId,
        number: 7,
        projectKey: "CONVO",
      });
    }

    const missingTask = await loadProjectConversationDraftView(
      { id: memberId, role: "member" },
      project.slug,
      { task: "999" },
      testDb.db,
    );

    expect(missingTask).toEqual({ kind: "not_found" });

    const invalidTask = await loadProjectConversationDraftView(
      { id: memberId, role: "member" },
      project.slug,
      { task: "0" },
      testDb.db,
    );

    expect(invalidTask).toEqual({ kind: "not_found" });
  });

  it("fail-closed presentation loaders return not_found / null for missing or unauthorized resources", async () => {
    const project = await seedProjectRow(testDb.db);
    const ownerId = await seedActiveUser(testDb.db, { role: "member" });
    const outsiderId = await seedActiveUser(testDb.db, { role: "member" });

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: ownerId,
      role: "owner",
    });

    const { runId } = await seedScratchRun(testDb.db, {
      projectId: project.id,
      createdByUserId: ownerId,
      visibility: "private",
    });

    // Unauthorized scratch result page view returns null (renders <KnowledgeUnavailable />)
    const outsiderResult = await loadRetainedResultPageView(
      outsiderId,
      runId,
      "1",
      testDb.db,
    );

    expect(outsiderResult).toBeNull();

    // Unauthorized scratch lesson evidence returns null (mapped to notFound())
    const outsiderEvidence = await loadAuthorizedScratchLessonEvidence(
      outsiderId,
      runId,
      "result:1",
      testDb.db,
    );

    expect(outsiderEvidence).toBeNull();

    // Malformed evidenceId returns null even for owner
    const malformedEvidence = await loadAuthorizedScratchLessonEvidence(
      ownerId,
      runId,
      "invalid:0",
      testDb.db,
    );

    expect(malformedEvidence).toBeNull();

    // Missing proposal draft returns null (indistinguishable from unauthorized)
    const missingProposal = await loadAppliedProposalDraft(
      project.slug,
      randomUUID(),
      ownerId,
      testDb.db,
    );

    expect(missingProposal).toBeNull();

    // Missing space discussion / initiative returns null
    const missingDiscussion = await loadProductDiscussionPageData(
      {
        id: outsiderId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      randomUUID(),
      undefined,
      testDb.db,
    );

    expect(missingDiscussion).toBeNull();

    const missingInitiative = await loadEngineeringInitiativePageData(
      { id: outsiderId, role: "member" },
      randomUUID(),
      randomUUID(),
      undefined,
      testDb.db,
    );

    expect(missingInitiative).toBeNull();
  });
});
