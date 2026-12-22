import type { TestInfo } from "@playwright/test";
import type { E2EUserFixture } from "./fixtures";

import { withE2EDb } from "./db";
import { scenarioNamespace } from "./scenario-namespace";
import { insertUser } from "./users";

// Account lifecycle tests may delete the row or leave durable audit references.
// The invocation database owns these rows until teardown.
export function accountForCase(
  info: TestInfo,
  access: Pick<
    Parameters<typeof insertUser>[1],
    "role" | "accountStatus" | "mustChangePassword"
  >,
): Promise<E2EUserFixture> {
  const suffix = scenarioNamespace(info);
  const identity = `${access.accountStatus}-${suffix}`;

  return withE2EDb((pool) =>
    insertUser(pool, {
      name: `E2E ${access.role} ${identity}`,
      email: `e2e-${identity}@maister.local`,
      password: `E2e!${suffix}`,
      ...access,
    }),
  );
}

export function activeMemberForCase(info: TestInfo): Promise<E2EUserFixture> {
  return accountForCase(info, {
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
}
