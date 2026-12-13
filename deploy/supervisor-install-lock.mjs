import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export async function withInstallationTransition(path, effect, signal) {
  const deadline = performance.now() + 30_000;
  for (;;) {
    signal?.throwIfAborted();
    const db = new DatabaseSync(path);
    try {
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (error?.code !== "ERR_SQLITE_ERROR" || error.errcode !== 5) throw error;
        if (performance.now() >= deadline)
          throw new Error("Another supervisor service transition is in progress. Check status before retrying.");
        await delay(100, undefined, { signal });
        continue;
      }
      try {
        return await effect();
      } finally {
        db.exec("ROLLBACK");
      }
    } finally {
      db.close();
    }
  }
}
