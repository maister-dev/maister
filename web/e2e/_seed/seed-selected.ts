import type { Pool } from "pg";
import type { SelectedBrowserSet } from "../browser-fixture-profiles";
import type { E2EFixtures } from "./fixtures";

import { readPlannedSets } from "../browser-selection";

import { createE2EDbPool } from "./db";
import {
  orchestratorWriters,
  seedBoard,
  seedBrowserBase,
  seedBrowserSpaces,
  seedExecutionHostFixture,
  seedM16Fixture,
  seedMember,
  seedReviewProject,
  seedScratchDetailFixture,
  seedScratchProject,
  writeSeedFixtures,
} from "./seed-e2e";

type ProjectSet = Exclude<SelectedBrowserSet, "users">;
type Writers = {
  [K in ProjectSet]: () => Promise<E2EFixtures["byKey"][K]>;
};

function selectedWriters(pool: Pool, adminId: string): Writers {
  return {
    board: () => seedBoard(pool, adminId),
    executionHost: () => seedExecutionHostFixture(pool, adminId),
    m16: () => seedM16Fixture(pool, adminId),
    m22: () => seedReviewProject(pool, adminId),
    scratch: () => seedScratchProject(pool, adminId),
    scratchDetail: () => seedScratchDetailFixture(pool, adminId),
    spaces: () => seedBrowserSpaces(pool, adminId),
    ...orchestratorWriters(pool, adminId),
  };
}

async function seedSelectedDatabase(): Promise<void> {
  const { DB_URL, MAISTER_E2E_STATE_ROOT } = process.env;

  if (!DB_URL || !MAISTER_E2E_STATE_ROOT)
    throw new Error(
      "Selected seeds require an invocation-owned database and selection",
    );
  const sets = await readPlannedSets(MAISTER_E2E_STATE_ROOT);
  const pool = createE2EDbPool(DB_URL);

  try {
    const base = await seedBrowserBase(pool);
    const users = sets.includes("users")
      ? { ...base.users, member: await seedMember(pool) }
      : base.users;
    const writers = selectedWriters(pool, base.users.admin.id);
    const byKey: Partial<Pick<E2EFixtures["byKey"], ProjectSet>> = {};

    for (const key of sets) {
      if (key === "users") continue;
      const record = await writers[key]();

      Object.assign(byKey, { [key]: record });
    }

    await writeSeedFixtures(pool, { ...base, users, byKey });
    // eslint-disable-next-line no-console
    console.info(
      JSON.stringify({
        event: "browser-seed",
        sets: ["admin", "platform", ...sets],
      }),
    );
  } finally {
    await pool.end();
  }
}

await seedSelectedDatabase();
