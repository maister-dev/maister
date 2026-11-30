import type { SessionUser } from "@/lib/authz";

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { withQueryCount } from "@/test-support/query-count";

let database: StartedPostgresTestDb;
const activeSession = vi.hoisted<{ user: SessionUser | null }>(() => ({
  user: null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => {
    if (!activeSession.user) {
      throw new MaisterError("UNAUTHENTICATED", "Sign in required");
    }

    return activeSession.user;
  },
}));

let createSpace: typeof import("../store").createSpace;
let getSpace: typeof import("../store").getSpace;
let setSpaceMember: typeof import("../store").setSpaceMember;
let getSpaceOverview: typeof import("../overview").getSpaceOverview;
let getSpaceWorkDetails: typeof import("../overview").getSpaceWorkDetails;
let getRailSpacesNavigation: typeof import("../overview").getRailSpacesNavigation;
let getProjectSpaceOriginContext: typeof import("../overview").getProjectSpaceOriginContext;
let getDeskSpaceSummaries: typeof import("../overview").getDeskSpaceSummaries;
let getSpaceChipsByProjectId: typeof import("../overview").getSpaceChipsByProjectId;
let overviewsRoute: typeof import("@/app/api/spaces/[spaceId]/overviews/route");
let spaceRoute: typeof import("@/app/api/spaces/[spaceId]/route");

async function createUser(
  role: "admin" | "member" | "viewer" = "member",
  name = "User",
): Promise<SessionUser> {
  const id = randomUUID();
  const email = `${id}@example.test`;

  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, 'active', false)`,
    [id, email, name, role],
  );

  return {
    id,
    role,
    accountStatus: "active",
    mustChangePassword: false,
    email,
    name,
  };
}

async function addProjectMember(
  projectId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "viewer",
): Promise<void> {
  await database.pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), projectId, userId, role],
  );
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "spaces-overview-test-secret");
  database = await startMainPostgresTestDb({
    databaseName: "spaces_overview_it",
    poolMax: 8,
  });

  ({ createSpace, getSpace, setSpaceMember } = await import("../store"));
  ({
    getSpaceOverview,
    getSpaceWorkDetails,
    getRailSpacesNavigation,
    getProjectSpaceOriginContext,
    getDeskSpaceSummaries,
    getSpaceChipsByProjectId,
  } = await import("../overview"));
  overviewsRoute = await import("@/app/api/spaces/[spaceId]/overviews/route");
  spaceRoute = await import("@/app/api/spaces/[spaceId]/route");
}, 180_000);

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

describe("Space scope-safe overviews & navigation data (T05 / E01-E02)", () => {
  it("IT-SPC-07 gives two viewers different safe counts, hides excluded repos, and enforces zero global-admin bypass", async () => {
    const poOwner = await createUser("member", "PO Owner");
    const repoAOnly = await createUser("member", "Repo A Member");
    const readerOnly = await createUser("member", "Space Reader");
    const excludedUser = await createUser("member", "Excluded User");
    const globalAdmin = await createUser("admin", "Global Admin");

    const maisterProj = await seedProject(database.db, { slug: "ov-maister" });
    const pluginsProj = await seedProject(database.db, { slug: "ov-plugins" });
    const excludedProj = await seedProject(database.db, {
      slug: "ov-excluded",
    });

    await addProjectMember(maisterProj, poOwner.id, "admin");
    await addProjectMember(pluginsProj, poOwner.id, "admin");
    await addProjectMember(maisterProj, repoAOnly.id, "member");
    await addProjectMember(maisterProj, readerOnly.id, "viewer");
    await addProjectMember(excludedProj, excludedUser.id, "owner");

    // Seed active runs + board-only Backlog task (secret board description must never leak).
    const taskM = randomUUID();

    await database.pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, status)
       VALUES ($1, $2, 1, 'Maister Task', 'SECRET_BOARD_PROMPT_DO_NOT_LEAK', 'Backlog')`,
      [taskM, maisterProj],
    );
    const runM = await seedRun(database.db, {
      projectId: maisterProj,
      runKind: "flow",
      status: "Review",
    });

    await database.pool.query("UPDATE runs SET task_id = $2 WHERE id = $1", [
      runM,
      taskM,
    ]);

    const taskP = randomUUID();

    await database.pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, status)
       VALUES ($1, $2, 1, 'Plugins Task', 'SECRET_PLUGIN_PROMPT', 'Backlog')`,
      [taskP, pluginsProj],
    );
    const runP = await seedRun(database.db, {
      projectId: pluginsProj,
      runKind: "flow",
      status: "Running",
    });

    await database.pool.query("UPDATE runs SET task_id = $2 WHERE id = $1", [
      runP,
      taskP,
    ]);

    const spaceA = await createSpace(database.db, poOwner, "ov-space-a", {
      slug: "maister-platform-ov",
      name: "MAIster Platform",
      projectIds: [maisterProj, pluginsProj],
    });
    const spaceB = await createSpace(database.db, poOwner, "ov-space-b", {
      slug: "maister-release-ov",
      name: "MAIster Release",
      projectIds: [maisterProj],
    });

    await setSpaceMember(
      database.db,
      poOwner,
      spaceA.id,
      repoAOnly.id,
      spaceA.revision,
      { role: "contributor" },
    );
    const sA2 = await getSpace(database.db, poOwner, spaceA.id);

    await setSpaceMember(
      database.db,
      poOwner,
      spaceA.id,
      readerOnly.id,
      sA2.revision,
      { role: "reader" },
    );

    // Owner sees both projects and their work.
    const ownerDetails = await getSpaceWorkDetails(
      database.db,
      poOwner,
      spaceA.id,
    );

    expect(ownerDetails.projects.map((p) => p.projectId).sort()).toEqual(
      [maisterProj, pluginsProj].sort(),
    );
    expect(ownerDetails.totalInProgress).toBe(2);
    expect(JSON.stringify(ownerDetails)).not.toContain(
      "SECRET_BOARD_PROMPT_DO_NOT_LEAK",
    );

    // repoAOnly sees only maisterProj (1 project, 1 work item, zero pluginsProj).
    const repoADetails = await getSpaceWorkDetails(
      database.db,
      repoAOnly,
      spaceA.id,
    );

    expect(repoADetails.projects.map((p) => p.projectId)).toEqual([
      maisterProj,
    ]);
    expect(repoADetails.totalInProgress).toBe(1);

    // readerOnly (project viewer) sees maisterProj entry with zero execution work.
    const readerDetails = await getSpaceWorkDetails(
      database.db,
      readerOnly,
      spaceA.id,
    );

    expect(readerDetails.projects.map((p) => p.projectId)).toEqual([
      maisterProj,
    ]);
    expect(readerDetails.totalInProgress).toBe(0);
    expect(readerDetails.projects[0].work.inProgress).toEqual([]);

    // Global admin without Space membership gets existence-safe 404 & empty desk/chips.
    await expect(
      getSpaceOverview(database.db, globalAdmin, spaceA.id, {}),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    expect(await getDeskSpaceSummaries(database.db, globalAdmin)).toEqual([]);
    expect(
      (await getSpaceChipsByProjectId(database.db, globalAdmin)).size,
    ).toBe(0);

    // Cross-space stable identity & ?fromSpace= origin resolution.
    const rail = await getRailSpacesNavigation(database.db, poOwner);
    const navSpaceA = rail.spaces.find((s) => s.id === spaceA.id);
    const navSpaceB = rail.spaces.find((s) => s.id === spaceB.id);

    expect(navSpaceA?.projects.find((p) => p.id === maisterProj)).toEqual(
      navSpaceB?.projects.find((p) => p.id === maisterProj),
    );
    expect(rail.standaloneProjects.map((p) => p.id)).not.toContain(
      excludedProj,
    );

    const originFromA = await getProjectSpaceOriginContext(
      database.db,
      poOwner,
      maisterProj,
      spaceA.id,
    );

    expect(originFromA.originSpace?.id).toBe(spaceA.id);
    expect(originFromA.visibleSpaces).toHaveLength(2);

    const readerOrigin = await getProjectSpaceOriginContext(
      database.db,
      readerOnly,
      maisterProj,
      spaceB.id, // readerOnly is NOT in spaceB!
    );

    expect(readerOrigin.originSpace).toBeNull();
    expect(readerOrigin.visibleSpaces.map((s) => s.id)).toEqual([spaceA.id]);

    // GET /api/spaces/[spaceId]/overviews route check.
    activeSession.user = repoAOnly;
    const res = await overviewsRoute.GET(
      new Request(
        `http://localhost/api/spaces/${spaceA.id}/overviews?groupBy=project`,
      ) as never,
      { params: Promise.resolve({ spaceId: spaceA.id }) },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const dto = await res.json();

    expect(dto).toMatchObject({
      spaceId: spaceA.id,
      groupBy: "project",
      pendingDecisionCount: 0,
      initiatives: [],
    });
    expect(
      dto.standaloneProjects.map((p: { projectId: string }) => p.projectId),
    ).toEqual([maisterProj]);
    expect(Object.keys(dto).sort()).toEqual([
      "groupBy",
      "initiatives",
      "nextCursor",
      "pendingDecisionCount",
      "scopeGeneration",
      "spaceId",
      "standaloneProjects",
    ]);

    const spaceResponse = await spaceRoute.GET(
      new Request(`http://localhost/api/spaces/${spaceA.id}`) as never,
      { params: Promise.resolve({ spaceId: spaceA.id }) },
    );

    expect(spaceResponse.status).toBe(200);
    const spaceDto = await spaceResponse.json();

    expect(Object.keys(spaceDto).sort()).toEqual([
      "canEdit",
      "canManageMembers",
      "description",
      "id",
      "members",
      "name",
      "ownerFrozen",
      "projects",
      "references",
      "retiredAt",
      "revision",
      "scopeGeneration",
      "slug",
      "status",
    ]);
    expect(
      spaceDto.projects.map(
        (project: { projectId: string }) => project.projectId,
      ),
    ).toEqual([maisterProj]);
  });

  it("pages initiatives when their Space has fewer projects than initiatives", async () => {
    const owner = await createUser("admin", "Initiative owner");
    const projectId = await seedProject(database.db, {
      slug: "overview-initiatives",
    });
    const space = await createSpace(
      database.db,
      owner,
      "overview-initiative-pages",
      {
        slug: "overview-initiative-pages",
        name: "Initiative pages",
        projectIds: [projectId],
      },
    );
    const discussionId = randomUUID();
    const messageId = randomUUID();
    const proposalId = randomUUID();
    const coverageKind = "deliverable_only" as const;
    const criteria = [{ criterionId: "criterion", summary: "Show the result" }];
    const initiativeIds = [randomUUID(), randomUUID()];

    await database.db.transaction(async (tx) => {
      await tx.insert(schema.spaceDiscussions).values({
        id: discussionId,
        scopeKind: "space",
        spaceId: space.id,
        title: "Initiative pages",
        createdByUserId: owner.id,
      });
      await tx.insert(schema.spaceDiscussionMessages).values({
        id: messageId,
        discussionId,
        seq: 1n,
        role: "user",
        body: "Show the result",
        scopeGeneration: 1,
        contextEpoch: 1,
        authorUserId: owner.id,
      });
      await tx.insert(schema.spaceProposals).values({
        id: proposalId,
        discussionId,
        spaceId: space.id,
        coverageKind,
        status: "confirmed",
      });
      await tx.insert(schema.spaceProposalRevisions).values({
        id: randomUUID(),
        proposalId,
        sourceMessageId: messageId,
        revision: 1,
        scopeGeneration: 1,
        coverageKind,
        title: "Show the result",
        outcomeSummary: "Review it",
        criteria,
        items: [
          {
            itemId: "item",
            projectId,
            title: "Deliver",
            summary: "Show the result",
          },
        ],
        edges: [],
        visibilityRefs: [],
        payloadDigest: "a".repeat(64),
      });
      await tx.insert(schema.spaceInitiatives).values(
        initiativeIds.map((id, index) => ({
          id,
          spaceId: space.id,
          keySeq: index + 1,
          title: `Initiative ${index + 1}`,
          outcomeSummary: "Show the result",
          coverageKind,
        })),
      );
      await tx.insert(schema.spaceAgreementRevisions).values(
        initiativeIds.map((initiativeId) => ({
          id: randomUUID(),
          initiativeId,
          agreementRevision: 1,
          proposalId,
          proposalRevision: 1,
          coverageKind,
          participatingProjectIds: [projectId],
          criteria,
          confirmedByUserId: owner.id,
        })),
      );
    });

    activeSession.user = owner;
    const getOverview = (query: string) =>
      overviewsRoute.GET(
        new Request(
          `http://localhost/api/spaces/${space.id}/overviews?limit=1&${query}`,
        ) as never,
        { params: Promise.resolve({ spaceId: space.id }) },
      );
    const first = await getOverview("groupBy=initiative");

    expect(first.status).toBe(200);
    const firstPage = await first.json();

    expect(firstPage).toMatchObject({
      initiatives: [{ initiativeId: initiativeIds[0] }],
      standaloneProjects: [{ projectId }],
      nextCursor: expect.any(String),
    });
    const next = await getOverview(
      `groupBy=initiative&cursor=${firstPage.nextCursor}`,
    );

    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({
      initiatives: [{ initiativeId: initiativeIds[1] }],
      standaloneProjects: [],
      nextCursor: null,
    });
    expect(
      (await getOverview(`groupBy=project&cursor=${firstPage.nextCursor}`))
        .status,
    ).toBe(422);
  });

  it("executes a constant O(1) SQL statement count independent of project count", async () => {
    const owner = await createUser("member", "Scale Owner");

    const proj1 = await seedProject(database.db, { slug: "scale-p1" });

    await addProjectMember(proj1, owner.id, "owner");
    await seedRun(database.db, {
      projectId: proj1,
      runKind: "scratch",
      status: "Running",
    });

    const space1 = await createSpace(database.db, owner, "scale-s1", {
      slug: "scale-space-one",
      name: "Scale One",
      projectIds: [proj1],
    });

    const tenProjects: string[] = [];

    for (let i = 0; i < 10; i += 1) {
      const pid = await seedProject(database.db, {
        slug: `scale-ten-${i}-${randomUUID().slice(0, 6)}`,
      });

      await addProjectMember(pid, owner.id, "owner");
      await seedRun(database.db, {
        projectId: pid,
        runKind: "scratch",
        status: "Running",
      });
      tenProjects.push(pid);
    }

    const space10 = await createSpace(database.db, owner, "scale-s10", {
      slug: "scale-space-ten",
      name: "Scale Ten",
      projectIds: tenProjects,
    });

    const q1 = withQueryCount(database.db);

    await getSpaceWorkDetails(q1.db, owner, space1.id);
    const q10 = withQueryCount(database.db);

    await getSpaceWorkDetails(q10.db, owner, space10.id);

    expect(q10.count()).toBe(q1.count());

    const oq1 = withQueryCount(database.db);

    await getSpaceOverview(oq1.db, owner, space1.id, {});
    const oq10 = withQueryCount(database.db);

    await getSpaceOverview(oq10.db, owner, space10.id, {});

    expect(oq10.count()).toBe(oq1.count());
  });
});
