import type { Page } from "@playwright/test";
import type { Pool } from "pg";
import type { SeededConversationEvidence } from "./conversation-evidence";
import type { RealWeb } from "../../test-support/real-web";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { resolvePostgresDbUrl } from "../../lib/db/postgres-url";
import { startRealWeb } from "../../test-support/real-web";
import { resolveTestWorktreesRoot } from "../../test-support/worktree-test-root";

import { createE2EDbPool, withE2EDb } from "./db";
import { browserStatePath } from "./state";

/** Isolation cutover is irreversible. Keep this receipt in a separate database in the invocation's own container. */
export async function withPrivateReceipt(
  page: Page,
  inspect: (
    fixture: SeededConversationEvidence & { web: RealWeb; pool: Pool },
  ) => Promise<void>,
  execution?: {
    supervisorUrl?: string;
    prepare?: (
      seed: SeededConversationEvidence & { pool: Pool },
    ) => Promise<void>;
    scenario?: "comparison" | "journey" | "history";
    seedScrollFiller?: boolean;
    controlledConversationHost?: boolean;
    hostKey?: string;
  },
): Promise<void> {
  const dbName = "private_receipt_" + randomUUID().replaceAll("-", "");
  const url = new URL(resolvePostgresDbUrl());
  const runtimeRoot = browserStatePath(dbName);
  const password = randomUUID();
  const authSecret = randomUUID();
  const privateEnvironment = {
    // Four isolated Web servers can share the lane's PostgreSQL instance with
    // the main Web process, migration clients and dedicated LISTEN sessions.
    MAISTER_DB_POOL_MAX: "4",
    E2E_PAC_DISPOSABLE_LIVE: undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
  };

  url.pathname = "/" + dbName;
  await withE2EDb(async (admin) => {
    const cleanup = new AsyncDisposableStack();

    try {
      await admin.query("CREATE DATABASE " + dbName);
      cleanup.defer(async () => {
        await admin.query("DROP DATABASE " + dbName);
      });
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "e2e/_seed/conversation-evidence.ts",
          execution?.scenario ?? "decision",
          ...(execution?.seedScrollFiller ? ["--scroll-filler"] : []),
        ],
        {
          env: {
            ...process.env,
            ...privateEnvironment,
            AUTH_SECRET: authSecret,
            DB_URL: url.href,
            MAISTER_RECEIPT_FIXTURE_PASSWORD: password,
          },
        },
      );
      const line = stdout
        .split("\n")
        .find((entry) => entry.startsWith("receipt="));

      if (!line)
        throw new Error("No controlled conversation receipt was created");
      const seed: SeededConversationEvidence = JSON.parse(
        line.slice("receipt=".length),
      );
      const pool = createE2EDbPool(url.href);

      cleanup.defer(() => pool.end());
      await execution?.prepare?.({ ...seed, pool });
      const web = await startRealWeb({
        databaseUrl: url.href,
        authSecret,
        // A retained receipt must work offline. A second database must never
        // acknowledge events from the primary Playwright host's outbox.
        supervisorUrl: execution?.supervisorUrl ?? "http://127.0.0.1:1",
        controlledConversationHost: execution?.controlledConversationHost,
        runtimeRoot,
        worktreesRoot: resolveTestWorktreesRoot("e2e", process.env),
        env: {
          AUTH_URL: undefined,
          ...privateEnvironment,
          MAISTER_AUTH_LOCAL_ENABLED: "true",
          MAISTER_SCHEDULER_TIMER_ENABLED:
            execution?.supervisorUrl && !execution.controlledConversationHost
              ? "true"
              : "false",
          MAISTER_SELECTED_EXECUTION_HOST_KEY:
            execution?.controlledConversationHost
              ? "eh_" + randomUUID().replaceAll("-", "")
              : execution?.hostKey,
        },
      });

      cleanup.defer(() => web.stop());
      await page.context().clearCookies();
      await page.goto(web.url + "/login");
      await page.locator('input[name="email"]').fill(seed.email);
      await page.locator('input[name="password"]').fill(password);
      await page.locator('form button[type="submit"]').click();
      await page.waitForURL(
        (current) =>
          current.origin === web.url && current.pathname !== "/login",
      );
      await inspect({ ...seed, pool, web });
    } finally {
      await cleanup.disposeAsync();
    }
  });
}
