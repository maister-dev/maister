import { sql } from "drizzle-orm";

import type { Db } from "@/lib/execution-host/db";

const selectedPeerWriter = sql`set_config('maister.execution_host_registry_writer', 'v2', true)`;

export async function declareExecutionHostRegistryWriter(
  tx: Pick<Db, "execute">,
): Promise<void> {
  await tx.execute(sql`select ${selectedPeerWriter}`);
}

export async function declareStageDHostRegistryWriter(
  tx: Pick<Db, "execute">,
): Promise<void> {
  await tx.execute(
    sql`select ${selectedPeerWriter}, set_config('maister.stage_d_host_registry_writer', 'v1', true)`,
  );
}

export async function declareStageDPlacementWriter(
  tx: Pick<Db, "execute">,
): Promise<void> {
  await tx.execute(
    sql`select set_config('maister.stage_d_placement_writer', 'v1', true)`,
  );
}
