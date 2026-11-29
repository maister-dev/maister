"use server";

import { isMaisterError } from "@/lib/errors";
import {
  listProductHandoffTasks,
  productDiscussionSelection,
} from "@/lib/product-workspace/task-material";

export async function searchHandoffTasks(projectSlug: string, query: string) {
  const tasks = await listProductHandoffTasks(projectSlug, query);

  return tasks ? { ok: true as const, tasks } : { ok: false as const };
}

export async function refreshHandoffDiscussion(runId: string) {
  try {
    const discussion = await productDiscussionSelection(runId);

    return { ok: true as const, discussion };
  } catch (error) {
    if (!isMaisterError(error)) throw error;

    return { ok: false as const };
  }
}
