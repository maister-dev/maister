import type { Pool } from "pg";
import type { E2EProjectFixture, E2ESpacesFixture } from "./fixtures";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { insertUser } from "./users";

type CreateProject = (
  pool: Pool,
  project: Readonly<{
    slug: string;
    projectName: string;
    userId: string;
    repoPath: string;
  }>,
) => Promise<Pick<E2EProjectFixture, "projectId" | "projectSlug">>;

const SPACES_ALPHA_SLUG = "e2e-space-alpha";
const SPACES_BETA_SLUG = "e2e-space-beta";
const SPACES_EXCLUDED_SLUG = "e2e-space-excluded";
const SPACES_RESTRICTED_EMAIL = "e2e-space-restricted@maister.local";
const SPACES_RESTRICTED_PASSWORD = "E2eSpaceRestricted!1";
const SPACES_GLOBAL_ADMIN_EMAIL = "e2e-space-global-admin@maister.local";
const SPACES_GLOBAL_ADMIN_PASSWORD = "E2eSpaceAdmin!1";

export async function seedSpacesFixture(
  pool: Pool,
  adminId: string,
  runtimeRoot: string,
  seedLaunchableProjectFixture: CreateProject,
): Promise<E2ESpacesFixture> {
  await pool.query(
    `DELETE FROM spaces WHERE slug IN ('e2e-space-a', 'e2e-space-b', 'e2e-space-empty', 'e2e-space-retired')`,
  );
  await pool.query(`DELETE FROM users WHERE email IN ($1, $2)`, [
    SPACES_RESTRICTED_EMAIL,
    SPACES_GLOBAL_ADMIN_EMAIL,
  ]);

  const restrictedMember = await insertUser(pool, {
    email: SPACES_RESTRICTED_EMAIL,
    password: SPACES_RESTRICTED_PASSWORD,
    name: "E2E Space Restricted",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
  const globalAdminNoSpace = await insertUser(pool, {
    email: SPACES_GLOBAL_ADMIN_EMAIL,
    password: SPACES_GLOBAL_ADMIN_PASSWORD,
    name: "E2E Space Global Admin",
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });

  const projAlpha = await seedLaunchableProjectFixture(pool, {
    slug: SPACES_ALPHA_SLUG,
    projectName: "E2E Space Alpha",
    userId: adminId,
    repoPath: path.join(runtimeRoot, "repos", SPACES_ALPHA_SLUG),
  });
  const projBeta = await seedLaunchableProjectFixture(pool, {
    slug: SPACES_BETA_SLUG,
    projectName: "E2E Space Beta",
    userId: adminId,
    repoPath: path.join(runtimeRoot, "repos", SPACES_BETA_SLUG),
  });
  const projExcluded = await seedLaunchableProjectFixture(pool, {
    slug: SPACES_EXCLUDED_SLUG,
    projectName: "E2E Space Excluded",
    userId: adminId,
    repoPath: path.join(runtimeRoot, "repos", SPACES_EXCLUDED_SLUG),
  });

  // Restricted member has access to projAlpha ONLY (zero access to projBeta or projExcluded).
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'member')`,
    [randomUUID(), projAlpha.projectId, restrictedMember.id],
  );

  const spaceA = {
    id: randomUUID(),
    slug: "e2e-space-a",
    name: "E2E Space A",
  };
  const spaceB = {
    id: randomUUID(),
    slug: "e2e-space-b",
    name: "E2E Space B",
  };
  const spaceEmpty = {
    id: randomUUID(),
    slug: "e2e-space-empty",
    name: "E2E Space Empty",
  };
  const spaceRetired = {
    id: randomUUID(),
    slug: "e2e-space-retired",
    name: "E2E Space Retired",
  };

  await pool.query(
    `INSERT INTO spaces (id, slug, name, description, status, scope_generation, revision, retired_at, retired_by_user_id, created_by_user_id)
     VALUES
       ($1, $2, $3, 'Primary cross-repo space', 'active', 1, 1, NULL, NULL, $13),
       ($4, $5, $6, 'Secondary space sharing alpha', 'active', 1, 1, NULL, NULL, $13),
       ($7, $8, $9, 'Empty space with zero projects', 'active', 1, 1, NULL, NULL, $13),
       ($10, $11, $12, 'Retired space with historical link', 'retired', 2, 2, now(), $13, $13)`,
    [
      spaceA.id,
      spaceA.slug,
      spaceA.name,
      spaceB.id,
      spaceB.slug,
      spaceB.name,
      spaceEmpty.id,
      spaceEmpty.slug,
      spaceEmpty.name,
      spaceRetired.id,
      spaceRetired.slug,
      spaceRetired.name,
      adminId,
    ],
  );

  for (const s of [spaceA, spaceB, spaceEmpty, spaceRetired]) {
    await pool.query(
      `INSERT INTO space_members (space_id, user_id, role, added_by_user_id)
       VALUES ($1, $2, 'owner', $2)`,
      [s.id, adminId],
    );
  }

  await pool.query(
    `INSERT INTO space_members (space_id, user_id, role, added_by_user_id)
     VALUES ($1, $2, 'reader', $3)`,
    [spaceA.id, restrictedMember.id, adminId],
  );

  await pool.query(
    `INSERT INTO space_projects (id, space_id, project_id, status, role_label, added_by_user_id, added_in_generation)
     VALUES
       ($1, $2, $3, 'active', 'platform', $10, 1),
       ($4, $2, $5, 'active', 'plugins', $10, 1),
       ($6, $7, $3, 'active', 'platform', $10, 1),
       ($8, $9, $3, 'active', 'platform', $10, 1)`,
    [
      randomUUID(),
      spaceA.id,
      projAlpha.projectId,
      randomUUID(),
      projBeta.projectId,
      randomUUID(),
      spaceB.id,
      randomUUID(),
      spaceRetired.id,
      adminId,
    ],
  );

  return {
    projAlpha: {
      id: projAlpha.projectId,
      slug: projAlpha.projectSlug,
      name: "E2E Space Alpha",
    },
    projBeta: {
      id: projBeta.projectId,
      slug: projBeta.projectSlug,
      name: "E2E Space Beta",
    },
    projExcluded: {
      id: projExcluded.projectId,
      slug: projExcluded.projectSlug,
      name: "E2E Space Excluded",
    },
    spaceA,
    spaceB,
    spaceEmpty,
    spaceRetired,
    restrictedMember,
    globalAdminNoSpace,
  };
}
