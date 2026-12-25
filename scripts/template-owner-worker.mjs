import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Resolve the actual helper and migrations of the selected worktree.
const { startMainPostgresTestDbTemplate } = await import(
  pathToFileURL(join(process.cwd(), "test-support/pg-container.ts")).href
);

const value = Number(process.argv[2]);
assert(process.send && [1, 2].includes(value), "Start through check-template-ownership");
const template = await startMainPostgresTestDbTemplate({ databaseName: "isolation_peer" });
try {
  const clone = await template.createDatabase();
  try {
    await clone.pool.query("CREATE TABLE private_owner (id int PRIMARY KEY, value int)");
    await clone.pool.query("INSERT INTO private_owner VALUES (1, $1)", [value]);
    const request = once(process, "message");
    process.send({ value, container: clone.container.getId(), name: new URL(clone.databaseUrl).pathname });
    const [command] = await request;
    assert.equal(command, "check");
    const { rows } = await clone.pool.query("SELECT value FROM private_owner WHERE id = 1");
    assert.deepEqual(rows, [{ value }]);
  } finally {
    await clone.stop();
  }
} finally {
  await template.stop();
  process.disconnect();
}
