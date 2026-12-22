import type { Pool } from "pg";
import type { SelectedBrowserSet } from "../browser-fixture-profiles";
import type { E2EFixtures } from "./fixtures";

import { readPlannedSets } from "../browser-selection";

import { createE2EDbPool } from "./db";
import {
  seedBoard,
  seedBrowserBase,
  seedBrowserSpaces,
  seedM16Fixture,
  seedMember,
  seedReviewProject,
  seedScratchDetailFixture,
  seedScratchProject,
  writeSeedFixtures,
} from "./seed-e2e";

type ProjectSet = Exclude<SelectedBrowserSet, "users">;
type Writers = {
  [K in ProjectSet]: (
    pool: Pool,
    adminId: string,
  ) => Promise<E2EFixtures["byKey"][K]>;
};

const writers = {
  board: seedBoard,
  m16: seedM16Fixture,
  m22: seedReviewProject,
  scratch: seedScratchProject,
  scratchDetail: seedScratchDetailFixture,
  spaces: seedBrowserSpaces,
} satisfies Writers;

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
    const byKey: Partial<Pick<E2EFixtures["byKey"], ProjectSet>> = {};

    for (const key of sets) {
      if (key === "users") continue;
      const record = await writers[key](pool, base.users.admin.id);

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
