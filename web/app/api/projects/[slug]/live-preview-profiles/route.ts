import { eq } from "drizzle-orm";
import { z } from "zod";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession, requireProjectActionForUser } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { livePreviewProfiles, projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { approveLivePreviewProfile, livePreviewProfileDraft, livePreviewProfileId, saveLivePreviewProfile } from "@/lib/project-config-persistence/live-preview";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type Context = { params: Promise<{ slug: string }> };
const approval = z.strictObject({ id: livePreviewProfileId, digest: z.string().regex(/^[a-f0-9]{64}$/u) });

async function projectFor(slug: string, userId: string) {
  const db = getDb();
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug));
  if (!project) throw new MaisterError("PRECONDITION", "Project is unavailable");
  await requireProjectActionForUser(userId, project.id, "editSettings");
  return { db, projectId: project.id };
}

export async function GET(_request: Request, { params }: Context) {
  try {
    const [{ slug }, actor] = await Promise.all([params, requireActiveSession()]);
    const { db, projectId } = await projectFor(slug, actor.id);
    const profiles = await db.select().from(livePreviewProfiles).where(eq(livePreviewProfiles.projectId, projectId));
    return privateJson({ profiles });
  } catch (error) {
    return privateErrorResponse(error, "List live preview profiles");
  }
}

export async function PUT(request: Request, { params }: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const [{ slug }, actor] = await Promise.all([params, requireActiveSession()]);
    const { db, projectId } = await projectFor(slug, actor.id);
    const draft = livePreviewProfileDraft.safeParse(await readBoundedJson(request, 32768));
    if (!draft.success) return privateJson({ message: "Invalid live preview profile" }, 422);
    return privateJson(await saveLivePreviewProfile(db, projectId, actor.id, draft.data));
  } catch (error) {
    return privateErrorResponse(error, "Save live preview profile");
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const [{ slug }, actor] = await Promise.all([params, requireActiveSession()]);
    const { db, projectId } = await projectFor(slug, actor.id);
    const input = approval.safeParse(await readBoundedJson(request, 4096));
    if (!input.success) return privateJson({ message: "Invalid preview profile approval" }, 422);
    return privateJson(await approveLivePreviewProfile(db, projectId, actor.id, input.data.id, input.data.digest));
  } catch (error) {
    return privateErrorResponse(error, "Approve live preview profile");
  }
}
