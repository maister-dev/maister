import type { SessionUser } from "@/lib/authz";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { users } from "@/lib/db/schema";

type Principal = Readonly<{
  id: string;
  email: string;
  name: string | null;
  role: "admin" | "member" | "viewer";
}>;

export function activePrincipal(input: Principal): typeof users.$inferInsert {
  return {
    ...input,
    accountStatus: "active",
    mustChangePassword: false,
    passwordHash: null,
  };
}

/** Return the persisted actor without assigning project or Space access. */
export async function insertActivePrincipal(
  db: Pick<NodePgDatabase, "insert">,
  input: Readonly<{ role: Principal["role"]; name?: string }>,
): Promise<SessionUser> {
  const id = randomUUID();
  const [actor] = await db
    .insert(users)
    .values(
      activePrincipal({
        id,
        email: `${id}@example.test`,
        name: input.name ?? `User ${id.slice(0, 6)}`,
        role: input.role,
      }),
    )
    .returning({
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
    });

  if (!actor) throw new Error("Active principal insert returned no user");

  return actor;
}
