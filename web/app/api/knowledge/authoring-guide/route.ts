import "server-only";

import type { NextResponse } from "next/server";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { requireActiveSession } from "@/lib/authz";
import {
  knowledgeErrorResponse,
  knowledgeJson,
} from "@/lib/brain/knowledge-http";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";
import { getDb } from "@/lib/db/client";
import { librarianConversations, projects } from "@/lib/db/schema";
import { authorizeKnowledge } from "@/lib/brain/knowledge-access";
import { MaisterError } from "@/lib/errors";
import { readMemoryAuthoringSettings } from "@/lib/memory-authoring/settings";

const scope = z
  .strictObject({
    projectId: z.string().min(1).max(128).optional(),
    workspace: z.literal("personal").optional(),
  })
  .refine(({ projectId, workspace }) => !projectId || !workspace);

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const query = new URL(request.url).searchParams;

    requireKnowledgeQueryKeys(query, ["projectId", "workspace"]);
    const target = scope.safeParse(Object.fromEntries(query));

    if (!target.success)
      throw new MaisterError("CONFIG", "Select one authoring destination");
    const db = getDb();
    const settings = await readMemoryAuthoringSettings(db);
    const { projectId, workspace } = target.data;
    let language = settings.knowledgeLanguage;

    if (projectId) {
      const [project] = await db.transaction(async (tx) => {
        await authorizeKnowledge(
          tx,
          { kind: "user", userId: user.id },
          { kind: "project", projectId },
          "knowledge:read",
        );

        return tx
          .select({ language: projects.knowledgeLanguage })
          .from(projects)
          .where(eq(projects.id, projectId));
      });

      language = project?.language ?? language;
    } else if (workspace === "personal") {
      const [conversation] = await db
        .select({ language: librarianConversations.personalMemoryLanguage })
        .from(librarianConversations)
        .where(eq(librarianConversations.userId, user.id));

      language = conversation?.language ?? language;
    }
    const response = knowledgeJson(settings.authoringGuide);

    response.headers.set("X-MAISter-Knowledge-Language", language);

    return response;
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/authoring-guide");
  }
}
