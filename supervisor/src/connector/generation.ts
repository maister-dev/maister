import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The kernel releases an exclusive SQLite lock on exit, even after a crash.
// A reused PID or a new connector with the same credential cannot revive it.
function generationPath(directory: string, bootId: string): string {
  return join(directory, `channel-${bootId}.sqlite`);
}

export function ownConnectorGeneration(directory: string, bootId: string): () => Promise<void> {
  const path = generationPath(directory, bootId);
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    throw error;
  }
  return async () => {
    db.close();
    await rm(path, { force: true });
  };
}

export function connectorGenerationLive(directory: string, bootId: string): boolean {
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(generationPath(directory, bootId), { readOnly: true });
    probe.prepare("SELECT count(*) FROM sqlite_schema").get();
    return false;
  } catch (error) {
    if (error instanceof Error && "errcode" in error) {
      if (error.errcode === 5) return true; // SQLITE_BUSY
      if (error.errcode === 14) return false; // SQLITE_CANTOPEN
    }
    throw error;
  } finally {
    probe?.close();
  }
}
