import { Duplex } from "node:stream";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";

import { closePostgresPool, createPostgresPool } from "../pool-lifecycle";

type WirePeerMode =
  { kind: "drop-query"; pattern: RegExp } | { kind: "keep-open" };

function authenticationOk(): Buffer {
  const frame = Buffer.alloc(9);

  frame[0] = 0x52; // 'R'
  frame.writeInt32BE(8, 1);
  frame.writeInt32BE(0, 5);

  return frame;
}

function commandComplete(tag: string): Buffer {
  const payload = Buffer.from(`${tag}\0`, "utf8");
  const frame = Buffer.alloc(5 + payload.length);

  frame[0] = 0x43; // 'C'
  frame.writeInt32BE(4 + payload.length, 1);
  payload.copy(frame, 5);

  return frame;
}

function readyForQuery(status: "I" | "T"): Buffer {
  const frame = Buffer.alloc(6);

  frame[0] = 0x5a; // 'Z'
  frame.writeInt32BE(5, 1);
  frame[5] = status.charCodeAt(0);

  return frame;
}

class FakePostgresSocket extends Duplex {
  private authenticated = false;
  private buffer = Buffer.alloc(0);

  constructor(private readonly mode: WirePeerMode) {
    super();
  }

  setNoDelay(): this {
    return this;
  }

  connect(): this {
    queueMicrotask(() => {
      if (!this.destroyed) this.emit("connect");
    });

    return this;
  }

  dropBackend(): void {
    this.push(null);
    this.destroy();
  }

  override _read(): void {}

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length > 0) {
      if (!this.authenticated) {
        if (this.buffer.length < 4) break;
        const length = this.buffer.readInt32BE(0);

        if (this.buffer.length < length) break;
        this.buffer = this.buffer.subarray(length);
        this.authenticated = true;
        this.push(Buffer.concat([authenticationOk(), readyForQuery("I")]));
        continue;
      }
      if (this.buffer.length < 5) break;
      const messageType = String.fromCharCode(this.buffer[0]);
      const length = this.buffer.readInt32BE(1);

      if (this.buffer.length < 1 + length) break;
      const payload = this.buffer.subarray(5, 1 + length);

      this.buffer = this.buffer.subarray(1 + length);
      if (messageType === "X") {
        this.push(null);
        this.destroy();
        break;
      }
      if (messageType === "Q") {
        const query = payload.subarray(0, -1).toString("utf8");

        if (this.mode.kind === "drop-query" && this.mode.pattern.test(query)) {
          queueMicrotask(() => this.dropBackend());
          break;
        }
        const isBegin = /^\s*begin\b/iu.test(query);

        this.push(
          Buffer.concat([
            commandComplete(isBegin ? "BEGIN" : "SELECT 0"),
            readyForQuery(isBegin ? "T" : "I"),
          ]),
        );
      }
    }
    callback();
  }
}

describe("PostgreSQL pool lifecycle", () => {
  it("closes the pool cleanly when a checked-out transaction loses its backend connection", async () => {
    const pool = createPostgresPool({
      host: "127.0.0.1",
      port: 5432,
      database: "test",
      user: "test",
      max: 1,
      stream: () =>
        new FakePostgresSocket({
          kind: "drop-query",
          pattern: /DROP_ME/u,
        }),
    });
    const db = drizzle(pool);

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 'DROP_ME'`);
      }),
    ).rejects.toThrow(
      /Failed query: rollback|Connection terminated unexpectedly/u,
    );

    const closed = await Promise.race([
      closePostgresPool(pool).then(() => "closed" as const),
      new Promise<"timed-out">((resolve) =>
        setTimeout(() => resolve("timed-out"), 2_000),
      ),
    ]);

    expect(closed).toBe("closed");
    expect(pool.totalCount).toBe(0);
  });

  it("still emits pool error on idle disconnect and caller error on checked-out disconnect", async () => {
    const sockets: FakePostgresSocket[] = [];
    const pool = createPostgresPool({
      host: "127.0.0.1",
      port: 5432,
      database: "test",
      user: "test",
      max: 2,
      stream: () => {
        const socket = new FakePostgresSocket({ kind: "keep-open" });

        sockets.push(socket);

        return socket;
      },
    });
    const poolErrors: Error[] = [];

    pool.on("error", (error) => {
      poolErrors.push(error);
    });

    const idleClient = await pool.connect();

    idleClient.release();
    expect(sockets).toHaveLength(1);
    const idleDisconnected = new Promise<void>((resolve) => {
      pool.once("error", () => resolve());
    });

    sockets[0].dropBackend();
    await idleDisconnected;
    expect(poolErrors).toHaveLength(1);
    expect(poolErrors[0].message).toContain(
      "Connection terminated unexpectedly",
    );

    const checkedOut = await pool.connect();
    const clientErrors: Error[] = [];
    const clientDisconnected = new Promise<void>((resolve) => {
      checkedOut.on("error", (error) => {
        clientErrors.push(error);
        resolve();
      });
    });

    sockets[1].dropBackend();
    await clientDisconnected;
    checkedOut.release(true);
    expect(clientErrors).toHaveLength(1);
    expect(clientErrors[0].message).toContain(
      "Connection terminated unexpectedly",
    );

    await closePostgresPool(pool);
    expect(pool.totalCount).toBe(0);
  });
});
