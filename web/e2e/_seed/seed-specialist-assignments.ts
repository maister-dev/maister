/* eslint-disable no-console */
// Seeds company and project assignments for the admin plus an unrelated user's token,
// and prints their identifiers as JSON. Run with the server-only shim; the
// caller points HOME at a disposable directory for the package cache.
import type { Db } from "@/lib/execution-host/db";
import type { PreparedSpecialistAssignment } from "@/lib/specialist-assignments/types";

import { randomUUID } from "node:crypto";
import { cp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";

import { browserStatePath } from "./state";
import { createE2EDbPool } from "./db";

import { resolvePostgresDbUrl } from "@/lib/db/postgres-url";
import {
  agentDefinitionSha256,
  buildAgentActivitySnapshot,
} from "@/lib/agents/activity-snapshot";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import {
  resolveEffectiveAgentDefinition,
  resolveInstalledAgentDefinition,
} from "@/lib/agents/effective";
import { createCompanyGrants } from "@/lib/company/grants";
import { contentDigest } from "@/lib/evaluations/digest";
import { encodeKeysetCursor } from "@/lib/keyset-cursor";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import {
  activateInitialSpecialistAssignmentRunInTransaction,
  createSpecialistAssignment,
  getSpecialistAssignmentInputInTransaction,
} from "@/lib/specialist-assignments/store";
import { assignmentWorkDefinitionSchema } from "@/lib/specialist-assignments/work-types";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { prepareCompanySpecialistAssignment } from "@/test-support/specialist-assignment-seed";

async function seedInstallationBinding(
  db: Db,
  adminId: string,
  marker: string,
): Promise<string> {
  const source = browserStatePath(
    `runtime/specialist-home-${marker}/installation-source`,
  );

  await cp(resolve("test-fixtures/rah-native"), source, { recursive: true });
  await writeFile(
    join(source, "maister-agents/installation-observer.md"),
    "---\nname: Installation observer\ndescription: Observe active projects\nkind: operational\ncompletion: {contract: operational_v1}\nspecialist:\n  responsibilities: [Inspect recent project runs]\n  targetClasses: [stand]\nmode: session\nworkspace: none\ntriggers: [manual, cron]\nrisk_tier: read_only\n---\nInspect recent project runs.\n",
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
  const agentId = "rah:installation-observer";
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

async function seedPagedProjectWork(
  db: Db,
  adminId: string,
  projectId: string,
  marker: string,
  prepared: PreparedSpecialistAssignment,
): Promise<string> {
  const attachmentId = randomUUID();
  const parentRunId = randomUUID();
  const agentId = prepared.responsibleAgentId;
  const { packageInstallId, packageName, packageRevision, definitionSha256 } =
    prepared.standingDefinition;

  await db.execute(sql`INSERT INTO project_package_attachments
    (id,project_id,package_install_id,package_name)
    VALUES(${randomUUID()},${projectId},${packageInstallId},${packageName})`);
  await db.execute(sql`INSERT INTO agent_project_links
    (id,project_id,agent_id,enabled,can_read_brain)
    VALUES(${attachmentId},${projectId},${agentId},true,true)`);
  const assignment = await createSpecialistAssignment(db, adminId, {
    ...prepared,
    owner: { kind: "project", projectId },
    specialistBindingId: attachmentId,
    objectiveInput: {
      ...prepared.objectiveInput,
      objective: `Review project work ${marker}`,
    },
    origin: { kind: "manual", interactionId: randomUUID() },
  });
  const effective = await resolveEffectiveAgentDefinition(
    { projectId, agentId },
    db,
  );
  const snapshot = buildAgentActivitySnapshot(agentId, effective);
  const access = {
    schemaVersion: 1,
    state: "complete",
    generation: 1,
    restrictions: [],
  };
  const bounds = {
    schemaVersion: 1,
    maxDepth: 2,
    maxFanout: 64,
    maxActiveChildren: 64,
    maxChildRuns: 64,
    maxTokens: 100000,
    wallClockMinutes: 30,
    consecutiveFailures: 3,
  };

  await db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO runs
      (id,project_id,run_kind,status,flow_version,flow_revision,agent_id,source_agent_id,
       created_by_user_id,agent_workspace,knowledge_access,agent_activity_snapshot,
       launched_at,activity_sort_at,activity_timestamp_provenance)
      VALUES(${parentRunId},${projectId},'agent','Running','agent','manual',${agentId},${agentId},
        ${adminId},'none',${JSON.stringify(access)}::jsonb,${JSON.stringify(snapshot)}::jsonb,
        now(),now(),'launch')`);
    await activateInitialSpecialistAssignmentRunInTransaction(
      tx,
      adminId,
      assignment.id,
      {
        expectedRevision: 1,
        inputRevision: 1,
        runId: parentRunId,
        role: "specialist",
      },
    );
    const input = await getSpecialistAssignmentInputInTransaction(
      tx,
      adminId,
      assignment.id,
      1,
    );
    const definition = assignmentWorkDefinitionSchema.parse({
      schemaVersion: 1,
      objectiveInput: input.snapshot.objectiveInput,
      target: {
        kind: "project_agent",
        projectId,
        attachmentId,
        configurationSha256: contentDigest(null),
        role: { agentId, packageInstallId, packageRevision, definitionSha256 },
      },
      context: {
        revision: 0,
        inputRevision: 1,
        inputSha256: input.digest,
        contentSha256: null,
      },
      parent: {
        runId: parentRunId,
        nodeAttemptId: null,
        rootRunId: parentRunId,
      },
    });
    const actor = {
      kind: "agent",
      id: agentId,
      runId: parentRunId,
      attemptId: null,
    };
    const authority = {
      schemaVersion: 1,
      actor,
      capturedAt: new Date().toISOString(),
      executionPolicy: prepared.executionPolicy,
      witnesses: [],
    };
    const digest = contentDigest(definition);

    await tx.execute(sql`INSERT INTO specialist_work
      (work_revision,assignment_id,input_revision,input_sha256,logical_work_id,parent_run_id,
       definition,definition_sha256,actor,authority_snapshot,bounds,source_restrictions,
       request_sha256,source_key,reserved_run_id,created_at)
      SELECT 1,${assignment.id},1,${input.digest},'paged-work-'||lpad(n::text,2,'0'),${parentRunId},
        ${JSON.stringify(definition)}::jsonb,${digest},${JSON.stringify(actor)}::jsonb,
        ${JSON.stringify(authority)}::jsonb,${JSON.stringify(bounds)}::jsonb,'[]'::jsonb,
        ${digest},encode(sha256(convert_to(${assignment.id}::text||':'||n::text,'UTF8')),'hex'),
        gen_random_uuid()::text,now()-(51-n)*interval '1 second'
      FROM generate_series(1,51) n`);
    await tx.execute(sql`INSERT INTO specialist_intake_receipts
      (source_kind,source_key,request_digest,assignment_id,input_revision,actor,
       disposition,work_id,work_revision)
      SELECT 'delegation',source_key,request_sha256,assignment_id,input_revision,actor,
        'delegated',id,work_revision
      FROM specialist_work WHERE assignment_id=${assignment.id}`);
  });

  return assignment.id;
}

async function main(): Promise<void> {
  const [adminEmail, marker, objective, otherObjective, managerId, projectId] =
    process.argv.slice(2);
  const pool = createE2EDbPool(resolvePostgresDbUrl());

  try {
    const db = drizzle(pool) as unknown as Db;
    const adminId = (
      await pool.query<{ id: string }>("SELECT id FROM users WHERE email=$1", [
        adminEmail,
      ])
    ).rows[0]!.id;
    const outsiderId = randomUUID();

    await pool.query(
      "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
      [outsiderId, `${outsiderId}@example.test`],
    );
    const prepared = await prepareCompanySpecialistAssignment(db, {
      administratorId: adminId,
      requesterId: adminId,
      version: `rah/e2e-${marker}`,
    });
    const assignment = await createSpecialistAssignment(db, adminId, {
      ...prepared,
      objectiveInput: { ...prepared.objectiveInput, objective },
    });
    const other = await createSpecialistAssignment(db, adminId, {
      ...prepared,
      objectiveInput: { ...prepared.objectiveInput, objective: otherObjective },
      origin: { kind: "manual", interactionId: randomUUID() },
    });

    const projectAssignmentId = await seedPagedProjectWork(
      db,
      adminId,
      projectId,
      marker,
      prepared,
    );
    const token = await issueUserAccessToken(
      {
        ownerUserId: outsiderId,
        name: `e2e-outsider-${marker}`,
        scopes: ["assignments:read", "assignments:cancel"],
      },
      db,
    );
    const installationBindingId = await seedInstallationBinding(
      db,
      adminId,
      marker,
    );

    await createCompanyGrants(db, adminId, {
      principalKind: "user",
      principalId: managerId,
      actions: ["specialists:read", "specialists:manage"],
      idempotencyKey: randomUUID(),
    });
    await pool.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
    );

    // An empty continuation simulates a bookmarked boundary whose Work is no longer visible.
    process.env.AUTH_SECRET ??= "e2e-insecure-test-secret-change-me";
    const at = new Date().toISOString().replace(/Z$/u, "000Z");
    const emptyWorkCursor = encodeKeysetCursor("maister.specialist-work.v1", {
      version: 1,
      scope: contentDigest({
        userId: adminId,
        assignmentId: assignment.id,
        limit: 50,
      }),
      upper: at,
      at,
      id: "retained-boundary#1",
    });

    console.log(
      JSON.stringify({
        assignmentId: assignment.id,
        projectAssignmentId,
        otherAssignmentId: other.id,
        outsiderSecret: token.secret,
        installationBindingId,
        emptyWorkCursor,
      }),
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("seed-specialist-assignments failed:", error);
  process.exitCode = 1;
});
