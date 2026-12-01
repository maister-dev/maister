import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import { register } from "@/app/(auth)/actions";
import { POST as registerRoutePost } from "@/app/api/auth/register/route";
import { verifyPassword } from "@/lib/password";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

// Mock auth module to avoid Next.js session requirement in tests
vi.mock("@/auth", () => ({
  signIn: vi.fn(),
  auth: vi.fn(),
  handlers: {},
}));

// Mock getDb to use test container
vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "register_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

function registerRequest(input: {
  email: string;
  name: string;
  password: string;
}): NextRequest {
  return new NextRequest("http://localhost/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

describe("register action (integration)", () => {
  it("migration seeds exactly one bootstrap admin with must_change_password", async () => {
    const admins = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.role, "admin"));

    expect(admins).toHaveLength(1);
    expect(admins[0].email).toBe("admin@maister.local");
    expect(admins[0].accountStatus).toBe("active");
    expect(admins[0].mustChangePassword).toBe(true);
  });

  it("public registration never grants admin (always member)", async () => {
    const result = await register({
      name: "First User",
      email: "first@test.com",
      password: "SecurePassword123",
    });

    expect(result).toEqual({ ok: true, status: "pending" });

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "first@test.com"));

    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("member");
    expect(rows[0].accountStatus).toBe("pending");
    expect(rows[0].mustChangePassword).toBe(false);

    // The bootstrap admin remains the only admin.
    const admins = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.role, "admin"));

    expect(admins).toHaveLength(1);
  });

  it("public register API returns only pending status", async () => {
    const response = await registerRoutePost(
      registerRequest({
        name: "Route User",
        email: "route-user@test.com",
        password: "SecurePassword123",
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ status: "pending" });

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "route-user@test.com"));

    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("member");
    expect(rows[0].accountStatus).toBe("pending");
  });

  it("second user becomes member", async () => {
    await register({
      name: "First User",
      email: "first2@test.com",
      password: "SecurePassword123",
    });

    const result = await register({
      name: "Second User",
      email: "second@test.com",
      password: "SecurePassword123",
    });

    expect(result.ok).toBe(true);

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "second@test.com"));

    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("member");
    expect(rows[0].accountStatus).toBe("pending");
  });

  it("duplicate email returns error", async () => {
    await register({
      name: "User A",
      email: "dup@test.com",
      password: "SecurePassword123",
    });

    const result = await register({
      name: "User B",
      email: "dup@test.com",
      password: "SecurePassword123",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("duplicate");
    }
  });

  it("password less than 12 characters returns weak error", async () => {
    const result = await register({
      name: "Weak Password User",
      email: "weak@test.com",
      password: "Short1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("weak");
    }
  });

  it("invalid email returns invalid error", async () => {
    const result = await register({
      name: "Invalid Email User",
      email: "not-an-email",
      password: "SecurePassword123",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("invalid");
    }
  });

  it("password is hashed and not stored as plaintext", async () => {
    const plainPassword = "SecurePassword123";

    await register({
      name: "Hashed Password User",
      email: "hashed@test.com",
      password: plainPassword,
    });

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "hashed@test.com"));

    expect(rows).toHaveLength(1);
    const user = rows[0];

    expect(user.passwordHash).not.toBe(plainPassword);
    expect(user.passwordHash).toBeTruthy();

    const matches = await verifyPassword(plainPassword, user.passwordHash);

    expect(matches).toBe(true);
  });

  it("email is normalized to lowercase", async () => {
    const result = await register({
      name: "Uppercase Email User",
      email: "MixedCase@TEST.COM",
      password: "SecurePassword123",
    });

    expect(result.ok).toBe(true);

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "mixedcase@test.com"));

    expect(rows).toHaveLength(1);
  });

  it("duplicate email with different casing returns duplicate error", async () => {
    await register({
      name: "User 1",
      email: "CaseSens@TEST.COM",
      password: "SecurePassword123",
    });

    const result = await register({
      name: "User 2",
      email: "casesens@test.com",
      password: "SecurePassword123",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("duplicate");
    }
  });

  it("user name is stored correctly", async () => {
    const testName = "Alice Wonder";

    await register({
      name: testName,
      email: "alice@test.com",
      password: "SecurePassword123",
    });

    const rows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "alice@test.com"));

    expect(rows[0].name).toBe(testName);
  });

  it("multiple registrations with different emails all succeed", async () => {
    const result1 = await register({
      name: "User 1",
      email: "user1@test.com",
      password: "SecurePassword123",
    });

    const result2 = await register({
      name: "User 2",
      email: "user2@test.com",
      password: "SecurePassword123",
    });

    const result3 = await register({
      name: "User 3",
      email: "user3@test.com",
      password: "SecurePassword123",
    });

    expect(result1.ok).toBe(true);
    expect(result2.ok).toBe(true);
    expect(result3.ok).toBe(true);

    const allUsers = await db.select().from(schema.users);

    expect(allUsers.length).toBeGreaterThanOrEqual(3);
  });

  it("refuses registration with 403 UNAUTHORIZED (local_registration_disabled) when local registration is disabled", async () => {
    const { resetAuthConfigCache } = await import("@/lib/auth/config");
    const prev = process.env.MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED;

    process.env.MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED = "false";
    resetAuthConfigCache();

    try {
      const response = await registerRoutePost(
        registerRequest({
          name: "Blocked Signup",
          email: "blocked-signup@test.com",
          password: "SecurePassword123",
        }),
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "local_registration_disabled" },
      });

      const actionRes = await register({
        name: "Blocked Signup Action",
        email: "blocked-action@test.com",
        password: "SecurePassword123",
      });

      expect(actionRes).toEqual({
        ok: false,
        error: "registration_disabled",
      });
    } finally {
      if (prev === undefined) {
        delete process.env.MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED;
      } else {
        process.env.MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED = prev;
      }
      resetAuthConfigCache();
    }
  });
});
