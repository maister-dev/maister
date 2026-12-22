import type { Pool } from "pg";
import type { E2EUserFixture } from "./fixtures";

import { randomUUID } from "node:crypto";

import bcrypt from "bcryptjs";

export async function insertUser(
  pool: Pool,
  input: {
    email: string;
    password: string;
    name: string;
    role: "admin" | "member" | "viewer";
    accountStatus: "pending" | "active" | "disabled";
    mustChangePassword: boolean;
  },
): Promise<E2EUserFixture> {
  const id = randomUUID();
  const passwordHash = await bcrypt.hash(input.password, 12);

  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.name,
      input.email,
      passwordHash,
      input.role,
      input.accountStatus,
      input.mustChangePassword,
    ],
  );

  return {
    id,
    email: input.email,
    password: input.password,
    name: input.name,
  };
}
