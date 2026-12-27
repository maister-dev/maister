import type { NativeHost } from "./darwin-isolation/host-contract.d.mts";

import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { startRealSupervisor } from "./real-supervisor";
import { readFixtureSupervisorIdentity } from "./supervisor-identity";

type ExternalHost = Pick<NativeHost, "url" | "launches" | "stop">;

function countLaunches(stateDir: string): number {
  const db = new DatabaseSync(join(stateDir, "state.sqlite"), {
    readOnly: true,
  });

  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM command_receipts
       WHERE kind IN ('session.create', 'workspace.run')
         AND phase IN ('accepted', 'completed')`,
      )
      .get();

    assert(row && typeof row.count === "number", "Missing launch count");

    return row.count;
  } finally {
    db.close();
  }
}

async function portableHost(root: string, repo: string): Promise<ExternalHost> {
  const host = await startRealSupervisor({
    runtimeRoot: join(root, "runtime"),
    stateDir: join(root, "db"),
    workspaceRoots: [join(root, "worktrees"), repo],
    fixtureAdapters: ["codex"],
  });

  return {
    url: host.url,
    launches: () => countLaunches(host.stateDir),
    stop: host.stop,
  };
}

async function nativeHost(root: string, runnerId: string): Promise<NativeHost> {
  const modulePath = fileURLToPath(
    new URL("./darwin-isolation/host.mts", import.meta.url),
  );
  const { bootNativeHost } = (await import(
    /* @vite-ignore */ modulePath
  )) as typeof import("./darwin-isolation/host-contract.d.mts");

  return bootNativeHost(root, runnerId);
}

export async function bootExternalIsolationHost(
  root: string,
  runnerId: string,
  repo: string,
): Promise<
  ExternalHost & Readonly<{ hostKey: string; native: NativeHost | null }>
> {
  const native =
    process.platform === "darwin" ? await nativeHost(root, runnerId) : null;
  const host = native ?? (await portableHost(root, repo));

  try {
    // Both fixtures must prove their live identity over the same v2 wire contract.
    const identity = await readFixtureSupervisorIdentity(host.url);

    if (native) {
      const { hostKey, bootId, storeId } = native.capability;

      assert.deepEqual(identity, { hostKey, bootId, storeId });
    }

    return {
      url: host.url,
      hostKey: identity.hostKey,
      native,
      launches: host.launches,
      stop: host.stop,
    };
  } catch (error) {
    await host.stop();
    throw error;
  }
}
