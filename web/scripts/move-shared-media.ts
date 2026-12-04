import { z } from "zod";

import { closeDb, getDb } from "@/lib/db/client";
import { queueSharedMediaMove } from "@/lib/execution-host/shared-media-locations";

const argumentsSchema = z.tuple([z.guid(), z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)]);
const [publicationId, profileId] = argumentsSchema.parse(process.argv.slice(2));
try {
  await queueSharedMediaMove(getDb(), publicationId, profileId);
  process.stdout.write(JSON.stringify({ publicationId, profileId, state: "scheduled" }) + "\n");
} finally {
  await closeDb();
}
