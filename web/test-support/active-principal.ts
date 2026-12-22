import type { users } from "@/lib/db/schema";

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
