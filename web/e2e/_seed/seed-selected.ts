import type { Pool } from "pg";
import type { SelectedBrowserSet } from "../browser-fixture-profiles";
import type { BrowserRecords, E2EM22Fixture, E2EUserFixture } from "./fixtures";

import { readPlannedSets } from "../browser-selection";

import { seedM43CutoverFixture } from "./cutover-history";
import { createE2EDbPool } from "./db";
import {
  createRegistrationFixture,
  orchestratorWriters,
  reviewWriters,
  runWriters,
  seedBoard,
  seedProductArtifactReview,
  seedProductBoardDeferral,
  seedProductLaunch,
  seedSocialBoard,
  seedMentions,
  seedBrowserBase,
  seedBrowserSpaces,
  seedExecutionHostFixture,
  seedHumanAskFixture,
  seedInstalledPackageFixture,
  seedPlatformAgentsFixture,
  seedM16Fixture,
  seedMember,
  seedReviewProject,
  seedScratchDetailFixture,
  seedScratchProject,
  writeSeedFixtures,
} from "./seed-e2e";
import {
  seedActivityFeedFixture,
  seedWorkTableFixture,
  seedDeskFixture,
} from "./work";

type ProjectSet = Exclude<SelectedBrowserSet, "users">;
type Writers = {
  [K in ProjectSet]: () => Promise<BrowserRecords[K]>;
};

function selectedWriters(pool: Pool, admin: E2EUserFixture): Writers {
  const adminId = admin.id;
  let review: Promise<E2EM22Fixture> | undefined;
  const workbench = (): Promise<E2EM22Fixture> =>
    (review ??= seedReviewProject(pool, adminId));

  return {
    registration: createRegistrationFixture,
    flowViewer: () => seedInstalledPackageFixture(pool, adminId),
    platformAgents: () => seedPlatformAgentsFixture(pool, adminId),
    activityFeed: () => seedActivityFeedFixture(pool, adminId),
    humanAsk: () => seedHumanAskFixture(pool, adminId),
    workTable: () => seedWorkTableFixture(pool, adminId),
    desk: () => seedDeskFixture(pool),
    socialBoard: () => seedSocialBoard(pool, adminId),
    mentions: () => seedMentions(pool, adminId),
    productLaunch: () => seedProductLaunch(pool, adminId),
    productBoardDeferral: () => seedProductBoardDeferral(pool, adminId),
    productArtifactReview: () => seedProductArtifactReview(pool, adminId),
    board: () => seedBoard(pool, adminId),
    executionHost: () => seedExecutionHostFixture(pool, adminId),
    m16: () => seedM16Fixture(pool, adminId),
    m22: workbench,
    m43Cutover: async () => seedM43CutoverFixture(pool, await workbench()),
    scratch: () => seedScratchProject(pool, adminId),
    scratchDetail: () => seedScratchDetailFixture(pool, adminId),
    spaces: () => seedBrowserSpaces(pool, adminId),
    ...reviewWriters(pool, admin),
    ...runWriters(pool, adminId),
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
    const writers = selectedWriters(pool, base.users.admin);
    const byKey: Partial<Pick<BrowserRecords, ProjectSet>> = {};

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
