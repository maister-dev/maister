import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { cp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { createCompanyGrants } from "@/lib/company/grants";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";

export async function seedInstallationBinding(
  db: Db,
  adminId: string,
  marker: string,
  agent: Readonly<{ stem: string; name: string; source: string }>,
): Promise<string> {
  const { source, stem, name } = agent;

  await cp(resolve("test-fixtures/rah-native"), source, { recursive: true });
  await writeFile(
    join(source, `maister-agents/${stem}.md`),
    `---\nname: ${name}\ndescription: Observe active projects\nkind: operational\ncompletion: {contract: operational_v1}\nspecialist:\n  responsibilities: [Inspect recent project runs]\n  targetClasses: [stand]\nmode: session\nworkspace: none\ntriggers: [manual, cron]\nrisk_tier: read_only\n---\nInspect recent project runs.\n`,
  );
  const installed = await installPackageRevision({
    source,
    version: `rah/installation-${marker}`,
    db,
  });

  await trustPackageRevision({ packageInstallId: installed.id, db });
  const grants = await createCompanyGrants(db, adminId, {
    principalKind: "user",
    principalId: adminId,
    actions: ["specialists:manage", "specialists:read"],
    idempotencyKey: randomUUID(),
  });
  const agentId = `rah:${stem}`;
  const definition = await resolveInstalledAgentDefinition(db, {
    agentId,
    packageInstallId: installed.id,
  });
  const { specialist } = await createCompanySpecialistBinding(
    db,
    adminId,
    agentId,
    {
      owner: { kind: "company", companyId: grants.page.companyId },
      packageInstallId: installed.id,
      packageRevision: definition.resolvedRevision!,
      definitionSha256: agentDefinitionSha256(definition.parsed),
      enabled: true,
      configuration: {},
      grantActions: [],
      idempotencyKey: randomUUID(),
      installationGrant: {
        schemaVersion: 1,
        reach: "active_projects",
        scopes: ["projects:read", "agent_memory:read"],
        memoryEnabled: true,
      },
    },
  );

  return specialist.bindingId;
}
