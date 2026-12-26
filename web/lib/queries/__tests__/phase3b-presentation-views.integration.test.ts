import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { requireActiveSession } from "@/lib/authz";
import { seedBrainProject } from "@/lib/brain/__tests__/helpers";
import { loadAppliedProposalDraft } from "@/lib/brain/proposal-draft-view";
import {
  concludeBrainProposal,
  createBrainProposal,
} from "@/lib/brain/proposals";
import { loadAuthorizedScratchLessonEvidence } from "@/lib/knowledge-learning/scratch-evidence-view";
import { loadProjectConversationDraftView } from "@/lib/product-workspace/conversation-draft-view";
import { loadTaskClarificationParticipants } from "@/lib/queries/task-detail-page";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { loadRetainedResultPageView } from "@/lib/run-results/retained-result-view";
import { loadProductDiscussionPageData } from "@/lib/spaces/discussion-page-view";
import { loadEngineeringInitiativePageData } from "@/lib/spaces/initiative-page-view";
import * as schema from "@/lib/db/schema";
import {
  seedProjectRow,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { withEmulatedRender } from "@/test-support/react-cache-emulation";

let testDb: StartedPostgresTestDb;

const auth = vi.fn();

vi.mock("@/auth", () => ({ auth }));
vi.mock("@/lib/db/client", () => ({ getDb: () => testDb.db }));
vi.mock("react", async (importActual) => {
  const { emulatedReactCache } =
    await import("@/test-support/react-cache-emulation");

  return {
    ...(await importActual<typeof import("react")>()),
    cache: emulatedReactCache,
  };
});

beforeAll(async () => {
  testDb = await startMainAndBrainPostgresTestDb({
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

  it("reuses layout reads for conversation drafts and enforces project and linked task access", async () => {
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

    auth.mockResolvedValue({ user: { id: memberId } });
    const found = await withEmulatedRender(async () => {
      const user = await requireActiveSession();

      await getVisibleProjectIds(user.id, user.role);
      const spy = vi.spyOn(testDb.pool, "query");

      try {
        const view = await loadProjectConversationDraftView(project.slug, {
          task: "7",
        });

        // The app layout has already read the active user and visible projects.
        // Only the project role and linked task should remain.
        expect(spy.mock.calls).toHaveLength(2);

        return view;
      } finally {
        spy.mockRestore();
      }
    });

    expect(found.kind).toBe("ok");
    if (found.kind === "ok") {
      expect(found.linkedTask).toEqual({
        id: taskId,
        number: 7,
        projectKey: "CONVO",
      });
    }

    const missingTask = await loadProjectConversationDraftView(project.slug, {
      task: "999",
    });

    expect(missingTask).toEqual({ kind: "not_found" });

    const invalidTask = await loadProjectConversationDraftView(project.slug, {
      task: "0",
    });

    expect(invalidTask).toEqual({ kind: "not_found" });
    const viewerId = await seedActiveUser(testDb.db, { role: "member" });

    await addProjectMember(testDb.db, {
      projectId: project.id,
      userId: viewerId,
      role: "viewer",
    });
    auth.mockResolvedValue({ user: { id: viewerId } });
    await expect(
      withEmulatedRender(() =>
        loadProjectConversationDraftView(project.slug, {}),
      ),
    ).resolves.toEqual({ kind: "not_found" });
  });

  it("reads applied draft revision one with the cached session and hides it from outsiders", async () => {
    const slug = `draft-${randomUUID().slice(0, 8)}`;
    const projectId = await seedBrainProject(testDb.db, { slug });
    const ownerId = await seedActiveUser(testDb.db);
    const outsiderId = await seedActiveUser(testDb.db);

    await addProjectMember(testDb.db, {
      projectId,
      userId: ownerId,
      role: "owner",
    });
    const body = { markdown: "Use the project checklist." };
    const proposal = await createBrainProposal(testDb.db, {
      projectId,
      kind: "skill",
      evidenceItemIds: [],
      draft: { slug: "checklist", title: "Checklist", body, schemaVersion: 1 },
      blastRadius: "low",
      autonomyDecision: "manual",
      actor: { type: "agent", id: "improver" },
    });

    await concludeBrainProposal(testDb.db, {
      projectId,
      projectSlug: slug,
      proposalId: proposal.id,
      action: "accept",
      actor: { type: "user", id: ownerId },
      reason: "Ready for review",
    });
    auth.mockResolvedValue({ user: { id: ownerId } });
    await withEmulatedRender(async () => {
      await requireActiveSession();
      const spy = vi.spyOn(testDb.pool, "query");

      try {
        const draft = await loadAppliedProposalDraft(slug, proposal.id);

        expect(draft).toMatchObject({
          kind: "skill",
          revision: { revisionNumber: 1, body },
        });
        const statements = spy.mock.calls.map(
          ([query]: [string | { text: string }, ...unknown[]]) =>
            typeof query === "string" ? query : query.text,
        );

        expect(
          statements.filter((query) => /from "users"/i.test(query)),
        ).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
      expect(await loadAppliedProposalDraft(slug, randomUUID())).toBeNull();
    });

    auth.mockResolvedValue({ user: { id: outsiderId } });
    await expect(
      withEmulatedRender(() => loadAppliedProposalDraft(slug, proposal.id)),
    ).resolves.toBeNull();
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
