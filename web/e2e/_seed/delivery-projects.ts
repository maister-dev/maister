import type { TestInfo } from "@playwright/test";
import type { PoolClient } from "pg";
import type { E2ESpacesFixture } from "./fixtures";

import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";

import { addProjectMember } from "../../test-support/librarian-seed";

import { withE2ETransaction } from "./db";
import { loadSpacesFixtures } from "./fixtures";
import { insertProjectRecord } from "./project-record";
import { scenarioNamespace } from "./scenario-namespace";

import { spaceMembers, spaceProjects, spaces } from "@/lib/db/schema";

export async function insertDeliverySpace(
  client: PoolClient,
  space: Readonly<{
    id: string;
    name: string;
    projectIds: readonly [string, ...string[]];
  }>,
): Promise<string> {
  const {
    rows: [actor],
  } = await client.query<{ id: string }>(
    "SELECT id FROM users WHERE email=$1",
    [loadSpacesFixtures().adminEmail],
  );

  if (!actor) throw new Error("Delivery requires the signed-in admin");
  const db = drizzle(client);

  await db.insert(spaces).values({
    id: space.id,
    slug: `run-${space.id}`,
    name: space.name,
    createdByUserId: actor.id,
  });
  await db
    .insert(spaceMembers)
    .values({ spaceId: space.id, userId: actor.id, role: "owner" });
  await db.insert(spaceProjects).values(
    space.projectIds.map((projectId) => ({
      spaceId: space.id,
      projectId,
      addedInGeneration: 1,
    })),
  );

  return actor.id;
}

// Publication advances both task counters. Keep these rows and their release
// receipts in the owning invocation DB, separate from the shared navigation map.
export async function deliveryProjects(
  info: TestInfo,
): Promise<Pick<E2ESpacesFixture, "projAlpha" | "projBeta">> {
  const suffix = scenarioNamespace(info);
  const projAlpha = {
    id: randomUUID(),
    slug: `delivery-alpha-${suffix}`,
    name: "Delivery Alpha",
  };
  const projBeta = {
    id: randomUUID(),
    slug: `delivery-beta-${suffix}`,
    name: "Delivery Beta",
  };

  return withE2ETransaction(async (client) => {
    await insertProjectRecord(client, {
      ...projAlpha,
      taskKey: "DA" + suffix.slice(0, 8).toUpperCase(),
      nextTaskNumber: 1,
    });
    await insertProjectRecord(client, {
      ...projBeta,
      taskKey: "DB" + suffix.slice(0, 8).toUpperCase(),
      nextTaskNumber: 1,
    });
    // The origin chooser requires a second visible Space for Alpha.
    const userId = await insertDeliverySpace(client, {
      id: randomUUID(),
      name: "Other delivery",
      projectIds: [projAlpha.id],
    });

    for (const project of [projAlpha, projBeta]) {
      await addProjectMember(drizzle(client), {
        projectId: project.id,
        userId,
        role: "owner",
      });
    }

    return { projAlpha, projBeta };
  });
}
