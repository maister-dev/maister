type RunPreparation = (args: readonly string[], label: string) => Promise<void>;

/** Finish both journals before starting any seed or production server. */
async function migrateE2eDatabase(run: RunPreparation): Promise<void> {
  for (const script of ["lib/db/migrate.ts", "lib/db/migrate-brain.ts"]) {
    await run(["--import", "./scripts/_register-shim.mjs", script], script);
  }
}

export async function prepareBaseDatabase(run: RunPreparation): Promise<void> {
  await migrateE2eDatabase(run);
  await run(["e2e/_seed/seed-base.ts"], "Base seed");
}

export async function prepareSpacesDatabase(
  run: RunPreparation,
): Promise<void> {
  await migrateE2eDatabase(run);
  await run(["e2e/_seed/seed-spaces.ts"], "Spaces seed");
}

export async function prepareE2eDatabase(run: RunPreparation): Promise<void> {
  await migrateE2eDatabase(run);
  await run(["e2e/_seed/seed-e2e.ts"], "E2E seed");
}

export async function prepareNativeCompanyBrainDatabase(
  run: RunPreparation,
): Promise<void> {
  await migrateE2eDatabase(run);
  await run(["e2e/_seed/seed-native-company-brain.ts"], "Native company seed");
}
