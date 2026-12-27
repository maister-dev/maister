import { Pool } from "pg";
import { expect, it, onTestFinished } from "vitest";

import {
  closeTestPool,
  connectSharedPostgresTestDbTemplate,
  createTestPool,
  startMainAndBrainPostgresTestDbTemplate,
  startMainPostgresTestDbTemplate,
} from "../pg-container";

it("clones the migrated schema without sharing case writes or rebuilding containers", async () => {
  const template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "fault_template",
    poolMax: 2,
  });

  onTestFinished(() => template.stop());
  const first = await template.createDatabase();
  let second: typeof first | undefined;

  try {
    const ledgers = await first.pool.query(
      "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id",
    );
    const brain = await first.pool.query(
      "SELECT hash, created_at FROM drizzle.__drizzle_brain_migrations ORDER BY id",
    );

    expect(ledgers.rows.length).toBeGreaterThan(0);
    expect(brain.rows.length).toBeGreaterThan(0);
    await first.pool.query("CREATE TABLE case_private (id serial PRIMARY KEY)");
    await first.pool.query("INSERT INTO case_private DEFAULT VALUES");
    await first.pool.query(
      "UPDATE users SET email = 'first-case@example.test'",
    );
    second = await template.createDatabase();
    expect(second.container.getId()).toBe(first.container.getId());
    expect(second.databaseUrl).not.toBe(first.databaseUrl);
    expect(second.pool.options.max).toBe(2);
    expect(
      (
        await second.pool.query(
          "SELECT to_regclass('case_private') AS relation",
        )
      ).rows,
    ).toEqual([{ relation: null }]);
    expect(
      (
        await second.pool.query(
          "SELECT email FROM users WHERE email = 'first-case@example.test'",
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await second.pool.query(
          "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id",
        )
      ).rows,
    ).toEqual(ledgers.rows);
    expect(
      (
        await second.pool.query(
          "SELECT hash, created_at FROM drizzle.__drizzle_brain_migrations ORDER BY id",
        )
      ).rows,
    ).toEqual(brain.rows);
  } finally {
    await first.stop();
    if (second) {
      expect((await second.pool.query("SELECT 1 AS alive")).rows).toEqual([
        { alive: 1 },
      ]);
      await second.stop();
    }
  }
});

it("freezes the template and drops a case even when its pool was closed incorrectly", async () => {
  const template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "fault_frozen",
  });

  onTestFinished(() => template.stop());
  const database = await template.createDatabase();
  const templateUrl = new URL(database.databaseUrl);

  templateUrl.pathname = "/fault_frozen";
  const frozenPool = new Pool({ connectionString: templateUrl.href });
  const adminUrl = new URL(database.databaseUrl);

  adminUrl.pathname = "/postgres";
  const admin = createTestPool({ connectionString: adminUrl.href });

  try {
    await expect(frozenPool.query("SELECT 1")).rejects.toMatchObject({
      code: "55000",
    });
    await database.pool.end();
    await expect(database.stop()).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: "Called end on pool more than once",
        }),
      ],
    });
    expect(
      (
        await admin.query(
          "SELECT datname FROM pg_database WHERE datname = $1",
          [new URL(database.databaseUrl).pathname.slice(1)],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    try {
      await frozenPool.end();
    } finally {
      await closeTestPool(admin);
    }
  }
});

it("reports an unclosed case while reclaiming its pool and container", async () => {
  const template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "fault_leak",
  });
  let databaseUrl = "";

  try {
    const database = await template.createDatabase();

    databaseUrl = database.databaseUrl;
    await database.pool.query("SELECT 1");
  } finally {
    await expect(template.stop()).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: expect.stringContaining("unclosed cases"),
        }),
      ],
    });
  }
  await expect(template.createDatabase()).rejects.toThrow(
    "template is stopping",
  );
  const probe = new Pool({ connectionString: databaseUrl });

  try {
    await expect(probe.query("SELECT 1")).rejects.toThrow();
  } finally {
    await probe.end();
  }
});

it("settles a pending allocation before stopping its template", async () => {
  const template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "fault_pending",
  });
  const allocating = template.createDatabase();
  const stopping = template.stop();

  await Promise.all([
    expect(allocating).rejects.toThrow(
      "allocation interrupted by template shutdown",
    ),
    expect(stopping).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: "test database allocation interrupted by template shutdown",
        }),
      ],
    }),
  ]);
});

it("keeps identical keys private across main clones and exposes committed writes on each second connection", async () => {
  const template = await startMainPostgresTestDbTemplate({
    databaseName: "main_clone_visibility",
    poolMax: 2,
  });

  onTestFinished(() => template.stop());

  async function verifyClone(marker: string): Promise<string> {
    const database = await template.createDatabase();

    try {
      const name = new URL(database.databaseUrl).pathname.slice(1);
      const writer = await database.pool.connect();

      try {
        await writer.query(
          "CREATE TABLE private_key (id integer PRIMARY KEY, value text)",
        );
        await writer.query("INSERT INTO private_key VALUES (1, $1)", [marker]);
        const result = await database.pool.query<{
          name: string;
          writer: string;
          value: string;
          brain: string | null;
        }>(`SELECT current_database() AS name,
          current_setting('maister.task_launch_writer') AS writer,
          value, to_regclass('drizzle.__drizzle_brain_migrations') AS brain
          FROM private_key WHERE id = 1`);

        expect(result.rows).toEqual([
          { name, writer: "v3", value: marker, brain: null },
        ]);
      } finally {
        writer.release();
      }

      return name;
    } finally {
      await database.stop();
    }
  }

  const clones = await Promise.allSettled([
    verifyClone("first"),
    verifyClone("second"),
  ]);
  const errors = clones.flatMap((clone) =>
    clone.status === "rejected" ? [clone.reason] : [],
  );

  if (errors.length)
    throw new AggregateError(errors, "Main clone visibility failed");
  const names = clones.flatMap((clone) =>
    clone.status === "fulfilled" ? [clone.value] : [],
  );

  expect(new Set(names).size).toBe(2);
});

it("connects multiple isolated handles to a shared frozen template without stopping its owner container", async () => {
  const owner = await startMainPostgresTestDbTemplate({
    databaseName: "shared_owner_template",
  });

  onTestFinished(() => owner.stop());

  const firstHandle = await connectSharedPostgresTestDbTemplate(
    owner.descriptor,
  );
  const firstDb = await firstHandle.createDatabase();

  try {
    await firstDb.pool.query(
      "CREATE TABLE handle_private (id integer PRIMARY KEY)",
    );
    await firstDb.pool.query("INSERT INTO handle_private VALUES (1)");
  } finally {
    await firstDb.stop();
  }
  await firstHandle.stop();

  const secondHandle = await connectSharedPostgresTestDbTemplate(
    owner.descriptor,
  );
  const secondDb = await secondHandle.createDatabase();

  try {
    expect(secondDb.container.getId()).toBe(owner.descriptor.containerId);
    expect(
      (
        await secondDb.pool.query(
          "SELECT to_regclass('handle_private') AS relation",
        )
      ).rows,
    ).toEqual([{ relation: null }]);
  } finally {
    await secondDb.stop();
    await secondHandle.stop();
  }

  await expect(
    connectSharedPostgresTestDbTemplate({
      ...owner.descriptor,
      templateName: "postgres",
    }),
  ).rejects.toThrow('shared test database template "postgres" is not frozen');
});
