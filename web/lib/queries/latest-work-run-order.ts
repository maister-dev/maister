import { desc, isNull } from "drizzle-orm";

import { runs, workspaces } from "@/lib/db/schema";

// Orphan reconciliation can leave multiple workspaces for the same Run.
export const latestWorkRunOrder = [
  runs.taskId,
  desc(runs.startedAt),
  desc(runs.id),
  desc(isNull(workspaces.removedAt)),
  workspaces.id,
];
