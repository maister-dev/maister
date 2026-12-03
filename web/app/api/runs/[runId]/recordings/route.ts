import { desc, eq } from "drizzle-orm";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { chunkedRecordings } from "@/lib/db/schema";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const [{ runId }, user] = await Promise.all([params, requireActiveSession()]);
    return privateJson({ items: await getDb().transaction(async (tx) => {
      await authorizeRunMediaReader(runId, user.id)(tx);
      return tx.select({ id: chunkedRecordings.id, name: chunkedRecordings.name, sizeBytes: chunkedRecordings.sizeBytes })
        .from(chunkedRecordings).where(eq(chunkedRecordings.runId, runId)).orderBy(desc(chunkedRecordings.createdAt)).limit(50);
    }) });
  } catch (error) {
    return privateErrorResponse(error, "List chunked recordings");
  }
}
