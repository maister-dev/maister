import type { ChildProcess } from "node:child_process";
import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

import { expect } from "vitest";

type ResponderProcess = Readonly<{
  child: ChildProcess;
  exited: Promise<number | null>;
  output: () => string;
}>;

type Interruption = {
  database: StartedPostgresTestDb;
  hitlRequestId: string;
  startResponder: () => ResponderProcess;
};

/** Stop the real responder after acceptance, before the input reaches the wire. */
export function interruptPermissionDispatch(input: Interruption): Promise<void> {
  return interruptResponder(input, "execution_commands",
    `NEW.state = 'delivering' AND NEW.id = (SELECT delivery_command_id FROM hitl_requests WHERE id = '${input.hitlRequestId}')`);
}

/** Stop the real responder after host input delivery, before the manager ACK commits. */
export function interruptPermissionInputAcknowledgement(input: Interruption): Promise<void> {
  return interruptResponder(input, "hitl_requests",
    `NEW.id = '${input.hitlRequestId}' AND NEW.responded_at IS NOT NULL`);
}

async function interruptResponder(input: Interruption, table: string, condition: string): Promise<void> {
  const { database, startResponder } = input;
  let responder: ResponderProcess | undefined;
  const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
  const trigger = `permission_ack_${randomUUID().replaceAll("-", "")}`;
  const lock = await database.pool.connect();

  try {
    await lock.query("SELECT pg_advisory_lock(260912, $1)", [lockKey]);
    await database.pool.query(
      `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${condition} THEN PERFORM pg_advisory_xact_lock(260912, ${lockKey}); END IF; RETURN NEW; END $$`,
    );
    await database.pool.query(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
    );
    responder = startResponder();
    await expect
      .poll(
        async () => {
          if (responder?.child.exitCode !== null)
            throw new Error(responder?.output());
          const waiting = await database.pool.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260912 AND objid = $1 AND NOT granted",
            [lockKey],
          );

          return waiting.rows[0].count;
        },
        { timeout: 30_000, interval: 25 },
      )
      .toBe(1);
    expect(responder.child.kill("SIGKILL")).toBe(true);
    await responder.exited;
    expect(responder.child.signalCode).toBe("SIGKILL");
  } finally {
    responder?.child.kill("SIGKILL");
    await responder?.exited;
    await lock.query("SELECT pg_advisory_unlock_all()");
    lock.release();
    await database.pool.query(
      `DROP TRIGGER IF EXISTS ${trigger} ON ${table}`,
    );
    await database.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
  }
}
