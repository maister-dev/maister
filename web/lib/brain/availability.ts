import "server-only";

import type { Project } from "@/lib/db/schema";
import type { BrainUiDb } from "@/lib/brain/ui-queries";

import { isBrainSchemaApplied } from "./guard";

import { getDb } from "@/lib/db/client";

export interface ProjectBrainTabAvailability {
  brainSchemaApplied: boolean;
  brainEnabled?: boolean;
  embeddingConfigured?: boolean;
}

export function canShowProjectBrainTab({
  brainSchemaApplied,
}: ProjectBrainTabAvailability): boolean {
  return brainSchemaApplied;
}

export async function isProjectBrainIndexingAvailable(
  project: Pick<Project, "brainEnabled">,
): Promise<boolean> {
  if (!project.brainEnabled) return false;

  const db = getDb() as unknown as BrainUiDb;

  return isBrainSchemaApplied(db);
}
