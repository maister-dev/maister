import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";

import { withE2EDb } from "./db";
import { seedInstallationBinding } from "./installation-specialist";
import { browserStatePath } from "./state";

import { createCompanyGrants } from "@/lib/company/grants";
import * as schema from "@/lib/db/schema";

async function seedClipboardSpecialist(): Promise<void> {
  const [adminId, marker] = process.argv.slice(2);

  if (!adminId || !/^[a-f0-9]{8}$/.test(marker))
    throw new Error("Expected the clipboard administrator and scenario marker");
  await withE2EDb(async (pool) => {
    const db = drizzle(pool, { schema });

    await createCompanyGrants(db, adminId, {
      principalKind: "user",
      principalId: adminId,
      actions: ["assignments:read", "assignments:submit", "assignments:update"],
      idempotencyKey: randomUUID(),
    });
    await seedInstallationBinding(db, adminId, marker, {
      stem: `clip-observer-${marker}`,
      name: `Clipboard observer ${marker}`,
      source: browserStatePath(
        `runtime/clip-specialist-home-${marker}/installation-source`,
      ),
    });
  });
}

void seedClipboardSpecialist();
