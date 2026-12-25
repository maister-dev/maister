import type { TestInfo } from "@playwright/test";

import { createHash } from "node:crypto";

// The invocation already owns the database. Repeated selections inside it
// must also own distinct mutable rows.
export function scenarioNamespace(info: TestInfo): string {
  return createHash("sha256")
    .update(
      JSON.stringify([info.project.name, info.testId, info.repeatEachIndex]),
    )
    .digest("hex")
    .slice(0, 20);
}
