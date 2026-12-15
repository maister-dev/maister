import { randomUUID } from "node:crypto";
import { realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

// Check the signed reader capability before replacing a stopped installation.
// The installer cannot inspect the connector account's protected state.
export function assertConnectorStateReader(manifest) {
  if (manifest.connectorStateReader !== 2) {
    throw new Error("[FIX] The signed release cannot read browser enrollment state. Keep the current supervisor installed.");
  }
}

async function installationLockPath(path) {
  // The parent and the elevated launcher can see the same installation through
  // different aliases. SQLite must open the same canonical path in both processes.
  return join(await realpath(dirname(path)), basename(path));
}

export async function withInstallationTransition(path, effect, signal) {
  const lockPath = await installationLockPath(path);
  const deadline = performance.now() + 120_000;
  for (;;) {
    signal?.throwIfAborted();
    const db = new DatabaseSync(lockPath);
    try {
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (error?.code !== "ERR_SQLITE_ERROR" || (error.errcode & 0xff) !== 5) throw error;
        if (performance.now() >= deadline)
          throw new Error("Another supervisor service transition is in progress. Check status before retrying.");
        await delay(100, undefined, { signal });
        continue;
      }
      return await effect();
    } finally {
      // This connection holds only the writer lock. Closing rolls back an
      // open transaction without a second statement masking effect failures.
      db.close();
    }
  }
}

export async function withStartCoordinator(path, effect) {
  const db = new DatabaseSync(await installationLockPath(path));
  try {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (error?.code !== "ERR_SQLITE_ERROR" || (error.errcode & 0xff) !== 5) throw error;
      return { acquired: false };
    }
    return { acquired: true, value: await effect() };
  } finally {
    db.close();
  }
}

// System configuration may be mounted separately from the installed release.
export async function publishSystemFile(destination, contents, verify) {
  const staged = join(dirname(destination), ".maister-" + randomUUID());
  await writeFile(staged, contents, { mode: 0o644, flag: "wx", flush: true });
  try {
    verify?.(staged);
    await rename(staged, destination);
  } finally {
    await rm(staged, { force: true });
  }
}
