import type { SessionUser } from "@/lib/authz";

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { addProjectMember } from "@/test-support/librarian-seed";
import { hashPassword } from "@/lib/password";
import {
  seedProject,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb as BrainTestDb,
} from "@/test-support/pg-container";

let database: BrainTestDb;
let localPasswordHash: string;

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));

let createSpace: typeof import("../store").createSpace;
let listSpaces: typeof import("../store").listSpaces;
let getSpace: typeof import("../store").getSpace;
let updateSpace: typeof import("../store").updateSpace;
let enrollSpaceProject: typeof import("../store").enrollSpaceProject;
let withdrawSpaceProject: typeof import("../store").withdrawSpaceProject;
let setSpaceMember: typeof import("../store").setSpaceMember;
let removeSpaceMember: typeof import("../store").removeSpaceMember;
let linkSpaceReference: typeof import("../store").linkSpaceReference;
let unlinkSpaceReference: typeof import("../store").unlinkSpaceReference;
let updateAdminUser: typeof import("@/lib/users").updateAdminUser;

async function insertUser(
  role: "admin" | "member" | "viewer" = "member",
  opts: {
    accountStatus?: "active" | "disabled";
    mustChangePassword?: boolean;
    name?: string;
  } = {},
): Promise<SessionUser> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const name = opts.name ?? `User ${id.slice(0, 6)}`;
  const accountStatus = opts.accountStatus ?? "active";
  const mustChangePassword = opts.mustChangePassword ?? false;

  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, email, name, role, accountStatus, mustChangePassword, localPasswordHash],
  );

  return {
    id,
    role,
    accountStatus,
    mustChangePassword,
    email,
    name,
  };
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "space-store-integration-secret");
  localPasswordHash = await hashPassword("space-test-local-password");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_store_it",
    poolMax: 10,
  });

  ({
    createSpace,
    listSpaces,
    getSpace,
    updateSpace,
    enrollSpaceProject,
    withdrawSpaceProject,
    setSpaceMember,
    removeSpaceMember,
    linkSpaceReference,
    unlinkSpaceReference,
  } = await import("../store"));
  ({ updateAdminUser } = await import("@/lib/users"));
}, 240_000);

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

describe("Space aggregate store & authority (V01 / SPC-01..05, SPC-09)", () => {
  it("IT-SPC-01 enforces creator role, empty space, and zero implicit global-admin membership", async () => {
    const member = await insertUser("member", { name: "Space Owner" });
    const viewer = await insertUser("viewer", { name: "Global Viewer" });
    const globalAdmin = await insertUser("admin", { name: "Global Admin" });

    await expect(
      createSpace(database.db, viewer, "key-viewer-0001", {
        slug: "viewer-nope",
        name: "Viewer Nope",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const created = await createSpace(database.db, member, "key-create-0001", {
      slug: "empty-space-one",
      name: "Empty Space One",
      description: "Starts empty",
      projectIds: [],
    });

    expect(created.slug).toBe("empty-space-one");
    expect(created.status).toBe("active");
    expect(created.scopeGeneration).toBe(1);
    expect(created.revision).toBe(1);
    expect(created.projects).toEqual([]);
    expect(created.members).toEqual([
      {
        userId: member.id,
        displayName: "Space Owner",
        role: "owner",
        active: true,
      },
    ]);
    expect(created.canEdit).toBe(true);
    expect(created.canManageMembers).toBe(true);

    // Global admin without explicit Space membership receives existence-safe 404 and empty list.
    await expect(
      getSpace(database.db, globalAdmin, created.id),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    const adminList = await listSpaces(database.db, globalAdmin, {});

    expect(adminList.items).toEqual([]);

    const memberList = await listSpaces(database.db, member, {});

    expect(memberList.items.map((s) => s.id)).toContain(created.id);
  });

  it("supports idempotent replay, payload mismatch 409, concurrent create dedup, and slug conflict", async () => {
    const member = await insertUser("member");
    const projectId = await seedProject(database.db, { slug: "idem-proj" });

    await addProjectMember(database.db, {
      projectId,
      userId: member.id,
      role: "admin",
    });

    const key = "idem-create-key-01";
    const first = await createSpace(database.db, member, key, {
      slug: "idem-space",
      name: "Idem Space",
      description: "First",
      projectIds: [projectId],
    });

    // Reordered keys in input object produce identical canonical digest -> replay.
    const replay = await createSpace(database.db, member, key, {
      projectIds: [projectId],
      description: "First",
      name: "Idem Space",
      slug: "idem-space",
    });

    expect(replay).toEqual(first);

    await expect(
      createSpace(database.db, member, key, {
        slug: "idem-space",
        name: "Different Name",
        projectIds: [projectId],
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "idempotency_payload_mismatch" },
    });

    // Duplicate slug under a different key -> space_slug_taken.
    await expect(
      createSpace(database.db, member, "idem-create-key-02", {
        slug: "idem-space",
        name: "Another Name",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "space_slug_taken" },
    });

    // Concurrent creates with same idempotency key serialize cleanly without 500.
    const concurrentKey = "idem-concurrent-01";
    const [r1, r2] = await Promise.all([
      createSpace(database.db, member, concurrentKey, {
        slug: "concurrent-space",
        name: "Concurrent Space",
      }),
      createSpace(database.db, member, concurrentKey, {
        slug: "concurrent-space",
        name: "Concurrent Space",
      }),
    ]);

    expect(r1.id).toBe(r2.id);

    const { rows } = await database.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM spaces WHERE slug = 'concurrent-space'",
    );

    expect(Number(rows[0].count)).toBe(1);
  });

  it("IT-SPC-02 IT-EDGE-SPC-02 serializes simultaneous last-owner removal across two Postgres connections under spaces FOR UPDATE", async () => {
    const ownerA = await insertUser("member", { name: "Owner A" });
    const ownerB = await insertUser("member", { name: "Owner B" });

    const created = await createSpace(database.db, ownerA, "last-owner-01", {
      slug: "two-owner-race",
      name: "Two Owner Race",
    });

    const addedB = await setSpaceMember(
      database.db,
      ownerA,
      created.id,
      ownerB.id,
      created.revision,
      { role: "owner" },
    );

    expect(addedB.role).toBe("owner");
    const afterAdd = await getSpace(database.db, ownerA, created.id);
    const revBeforeRace = afterAdd.revision;

    // Connection 1 locks spaces FOR UPDATE and deletes ownerA, holding tx uncommitted
    // while Connection 2 attempts removeSpaceMember(ownerB) concurrently.
    const client1 = await database.pool.connect();

    try {
      await client1.query("BEGIN");
      await client1.query("SELECT id FROM spaces WHERE id = $1 FOR UPDATE", [
        created.id,
      ]);
      await client1.query(
        "DELETE FROM space_members WHERE space_id = $1 AND user_id = $2",
        [created.id, ownerA.id],
      );
      await client1.query(
        "UPDATE spaces SET revision = revision + 1, scope_generation = scope_generation + 1 WHERE id = $1",
        [created.id],
      );

      const racerPromise = removeSpaceMember(
        database.db,
        ownerB,
        created.id,
        ownerB.id,
        revBeforeRace + 1,
      );

      await expect
        .poll(
          async () => {
            const { rows } = await database.pool.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM pg_stat_activity
               WHERE datname = current_database()
                 AND wait_event_type = 'Lock'
                 AND state = 'active'`,
            );

            return Number(rows[0].n);
          },
          { timeout: 10_000, interval: 25 },
        )
        .toBeGreaterThanOrEqual(1);

      await client1.query("COMMIT");

      await expect(racerPromise).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "last_owner_required" },
      });
    } finally {
      await client1.query("ROLLBACK").catch(() => {});
      client1.release();
    }

    // Demoting the remaining sole owner also fails with last_owner_required.
    const current = await getSpace(database.db, ownerB, created.id);

    await expect(
      setSpaceMember(
        database.db,
        ownerB,
        created.id,
        ownerB.id,
        current.revision,
        { role: "contributor" },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "last_owner_required" },
    });
  });

  it("freezes orphaned spaces on owner deactivation or forced password reset and recovers via audited global admin without adding project grants", async () => {
    const admin1 = await insertUser("admin", { name: "Platform Admin 1" });
    const admin2 = await insertUser("admin", { name: "Platform Admin 2" });
    const owner = await insertUser("member", { name: "Sole Owner" });
    const reader = await insertUser("member", { name: "Space Reader" });
    const replacement = await insertUser("member", {
      name: "Replacement Owner",
    });
    const projectId = await seedProject(database.db, { slug: "orphan-proj" });

    await addProjectMember(database.db, {
      projectId,
      userId: owner.id,
      role: "owner",
    });

    const space1 = await createSpace(database.db, owner, "orphan-space-1", {
      slug: "orphan-space-one",
      name: "Orphan Space One",
      projectIds: [projectId],
    });

    await setSpaceMember(
      database.db,
      owner,
      space1.id,
      reader.id,
      space1.revision,
      { role: "reader" },
    );

    // Non-admin member cannot invoke orphan_owner_recovery; non-member gets 404.
    const latest1 = await getSpace(database.db, owner, space1.id);

    await expect(
      updateSpace(database.db, reader, space1.id, latest1.revision, {
        action: "orphan_owner_recovery",
        targetUserId: replacement.id,
        reason: "Unauthorized attempt",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await expect(
      updateSpace(database.db, replacement, space1.id, latest1.revision, {
        action: "orphan_owner_recovery",
        targetUserId: replacement.id,
        reason: "Hidden space",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // Deactivating the sole owner freezes the Space.
    await updateAdminUser({
      adminUserId: admin1.id,
      targetUserId: owner.id,
      status: "disabled",
    });

    const frozenRead = await getSpace(database.db, reader, space1.id);

    expect(frozenRead.ownerFrozen).toBe(true);
    expect(frozenRead.canEdit).toBe(false);

    // Owner mutations fail with space_owner_frozen when another active owner is absent;
    // test via forced password reset on a second space too.
    const owner2 = await insertUser("member", { name: "Owner Two" });
    const space2 = await createSpace(database.db, owner2, "orphan-space-2", {
      slug: "orphan-space-two",
      name: "Orphan Space Two",
    });

    await updateAdminUser({
      adminUserId: admin1.id,
      targetUserId: owner2.id,
      mustChangePassword: true,
    });

    const frozen2 = await getSpace(database.db, admin1, space2.id).catch(
      (err) => err,
    );

    expect(frozen2).toMatchObject({ code: "PRECONDITION" });

    const { rows: frozenRows } = await database.pool.query<{
      owner_frozen_at: Date | null;
      revision: number;
    }>("SELECT owner_frozen_at, revision FROM spaces WHERE id = $1", [
      space2.id,
    ]);

    expect(frozenRows[0].owner_frozen_at).not.toBeNull();

    // Even if admin1 tries recovery on space1, they succeed ONLY as audited recovery,
    // conferring zero project_members rows!
    const { rows: beforeProjGrants } = await database.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM project_members WHERE user_id = $1",
      [replacement.id],
    );

    expect(Number(beforeProjGrants[0].n)).toBe(0);

    const recovered = await updateSpace(
      database.db,
      admin2,
      space1.id,
      frozenRead.revision,
      {
        action: "orphan_owner_recovery",
        targetUserId: replacement.id,
        reason: "Original owner disabled; transferring Space governance",
      },
    );

    expect(recovered.ownerFrozen).toBe(false);
    expect(recovered.scopeGeneration).toBe(frozenRead.scopeGeneration + 1);
    expect(recovered.revision).toBe(frozenRead.revision + 1);
    expect(
      recovered.members.find((m) => m.userId === replacement.id)?.role,
    ).toBe("owner");

    const { rows: auditRows } = await database.pool.query<{
      recovered_by_admin_id: string;
      granted_owner_user_id: string;
      reason: string;
    }>(
      "SELECT recovered_by_admin_id, granted_owner_user_id, reason FROM space_orphan_recoveries WHERE space_id = $1",
      [space1.id],
    );

    expect(auditRows).toEqual([
      {
        recovered_by_admin_id: admin2.id,
        granted_owner_user_id: replacement.id,
        reason: "Original owner disabled; transferring Space governance",
      },
    ]);

    const { rows: afterProjGrants } = await database.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM project_members WHERE user_id = $1",
      [replacement.id],
    );

    expect(Number(afterProjGrants[0].n)).toBe(0);
  });

  it("IT-SPC-03 IT-SPC-04 IT-SPC-05 enforces dual authority, multi-space enrollment, 50-project cap, archived withdrawal, and retire/restore", async () => {
    const owner = await insertUser("member");
    const contrib = await insertUser("member");
    const projectA = await seedProject(database.db, { slug: "dual-a" });
    const projectB = await seedProject(database.db, { slug: "dual-b" });

    await addProjectMember(database.db, {
      projectId: projectA,
      userId: owner.id,
      role: "admin",
    });
    await addProjectMember(database.db, {
      projectId: projectB,
      userId: owner.id,
      role: "member",
    }); // lacks manageMembers!
    await addProjectMember(database.db, {
      projectId: projectA,
      userId: contrib.id,
      role: "owner",
    });

    const space1 = await createSpace(database.db, owner, "dual-space-1", {
      slug: "dual-space-one",
      name: "Dual Space One",
    });
    const space2 = await createSpace(database.db, owner, "dual-space-2", {
      slug: "dual-space-two",
      name: "Dual Space Two",
    });

    await setSpaceMember(
      database.db,
      owner,
      space1.id,
      contrib.id,
      space1.revision,
      { role: "contributor" },
    );

    const s1 = await getSpace(database.db, owner, space1.id);

    // Space contributor cannot enroll even if project owner.
    await expect(
      enrollSpaceProject(
        database.db,
        contrib,
        space1.id,
        projectA,
        s1.revision,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Space owner without project manageMembers gets 403.
    await expect(
      enrollSpaceProject(database.db, owner, space1.id, projectB, s1.revision),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Space owner without any project role gets existence-safe 404.
    const hiddenProj = await seedProject(database.db, { slug: "hidden-proj" });

    await expect(
      enrollSpaceProject(
        database.db,
        owner,
        space1.id,
        hiddenProj,
        s1.revision,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // Enroll projectA into both space1 and space2.
    const enrolled1 = await enrollSpaceProject(
      database.db,
      owner,
      space1.id,
      projectA,
      s1.revision,
      { roleLabel: "platform" },
    );

    expect(enrolled1.projects).toHaveLength(1);
    expect(enrolled1.projects[0].roleLabel).toBe("platform");

    const enrolled2 = await enrollSpaceProject(
      database.db,
      owner,
      space2.id,
      projectA,
      space2.revision,
    );

    expect(enrolled2.projects).toHaveLength(1);

    // Concurrent enroll race on projectC -> deterministic 409 (not 500).
    const projectC = await seedProject(database.db, { slug: "race-c" });

    await addProjectMember(database.db, {
      projectId: projectC,
      userId: owner.id,
      role: "owner",
    });
    const [e1, e2] = await Promise.allSettled([
      enrollSpaceProject(
        database.db,
        owner,
        space1.id,
        projectC,
        enrolled1.revision,
      ),
      enrollSpaceProject(
        database.db,
        owner,
        space1.id,
        projectC,
        enrolled1.revision,
      ),
    ]);

    const fulfilled = [e1, e2].filter((r) => r.status === "fulfilled");
    const rejected = [e1, e2].filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_revision" },
    });

    // Archive projectC, then verify withdrawSpaceProject still succeeds!
    await database.pool.query(
      "UPDATE projects SET archived_at = now() WHERE id = $1",
      [projectC],
    );
    const beforeWithdraw = await getSpace(database.db, owner, space1.id);
    const afterWithdraw = await withdrawSpaceProject(
      database.db,
      owner,
      space1.id,
      projectC,
      beforeWithdraw.revision,
    );

    expect(afterWithdraw.scopeGeneration).toBe(
      beforeWithdraw.scopeGeneration + 1,
    );

    // Retire & restore lifecycle.
    const retired = await updateSpace(
      database.db,
      owner,
      space1.id,
      afterWithdraw.revision,
      { action: "retire" },
    );

    expect(retired.status).toBe("retired");
    expect(retired.retiredAt).not.toBeNull();
    expect(retired.canEdit).toBe(false);

    await expect(
      updateSpace(database.db, owner, space1.id, retired.revision, {
        action: "rename",
        name: "Cannot Rename Retired",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "space_retired" },
    });

    const restored = await updateSpace(
      database.db,
      owner,
      space1.id,
      retired.revision,
      { action: "restore" },
    );

    expect(restored.status).toBe("active");
    expect(restored.retiredAt).toBeNull();

    // 50-project limit refuses 51st project.
    const batchProjects: string[] = [];

    for (let i = 0; i < 50; i += 1) {
      const pid = await seedProject(database.db, {
        slug: `cap-proj-${i}-${randomUUID().slice(0, 6)}`,
      });

      await addProjectMember(database.db, {
        projectId: pid,
        userId: owner.id,
        role: "owner",
      });
      batchProjects.push(pid);
    }

    const capSpace = await createSpace(database.db, owner, "cap-space", {
      slug: "cap-space-50",
      name: "Cap Space 50",
      projectIds: batchProjects,
    });

    expect(capSpace.projects).toHaveLength(50);

    const extraProject = await seedProject(database.db, {
      slug: "cap-proj-51",
    });

    await addProjectMember(database.db, {
      projectId: extraProject,
      userId: owner.id,
      role: "owner",
    });

    await expect(
      enrollSpaceProject(
        database.db,
        owner,
        capSpace.id,
        extraProject,
        capSpace.revision,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "space_project_limit_exceeded" },
    });
  });

  it("links and unlinks guarded references and evaluates per-viewer availability", async () => {
    const owner = await insertUser("member");
    const readerNoProj = await insertUser("member");
    const projectId = await seedProject(database.db, { slug: "ref-proj" });

    await addProjectMember(database.db, {
      projectId,
      userId: owner.id,
      role: "owner",
    });
    const { runId } = await seedScratchRun(database.db, {
      projectId,
      createdByUserId: owner.id,
      visibility: "project",
      status: "Done",
    });

    const space = await createSpace(database.db, owner, "ref-space-1", {
      slug: "ref-space",
      name: "Ref Space",
      projectIds: [projectId],
    });

    await setSpaceMember(
      database.db,
      owner,
      space.id,
      readerNoProj.id,
      space.revision,
      { role: "reader" },
    );
    const updated = await getSpace(database.db, owner, space.id);

    const ref = await linkSpaceReference(
      database.db,
      owner,
      space.id,
      updated.revision,
      {
        refKind: "discussion",
        projectId,
        targetId: runId,
      },
    );

    expect(ref.available).toBe(true);

    const ownerView = await getSpace(database.db, owner, space.id);
    const readerView = await getSpace(database.db, readerNoProj, space.id);

    expect(ownerView.references[0]?.available).toBe(true);
    expect(readerView.references[0]?.available).toBe(false);

    // Unreadable target refuses with existence-safe 404.
    await expect(
      linkSpaceReference(database.db, owner, space.id, ownerView.revision, {
        refKind: "discussion",
        projectId,
        targetId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    const ok = await unlinkSpaceReference(
      database.db,
      owner,
      space.id,
      ref.referenceId,
      ownerView.revision,
    );

    expect(ok).toEqual({ ok: true });
  });

  it("never triggers 40P01 deadlocks when updateAdminUser races removeSpaceMember, setSpaceMember, and orphan_owner_recovery across multiple spaces", async () => {
    const admin = await insertUser("admin", { name: "Race Admin" });
    const ownerA = await insertUser("member", { name: "Race Owner A" });
    const ownerB = await insertUser("member", { name: "Race Owner B" });
    const originalOwner = await insertUser("member", {
      name: "Original Frozen Owner",
    });

    const multiSpaces = [];

    for (let i = 0; i < 8; i += 1) {
      const s = await createSpace(database.db, ownerA, `race-space-${i}`, {
        slug: `race-space-${i}-${randomUUID().slice(0, 6)}`,
        name: `Race Space ${i}`,
      });

      multiSpaces.push(s);
    }

    const targetSpace = multiSpaces[multiSpaces.length - 1];

    await setSpaceMember(
      database.db,
      ownerA,
      targetSpace.id,
      ownerB.id,
      targetSpace.revision,
      { role: "owner" },
    );

    // Phase 1: Race updateAdminUser(disabled / mustChangePassword) on ownerA
    // against removeSpaceMember(ownerB, targetSpace, ownerA) across 20 trials.
    for (let trial = 0; trial < 20; trial += 1) {
      await updateAdminUser({
        adminUserId: admin.id,
        targetUserId: ownerA.id,
        status: "active",
        mustChangePassword: false,
      });

      await database.pool.query(
        `UPDATE spaces SET owner_frozen_at = NULL WHERE id = ANY($1::text[])`,
        [multiSpaces.map((s) => s.id)],
      );

      const beforeTarget = await getSpace(database.db, ownerB, targetSpace.id);
      const isMember = beforeTarget.members.some((m) => m.userId === ownerA.id);

      if (!isMember) {
        await setSpaceMember(
          database.db,
          ownerB,
          targetSpace.id,
          ownerA.id,
          beforeTarget.revision,
          { role: "owner" },
        );
      }

      const freshTarget = await getSpace(database.db, ownerB, targetSpace.id);
      const disablePatch =
        trial % 2 === 0
          ? { status: "disabled" as const }
          : { mustChangePassword: true };

      const [adminOutcome, removeOutcome] = await Promise.allSettled([
        updateAdminUser({
          adminUserId: admin.id,
          targetUserId: ownerA.id,
          ...disablePatch,
        }),
        removeSpaceMember(
          database.db,
          ownerB,
          targetSpace.id,
          ownerA.id,
          freshTarget.revision,
        ),
      ]);

      expect(adminOutcome.status).toBe("fulfilled");

      if (removeOutcome.status === "rejected") {
        expect(removeOutcome.reason).toMatchObject({
          code: expect.stringMatching(/^(CONFLICT|PRECONDITION)$/),
        });
      }

      const afterTarget = await getSpace(database.db, ownerB, targetSpace.id);

      expect(afterTarget.ownerFrozen).toBe(false);
      if (removeOutcome.status === "fulfilled") {
        expect(afterTarget.members.some((m) => m.userId === ownerA.id)).toBe(
          false,
        );
        expect(afterTarget.revision).toBe(freshTarget.revision + 1);
      } else {
        expect(afterTarget.members.some((m) => m.userId === ownerA.id)).toBe(
          true,
        );
        expect(afterTarget.revision).toBe(freshTarget.revision);
      }

      const { rows: frozenOtherRows } = await database.pool.query<{
        id: string;
        owner_frozen_at: Date | null;
      }>(`SELECT id, owner_frozen_at FROM spaces WHERE id = ANY($1::text[])`, [
        multiSpaces.slice(0, -1).map((s) => s.id),
      ]);

      for (const row of frozenOtherRows) {
        expect(row.owner_frozen_at).not.toBeNull();
      }
    }

    // Phase 2: Race updateAdminUser(disabled / mustChangePassword) on ownerA
    // against setSpaceMember(ownerB, targetSpace, ownerA -> contributor) across 15 trials.
    for (let trial = 0; trial < 15; trial += 1) {
      await updateAdminUser({
        adminUserId: admin.id,
        targetUserId: ownerA.id,
        status: "active",
        mustChangePassword: false,
      });

      await database.pool.query(
        `UPDATE spaces SET owner_frozen_at = NULL WHERE id = ANY($1::text[])`,
        [multiSpaces.map((s) => s.id)],
      );

      const beforeTarget = await getSpace(database.db, ownerB, targetSpace.id);
      const existingA = beforeTarget.members.find(
        (m) => m.userId === ownerA.id,
      );

      if (existingA?.role !== "owner") {
        await setSpaceMember(
          database.db,
          ownerB,
          targetSpace.id,
          ownerA.id,
          beforeTarget.revision,
          { role: "owner" },
        );
      }

      const freshTarget = await getSpace(database.db, ownerB, targetSpace.id);
      const disablePatch =
        trial % 2 === 0
          ? { status: "disabled" as const }
          : { mustChangePassword: true };

      const [adminOutcome, setOutcome] = await Promise.allSettled([
        updateAdminUser({
          adminUserId: admin.id,
          targetUserId: ownerA.id,
          ...disablePatch,
        }),
        setSpaceMember(
          database.db,
          ownerB,
          targetSpace.id,
          ownerA.id,
          freshTarget.revision,
          { role: "contributor" },
        ),
      ]);

      expect(adminOutcome.status).toBe("fulfilled");

      const afterTarget = await getSpace(database.db, ownerB, targetSpace.id);
      const memberA = afterTarget.members.find((m) => m.userId === ownerA.id);

      if (setOutcome.status === "fulfilled") {
        expect(memberA?.role).toBe("contributor");
        expect(afterTarget.revision).toBe(freshTarget.revision + 1);
      } else {
        expect(setOutcome.reason).toMatchObject({
          code: "CONFLICT",
          details: { reason: "stale_revision" },
        });
        expect(memberA?.role).toBe("owner");
        expect(afterTarget.revision).toBe(freshTarget.revision);
      }
    }

    // Phase 3: Race updateAdminUser(disabled) on candidate against orphan_owner_recovery.
    const orphanSpace = await createSpace(
      database.db,
      originalOwner,
      "race-orphan-space",
      {
        slug: `race-orphan-${randomUUID().slice(0, 6)}`,
        name: "Race Orphan Space",
      },
    );

    await updateAdminUser({
      adminUserId: admin.id,
      targetUserId: originalOwner.id,
      status: "disabled",
    });

    for (let trial = 0; trial < 10; trial += 1) {
      await updateAdminUser({
        adminUserId: admin.id,
        targetUserId: ownerA.id,
        status: "active",
        mustChangePassword: false,
      });

      await database.pool.query(
        `DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`,
        [orphanSpace.id, ownerA.id],
      );
      await database.pool.query(
        `UPDATE spaces SET owner_frozen_at = now() WHERE id = $1`,
        [orphanSpace.id],
      );

      const { rows: revRows } = await database.pool.query<{ revision: number }>(
        `SELECT revision FROM spaces WHERE id = $1`,
        [orphanSpace.id],
      );
      const currentRev = revRows[0].revision;

      const [adminOutcome, recoverOutcome] = await Promise.allSettled([
        updateAdminUser({
          adminUserId: admin.id,
          targetUserId: ownerA.id,
          status: "disabled",
        }),
        updateSpace(database.db, admin, orphanSpace.id, currentRev, {
          action: "orphan_owner_recovery",
          targetUserId: ownerA.id,
          reason: `Concurrent recovery trial ${trial}`,
        }),
      ]);

      expect(adminOutcome.status).toBe("fulfilled");

      if (recoverOutcome.status === "rejected") {
        expect(recoverOutcome.reason).toMatchObject({
          code: "CONFLICT",
          details: { reason: "stale_revision" },
        });
      }

      const { rows: afterRows } = await database.pool.query<{
        owner_frozen_at: Date | null;
      }>(`SELECT owner_frozen_at FROM spaces WHERE id = $1`, [orphanSpace.id]);

      expect(afterRows[0].owner_frozen_at).not.toBeNull();
    }

    // Phase 4: 4-way concurrent race across both UUID orderings (low->high and high->low):
    // updateAdminUser(ownerA) + updateAdminUser(ownerB) + removeSpaceMember(A->B) + removeSpaceMember(B->A).
    const [lowOwner, highOwner] =
      ownerA.id < ownerB.id ? [ownerA, ownerB] : [ownerB, ownerA];

    for (let trial = 0; trial < 10; trial += 1) {
      await updateAdminUser({
        adminUserId: admin.id,
        targetUserId: lowOwner.id,
        status: "active",
        mustChangePassword: false,
      });
      await updateAdminUser({
        adminUserId: admin.id,
        targetUserId: highOwner.id,
        status: "active",
        mustChangePassword: false,
      });
      await database.pool.query(
        `UPDATE spaces SET owner_frozen_at = NULL WHERE id = ANY($1::text[])`,
        [multiSpaces.map((s) => s.id)],
      );

      // Either removal can win the previous trial. Restore from the surviving owner.
      const { rows: currentOwners } = await database.pool.query<{ id: string }>(
        "SELECT user_id AS id FROM space_members WHERE space_id=$1 AND role='owner'",
        [targetSpace.id],
      );
      const [survivor, other] = currentOwners.some(
        ({ id }) => id === lowOwner.id,
      )
        ? [lowOwner, highOwner]
        : [highOwner, lowOwner];
      const state = await getSpace(database.db, survivor, targetSpace.id);

      if (
        !state.members.some(
          (member) => member.userId === other.id && member.role === "owner",
        )
      ) {
        await setSpaceMember(
          database.db,
          survivor,
          targetSpace.id,
          other.id,
          state.revision,
          { role: "owner" },
        );
      }

      const fresh = await getSpace(database.db, lowOwner, targetSpace.id);

      const outcomes = await Promise.allSettled([
        updateAdminUser({
          adminUserId: admin.id,
          targetUserId: lowOwner.id,
          status: "disabled",
        }),
        updateAdminUser({
          adminUserId: admin.id,
          targetUserId: highOwner.id,
          mustChangePassword: true,
        }),
        removeSpaceMember(
          database.db,
          lowOwner,
          targetSpace.id,
          highOwner.id,
          fresh.revision,
        ),
        removeSpaceMember(
          database.db,
          highOwner,
          targetSpace.id,
          lowOwner.id,
          fresh.revision,
        ),
      ]);

      expect(outcomes[0].status).toBe("fulfilled");
      expect(outcomes[1].status).toBe("fulfilled");

      for (const removeRes of [outcomes[2], outcomes[3]]) {
        if (removeRes.status === "rejected") {
          expect(removeRes.reason).toMatchObject({
            code: expect.stringMatching(
              /^(CONFLICT|PRECONDITION|ACCOUNT_INACTIVE|PASSWORD_CHANGE_REQUIRED)$/,
            ),
          });
        }
      }
    }
  });

  it("IT-EDGE-SPC-01 preserves existence-safe 404 without leaking targetUser existence or status to unauthorized callers", async () => {
    const owner = await insertUser("member", { name: "Secret Space Owner" });
    const nonMember = await insertUser("member", { name: "Non Member" });
    const globalAdmin = await insertUser("admin", { name: "Unenrolled Admin" });
    const disabledTarget = await insertUser("member", {
      name: "Disabled Target",
      accountStatus: "disabled",
    });
    const missingTargetId = randomUUID();

    const space = await createSpace(database.db, owner, "secret-space-404", {
      slug: `secret-404-${randomUUID().slice(0, 6)}`,
      name: "Secret 404 Space",
    });

    // Neither non-member nor unenrolled global admin can probe disabled or missing targetUserId.
    for (const caller of [nonMember, globalAdmin]) {
      for (const targetId of [disabledTarget.id, missingTargetId]) {
        const setErr = await setSpaceMember(
          database.db,
          caller,
          space.id,
          targetId,
          space.revision,
          { role: "reader" },
        ).catch((err) => err);

        expect(setErr).toMatchObject({
          code: "PRECONDITION",
          message: "Space not found",
        });
        expect(setErr.details).toBeUndefined();

        const removeErr = await removeSpaceMember(
          database.db,
          caller,
          space.id,
          targetId,
          space.revision,
        ).catch((err) => err);

        expect(removeErr).toMatchObject({
          code: "PRECONDITION",
          message: "Space not found",
        });
        expect(removeErr.details).toBeUndefined();
      }
    }

    // Non-member non-admin calling orphan_owner_recovery also gets existence-safe 404 without targetUser leak.
    for (const targetId of [disabledTarget.id, missingTargetId]) {
      const recErr = await updateSpace(
        database.db,
        nonMember,
        space.id,
        space.revision,
        {
          action: "orphan_owner_recovery",
          targetUserId: targetId,
          reason: "Probe",
        },
      ).catch((err) => err);

      expect(recErr).toMatchObject({
        code: "PRECONDITION",
        message: "Space not found",
      });
      expect(recErr.details).toBeUndefined();
    }
  });
});
