import { execFileSync } from "node:child_process";

/**
 * Prepares the isolated E2E database before Next.js is allowed to boot.
 * Playwright starts `webServer` before `globalSetup`; keeping this outside
 * global setup lets the production migration guard observe an applied ledger.
 */
async function migrateE2eDatabase(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...environment,
    DB_URL: databaseUrl,
    NODE_ENV: "test",
  };

  for (const script of ["lib/db/migrate.ts", "lib/db/migrate-brain.ts"]) {
    execFileSync(
      "pnpm",
      ["exec", "tsx", "--import", "./scripts/_register-shim.mjs", script],
      { stdio: "inherit", env },
    );
  }
}

export async function prepareE2eDatabase(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  await migrateE2eDatabase(databaseUrl, environment);
  execFileSync("pnpm", ["exec", "tsx", "e2e/_seed/seed-e2e.ts"], {
    stdio: "inherit",
    env: { ...environment, DB_URL: databaseUrl, NODE_ENV: "test" },
  });
}

export async function prepareNativeCompanyBrainDatabase(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  await migrateE2eDatabase(databaseUrl, environment);
  execFileSync(
    "pnpm",
    ["exec", "tsx", "e2e/_seed/seed-native-company-brain.ts"],
    {
      stdio: "inherit",
      env: { ...environment, DB_URL: databaseUrl, NODE_ENV: "test" },
    },
  );
}
