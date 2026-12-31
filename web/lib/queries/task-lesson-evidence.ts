import "server-only";

import { getDb } from "@/lib/db/client";
import { readAuthorizedTaskEvidence } from "@/lib/knowledge-learning/project-lessons";

export async function readAuthorizedTaskLessonEvidence(params: {
  runId: string;
  userId: string;
  evidenceId: string;
}) {
  return readAuthorizedTaskEvidence(getDb(), params);
}
