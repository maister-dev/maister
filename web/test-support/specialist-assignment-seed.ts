import type { Db } from "@/lib/execution-host/db";
import type { PreparedSpecialistAssignment } from "@/lib/specialist-assignments/types";

import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { and, eq } from "drizzle-orm";

import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { flowRevisions } from "@/lib/db/schema";
import { createCompanyGrants } from "@/lib/company/grants";
import { readFormSchemaDocWithBytes } from "@/lib/config";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { buildFlowExportContract } from "@/lib/run-results/contract";

const agentId = "rah:evidence-researcher";
const controlFlowRef = "rah-f-rah-control";

/**
 * Installs the native RAH fixture package, grants `requesterId` the
 * assignment actions, and returns a submittable company assignment request.
 * Callers that must not write under the real home directory point `HOME` at
 * a disposable directory first; the package cache resolves through it.
 */
export async function prepareCompanySpecialistAssignment(
  db: Db,
  {
    administratorId,
    requesterId,
    version,
  }: Readonly<{
    administratorId: string;
    requesterId: string;
    version: string;
  }>,
): Promise<PreparedSpecialistAssignment> {
  const grants = await createCompanyGrants(db, administratorId, {
    principalKind: "user",
    principalId: requesterId,
    actions: [
      "assignments:read",
      "assignments:submit",
      "assignments:update",
      "assignments:cancel",
      "assignments:recover",
    ],
    idempotencyKey: randomUUID(),
  });
  const installed = await installPackageRevision({
    source: resolve("test-fixtures/rah-native"),
    version,
    db,
  });

  await trustPackageRevision({ packageInstallId: installed.id, db });
  const effective = await resolveInstalledAgentDefinition(db, {
    agentId,
    packageInstallId: installed.id,
  });

  if (effective.resolvedRevision !== installed.resolvedRevision) {
    throw new Error(
      `Unexpected RAH agent revision for installation ${installed.id}`,
    );
  }
  const definition = effective.parsed;
  const [flow] = await db
    .select({
      id: flowRevisions.id,
      installedPath: flowRevisions.installedPath,
    })
    .from(flowRevisions)
    .where(
      and(
        eq(flowRevisions.resolvedRevision, installed.resolvedRevision),
        eq(flowRevisions.flowRefId, controlFlowRef),
      ),
    );

  if (!flow)
    throw new Error(
      `Missing ${controlFlowRef} for revision ${installed.resolvedRevision}`,
    );
  const { schema, bytes } = await readFormSchemaDocWithBytes(
    flow.installedPath,
    "./schemas/evidence-findings.v1.json",
  );
  const contract = buildFlowExportContract({
    flowRefId: controlFlowRef,
    resolvedRevision: installed.resolvedRevision,
    flowRevisionId: flow.id,
    schemaPath: "./schemas/evidence-findings.v1.json",
    schema,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    required: true,
    producerNodeIds: ["research"],
    nativeContract: "evidence_findings_v1",
  });

  return {
    owner: { kind: "company", companyId: grants.page.companyId },
    specialistBindingId: randomUUID(),
    responsibleAgentId: agentId,
    objectiveInput: {
      objective: "Inspect the configured stand runbook",
      expectedOutcome: "Evidence-linked findings with explicit limitations",
      input: "No maintenance action is authorized.",
      targetIds: [],
      inputRefs: [],
      constraints: ["Research only."],
      expectedResult: {
        schemaRef: contract.schemaRef,
        schemaVersion: contract.schemaVersion,
        sha256: contract.sha256,
        required: true,
      },
      verification: [],
    },
    standingDefinition: {
      schemaVersion: 1,
      agentId,
      packageInstallId: installed.id,
      packageName: installed.name,
      packageRevision: installed.resolvedRevision,
      definitionSha256: agentDefinitionSha256(definition),
      definition,
      configuration: null,
    },
    scheduledRequest: null,
    sourceRestrictions: [],
    executionPolicy: { preset: "supervised" },
    origin: { kind: "manual", interactionId: randomUUID() },
    destination: { kind: "inbox", userId: requesterId },
  };
}
