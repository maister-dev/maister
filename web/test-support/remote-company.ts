import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { onTestFinished } from "vitest";

import { mkdtempReal } from "./worktree-test-root";

import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { reserveCompanyAgentRunInTransaction } from "@/lib/agents/company-agent-launch";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { createCompanyFlowBinding } from "@/lib/agents/company-flow-bindings";
import { reserveCompanyFlowRunInTransaction } from "@/lib/agents/company-flow-launch";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import type { CompanyAction } from "@/lib/company/types";
import {
  companies,
  companyGrants,
  executionCommands,
  executionHostCompanyReadiness,
  executionHosts,
  flowRevisions,
  platformAcpRunners,
  platformRuntimeSettings,
  runs,
  workspaces,
  type ExecutionHost,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host";
import {
  syncCompanyHostBinding,
} from "@/lib/execution-host/company-bindings";
import { upsertCompanyHostGrant } from "@/lib/execution-host/company-grants";
import { updateCompanyHostPreferences } from "@/lib/execution-host/company-preference";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { recoverWorkspaceInputCaptures } from "@/lib/execution-host/workspace-input-recovery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import type { RemoteOperationalHostPair } from "@/test-support/remote-operational";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { resolveFlowExportContract } from "@/lib/run-results/flow-export";
import { createSpecialistAssignment } from "@/lib/specialist-assignments/store";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "MAIster Test",
      GIT_AUTHOR_EMAIL: "test@maister.local",
      GIT_COMMITTER_NAME: "MAIster Test",
      GIT_COMMITTER_EMAIL: "test@maister.local",
    },
  });
}

export async function seedCompanySpecialistPackage(args: {
  db: Db;
  companyId: string;
  actorId: string;
  runnerId?: string;
  includeFlow?: boolean;
  pkgName?: string;
  agentSlug?: string;
  flowSlug?: string;
  grantActions?: readonly CompanyAction[];
}): Promise<{
  tmpDir: string;
  packageInstallId: string;
  agentId: string;
  bindingId: string;
  runnerId: string;
  flowAgentId?: string;
  flowBindingId?: string;
  flowSpecialistBindingId?: string;
  createAssignment: (opts?: { targetIds?: string[] }) => Promise<{
    assignmentId: string;
    reserveOnHost: (host: ExecutionHost) => Promise<{
      runId: string;
      assignmentId: string;
      placementId: string;
    }>;
  }>;
  createFlowAssignment?: (opts?: { targetIds?: string[] }) => Promise<{
    assignmentId: string;
    reserveOnHost: (host: ExecutionHost) => Promise<{
      runId: string;
      assignmentId: string;
      placementId: string;
    }>;
  }>;
}> {
  const tmpDir = await mkdtempReal("maister-co-pkg-");

  onTestFinished(() => rm(tmpDir, { recursive: true, force: true }));
  const pkgName = args.pkgName ?? `co-pkg-${randomUUID().slice(0, 6)}`;
  const agentSlug = args.agentSlug ?? "diagnostic";
  const flowSlug = args.flowSlug ?? `stand-maint-${pkgName.slice(-6)}`;
  const flowAgentSlug = `${flowSlug}-coord`;

  // Ensure actor has company grants needed for specialist bindings & assignments
  const neededActions = [
    "specialists:read",
    "specialists:manage",
    "assignments:read",
    "assignments:submit",
    "assignments:update",
    "assignments:accept",
    "assignments:cancel",
    "assignments:answer",
    "assignments:recover",
    "assignments:delegate",
    "knowledge:read",
    "knowledge:propose",
    "hosts:manage",
  ] as const;
  for (const action of neededActions) {
    const existing = await args.db
      .select({ id: companyGrants.id })
      .from(companyGrants)
      .where(
        and(
          eq(companyGrants.companyId, args.companyId),
          eq(companyGrants.principalType, "user"),
          eq(companyGrants.principalId, args.actorId),
          eq(companyGrants.action, action),
        ),
      )
      .limit(1);
    if (existing.length === 0) {
      await args.db.insert(companyGrants).values({
        id: randomUUID(),
        companyId: args.companyId,
        principalType: "user",
        principalId: args.actorId,
        action,
        createdBy: args.actorId,
      });
    }
  }

  let runnerId = args.runnerId;
  if (!runnerId) {
    runnerId = randomUUID();
    await args.db.insert(platformAcpRunners).values({
      id: runnerId,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-5",
      provider: { kind: "anthropic" },
      readinessStatus: "Ready",
    });
    await args.db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });
  }

  await mkdir(path.join(tmpDir, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(tmpDir, "maister-agents", `${agentSlug}.md`),
    `---
name: ${agentSlug}
description: Company diagnostic operational specialist
kind: operational
mode: session
risk_tier: read_only
workspace: none
platform_mcp: true
specialist:
  responsibilities:
    - Inspect authorized company stand state
  targetClasses:
    - stand
completion:
  contract: operational_v1
triggers:
  - manual
---
Inspect the assigned company operational request and emit operational_v1.
`,
  );

  const flowsList: Array<{ id: string; path: string }> = [];
  if (args.includeFlow) {
    await mkdir(path.join(tmpDir, "schemas"), { recursive: true });
    await mkdir(path.join(tmpDir, "flows", flowSlug), {
      recursive: true,
    });
    await writeFile(
      path.join(tmpDir, "schemas", "evidence-findings.v1.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          fields: [
            { name: "schemaVersion", type: "number", required: true },
            {
              name: "findings",
              type: "array",
              items: { type: "json" },
              required: true,
            },
            {
              name: "knowledgeProposals",
              type: "array",
              items: { type: "json" },
              required: true,
            },
            {
              name: "selection",
              type: "array",
              items: { type: "json" },
              required: true,
            },
          ],
        },
        null,
        2,
      ),
    );
    await writeFile(
      path.join(tmpDir, "flows", flowSlug, "flow.yaml"),
      `schemaVersion: 1
name: ${flowSlug}
description: Company coordinator flow fixture
compat:
  engine_min: "3.12.0"
execution:
  workspace: none
  completion: result
result:
  export:
    required: true
    schema: ./schemas/evidence-findings.v1.json
    native_contract: evidence_findings_v1
    from:
      - coordinate
nodes:
  - id: coordinate
    type: ai_coding
    action:
      prompt: "Coordinate company request: {{ assignment.input }}"
    output:
      result:
        schema: ./schemas/evidence-findings.v1.json
        required: true
    transitions:
      success: done
`,
    );
    await writeFile(
      path.join(tmpDir, "maister-agents", `${flowAgentSlug}.md`),
      `---
name: ${flowAgentSlug}
description: Company coordinator specialist
flow: ${flowSlug}
mode: session
risk_tier: read_only
workspace: none
platform_mcp: true
specialist:
  responsibilities:
    - Coordinate company stand maintenance
  targetClasses:
    - stand
triggers:
  - manual
---
Coordinate company maintenance workflow.
`,
    );
    flowsList.push({ id: flowSlug, path: `flows/${flowSlug}` });
  }

  await writeFile(
    path.join(tmpDir, "maister-package.yaml"),
    `schemaVersion: 1
name: ${pkgName}
compat:
  engine_min: "3.12.0"
flows:
${flowsList.length === 0 ? "  []" : flowsList.map((f) => `  - id: ${f.id}\n    path: ${f.path}`).join("\n")}
capabilities: []
mcps: []
`,
  );

  await git(tmpDir, "init", "-b", "main");
  await git(tmpDir, "add", ".");
  await git(tmpDir, "commit", "-m", "init company specialist fixture");
  const versionTag = `${pkgName}/v0.1.0`;
  await git(tmpDir, "tag", "-a", versionTag, "-m", "fixture");

  const installed = await installPackageRevision({
    db: args.db as never,
    source: tmpDir,
    version: versionTag,
  });
  await trustPackageRevision({
    db: args.db as never,
    packageInstallId: installed.id,
  });

  const agentId = `${pkgName}:${agentSlug}`;
  const definition = await resolveInstalledAgentDefinition(args.db as never, {
    agentId,
    packageInstallId: installed.id,
  });
  const bindingGrantActions: readonly CompanyAction[] = args.grantActions ?? [
    "knowledge:read",
    "knowledge:propose",
    "assignments:read",
    "assignments:update",
  ];
  for (const action of bindingGrantActions) {
    await args.db
      .insert(companyGrants)
      .values({
        id: randomUUID(),
        companyId: args.companyId,
        principalType: "agent",
        principalId: agentId,
        action,
        createdBy: args.actorId,
      })
      .onConflictDoNothing();
  }
  const binding = await createCompanySpecialistBinding(
    args.db as never,
    args.actorId,
    agentId,
    {
      owner: { kind: "company", companyId: args.companyId },
      packageInstallId: installed.id,
      packageRevision: definition.resolvedRevision!,
      definitionSha256: agentDefinitionSha256(definition.parsed),
      enabled: true,
      configuration: {},
      runnerId: args.runnerId ?? null,
      grantActions: [...bindingGrantActions],
      idempotencyKey: randomUUID(),
    },
  );
  const resultContract = buildOperationalContract(definition);

  const baseHosts = createExecutionHosts({ db: args.db });
  const readyTransport: ExecutionHostTransport = {
    ...baseHosts.transport,
    diagnostics: async () => ({
      kind: "ready",
      diagnostics: {
        ok: true,
        hostKey: "fixture-host",
        adapters: {
          claude: { available: true, version: "1.0.0" },
          codex: { available: true, version: "1.0.0" },
        },
        readOnlyProcess: { available: true, mechanism: "sandbox-exec" },
      } as never,
    }),
  };
  const readyHosts = createExecutionHosts({
    db: args.db,
    transport: readyTransport,
  });

  const createAssignment = async (opts?: { targetIds?: string[] }) => {
    const assignment = await createSpecialistAssignment(
      args.db as never,
      args.actorId,
      {
        owner: binding.specialist.owner,
        specialistBindingId: binding.specialist.bindingId,
        responsibleAgentId: agentId,
        standingDefinition: {
          schemaVersion: 1,
          agentId,
          packageInstallId: installed.id,
          packageName: definition.packageName,
          packageRevision: definition.resolvedRevision!,
          definitionSha256: agentDefinitionSha256(definition.parsed),
          definition: definition.parsed,
          configuration: {},
        },
        objectiveInput: {
          objective: "Diagnose company operational request",
          expectedOutcome: "Valid operational_v1 result",
          input: "Inspect assigned company operational state",
          targetIds: opts?.targetIds ?? [],
          inputRefs: [],
          constraints: ["Read only"],
          expectedResult: {
            schemaRef: resultContract.schemaRef,
            schemaVersion: resultContract.schemaVersion,
            sha256: resultContract.sha256,
            required: true,
          },
          verification: [],
        },
        scheduledRequest: null,
        sourceRestrictions: [],
        executionPolicy: { preset: "supervised" },
        origin: { kind: "manual", interactionId: randomUUID() },
        destination: { kind: "inbox", userId: args.actorId },
      },
    );

    return {
      assignmentId: assignment.id,
      reserveOnHost: async (host: ExecutionHost) => {
        const receipt = await args.db.transaction((tx) =>
          reserveCompanyAgentRunInTransaction(
            tx,
            args.actorId,
            {
              companyId: args.companyId,
              assignmentId: assignment.id,
              assignmentRevision: 1,
              inputRevision: 1,
              bindingId: binding.specialist.bindingId,
              bindingRevision: 1,
              triggerSource: "manual",
            },
            readyHosts,
            host,
          ),
        );
        const [runRow] = await args.db
          .select({ executionAssignmentId: runs.executionAssignmentId })
          .from(runs)
          .where(eq(runs.id, receipt.runId));
        return {
          runId: receipt.runId,
          assignmentId: receipt.assignmentId,
          placementId: runRow!.executionAssignmentId!,
        };
      },
    };
  };

  let flowAgentId: string | undefined;
  let flowBindingId: string | undefined;
  let flowSpecialistBindingId: string | undefined;
  let createFlowAssignment:
    | ((opts?: { targetIds?: string[] }) => Promise<{
        assignmentId: string;
        reserveOnHost: (host: ExecutionHost) => Promise<{
          runId: string;
          assignmentId: string;
          placementId: string;
        }>;
      }>)
    | undefined;

  if (args.includeFlow) {
    flowAgentId = `${pkgName}:${flowAgentSlug}`;
    const flowDef = await resolveInstalledAgentDefinition(args.db as never, {
      agentId: flowAgentId,
      packageInstallId: installed.id,
    });
    const [flowRevRow] = await args.db
      .select({
        id: flowRevisions.id,
        manifestDigest: flowRevisions.manifestDigest,
        manifest: flowRevisions.manifest,
        installedPath: flowRevisions.installedPath,
        resolvedRevision: flowRevisions.resolvedRevision,
      })
      .from(flowRevisions)
      .where(
        and(
          eq(flowRevisions.resolvedRevision, installed.resolvedRevision),
          eq(flowRevisions.flowRefId, flowSlug),
        ),
      )
      .limit(1);
    if (!flowRevRow) {
      throw new Error(`Expected installed flow revision for ${flowSlug}`);
    }
    const flowSpecBinding = await createCompanySpecialistBinding(
      args.db as never,
      args.actorId,
      flowAgentId,
      {
        owner: { kind: "company", companyId: args.companyId },
        packageInstallId: installed.id,
        packageRevision: flowDef.resolvedRevision!,
        definitionSha256: agentDefinitionSha256(flowDef.parsed),
        coordinatorFlowRevisionId: flowRevRow.id,
        enabled: true,
        configuration: {},
        grantActions: [
          "knowledge:read",
          "knowledge:propose",
          "assignments:read",
          "assignments:update",
        ],
        idempotencyKey: randomUUID(),
      },
    );
    flowSpecialistBindingId = flowSpecBinding.specialist.bindingId;
    const flowBind = await createCompanyFlowBinding(
      args.db as never,
      args.actorId,
      {
        owner: { kind: "company", companyId: args.companyId },
        specialistBindingId: flowSpecBinding.specialist.bindingId,
        specialistRevision: 1,
        flowRevisionId: flowRevRow.id,
        manifestSha256: flowRevRow.manifestDigest,
        execution: { workspace: "none", completion: "result" },
        enabled: true,
        roleMappings: {},
        idempotencyKey: randomUUID(),
      },
    );
    flowBindingId = flowBind.binding.id;
    const flowContract = await resolveFlowExportContract({
      flowRefId: flowSlug,
      manifest: flowRevRow.manifest as never,
      revision: {
        id: flowRevRow.id,
        installedPath: flowRevRow.installedPath,
        resolvedRevision: flowRevRow.resolvedRevision,
      },
    });
    if (!flowContract) {
      throw new Error(`Expected flow export contract for ${flowSlug}`);
    }
    const flowExpected = {
      schemaRef: flowContract.schemaRef,
      schemaVersion: flowContract.schemaVersion,
      sha256: flowContract.sha256,
      required: true,
    };

    createFlowAssignment = async (opts?: { targetIds?: string[] }) => {
      const assignment = await createSpecialistAssignment(
        args.db as never,
        args.actorId,
        {
          owner: flowSpecBinding.specialist.owner,
          specialistBindingId: flowSpecBinding.specialist.bindingId,
          responsibleAgentId: flowAgentId!,
          standingDefinition: {
            schemaVersion: 1,
            agentId: flowAgentId!,
            packageInstallId: installed.id,
            packageName: flowDef.packageName,
            packageRevision: flowDef.resolvedRevision!,
            definitionSha256: agentDefinitionSha256(flowDef.parsed),
            definition: flowDef.parsed,
            configuration: {},
          },
          objectiveInput: {
            objective: "Run company coordinator flow",
            expectedOutcome: "Valid evidence findings export",
            input: "Coordinate diagnostic pass",
            targetIds: opts?.targetIds ?? [],
            inputRefs: [],
            constraints: ["Read only"],
            expectedResult: { ...flowExpected, required: true as const },
            verification: [],
          },
          scheduledRequest: null,
          sourceRestrictions: [],
          executionPolicy: { preset: "supervised" },
          origin: { kind: "manual", interactionId: randomUUID() },
          destination: { kind: "inbox", userId: args.actorId },
        },
      );

      return {
        assignmentId: assignment.id,
        reserveOnHost: async (host: ExecutionHost) => {
          const receipt = await args.db.transaction((tx) =>
            reserveCompanyFlowRunInTransaction(
              tx,
              args.actorId,
              {
                companyId: args.companyId,
                assignmentId: assignment.id,
                assignmentRevision: 1,
                inputRevision: 1,
                bindingId: flowSpecBinding.specialist.bindingId,
                bindingRevision: 1,
                coordinatorBindingId: flowBind.binding.id,
                coordinatorBindingRevision: 1,
                triggerSource: "manual",
              },
              readyHosts,
              host,
            ),
          );
          const [runRow] = await args.db
            .select({ executionAssignmentId: runs.executionAssignmentId })
            .from(runs)
            .where(eq(runs.id, receipt.runId));
          return {
            runId: receipt.runId,
            assignmentId: receipt.assignmentId,
            placementId: runRow!.executionAssignmentId!,
          };
        },
      };
    };
  }

  return {
    tmpDir,
    packageInstallId: installed.id,
    agentId,
    bindingId: binding.specialist.bindingId,
    runnerId,
    flowAgentId,
    flowBindingId,
    flowSpecialistBindingId,
    createAssignment,
    createFlowAssignment,
  };
}

export async function loadHostRow(
  db: Db,
  hostId: string,
): Promise<ExecutionHost> {
  const [row] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  if (!row) throw new Error(`Execution host ${hostId} not found`);
  return row;
}

export async function grantAndBindCompanyHost(
  db: Db,
  pair: RemoteOperationalHostPair,
  opts: Readonly<{
    companyId: string;
    actorId: string;
    runnerIds: readonly string[];
    setDefault?: boolean;
    expectedPreferenceRevision?: number;
  }>,
): Promise<{ grantRevision: number }> {
  if (pair.mode === "direct") {
    for (const runnerId of opts.runnerIds) {
      await db
        .update(platformAcpRunners)
        .set({ readinessStatus: "Ready" })
        .where(eq(platformAcpRunners.id, runnerId));
    }
    if (opts.setDefault !== false) {
      let expectedRevision = opts.expectedPreferenceRevision;
      if (expectedRevision === undefined) {
        const [coRow] = await db
          .select({ rev: companies.executionHostPreferenceRevision })
          .from(companies)
          .where(eq(companies.id, opts.companyId));
        expectedRevision = coRow?.rev ?? 1;
      }
      await updateCompanyHostPreferences(db, {
        companyId: opts.companyId,
        actorId: opts.actorId,
        defaultExecutionHostId: pair.hostId,
        executionHostAutoPlacement: false,
        expectedRevision,
      });
    }
    return { grantRevision: 0 };
  }

  const grant = await upsertCompanyHostGrant(db, {
    hostId: pair.hostId,
    companyId: opts.companyId,
    actorId: opts.actorId,
    expectedRevision: 0n,
  });

  await syncCompanyHostBinding(db, pair.hostId, opts.companyId, pair.transport);

  for (const runnerId of opts.runnerIds) {
    await db
      .insert(executionHostCompanyReadiness)
      .values({
        hostId: pair.hostId,
        companyId: opts.companyId,
        runnerId,
        grantRevision: BigInt(grant.revision),
        ready: true,
        reason: null,
        observedAt: new Date(),
        runnerSmokeProfileDigest: "a".repeat(64),
        effectiveProfileDigest: "b".repeat(64),
      })
      .onConflictDoUpdate({
        target: [
          executionHostCompanyReadiness.hostId,
          executionHostCompanyReadiness.companyId,
          executionHostCompanyReadiness.grantRevision,
          executionHostCompanyReadiness.runnerId,
        ],
        set: {
          ready: true,
          reason: null,
          observedAt: new Date(),
        },
      });
  }

  if (opts.setDefault !== false) {
    let expectedRevision = opts.expectedPreferenceRevision;
    if (expectedRevision === undefined) {
      const [coRow] = await db
        .select({
          rev: companies.executionHostPreferenceRevision,
        })
        .from(companies)
        .where(eq(companies.id, opts.companyId));
      expectedRevision = coRow?.rev ?? 1;
    }
    await updateCompanyHostPreferences(db, {
      companyId: opts.companyId,
      actorId: opts.actorId,
      defaultExecutionHostId: pair.hostId,
      expectedRevision,
    });
  }

  return { grantRevision: grant.revision };
}

export async function withCompanyEventDrain<T>(
  pair: RemoteOperationalHostPair,
  runId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let stopped = false;
  const pump = (async () => {
    while (!stopped) {
      await pair.drainEvents(runId);
      if (stopped) break;
      await new Promise((r) => setTimeout(r, 40));
    }
  })();
  const [action, events] = await Promise.allSettled([
    Promise.resolve()
      .then(fn)
      .finally(() => {
        stopped = true;
      }),
    pump,
  ]);

  if (action.status === "rejected" && events.status === "rejected")
    throw new AggregateError(
      [action.reason, events.reason],
      "Company action and event drain failed",
    );
  if (action.status === "rejected") throw action.reason;
  if (events.status === "rejected") throw events.reason;

  return action.value;
}

export async function driveCompanyWorkspaceToReady(
  db: Db,
  pair: RemoteOperationalHostPair,
  runId: string,
): Promise<{
  workspaceId: string;
  workspaceHandle: string;
  baselineGeneration: number;
}> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const [runCheck] = await db
      .select({
        status: runs.status,
        ready: sql<boolean>`${workspacePreparationReadySql(sql`"runs"."id"`)}`,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    if (!runCheck) {
      throw new Error(`Company run ${runId} disappeared during preparation`);
    }
    if (runCheck.status !== "Pending") {
      throw new Error(
        `Company run ${runId} left Pending during preparation (${runCheck.status})`,
      );
    }
    if (runCheck.ready) {
      break;
    }

    const openCmds = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          sql`${executionCommands.kind} IN ('workspace.prepare', 'workspace.materialize', 'workspace.integrity.capture', 'workspace.integrity.advance')`,
          sql`${executionCommands.state} IN ('queued', 'delivering', 'accepted')`,
        ),
      )
      .orderBy(asc(executionCommands.createdAt));

    for (const cmd of openCmds) {
      await recoverWorkspacePreparation(db, cmd, pair.transport, new Date());
    }

    await recoverWorkspaceInputCaptures(
      db,
      pair.transport,
      (_id, error) => {
        throw error;
      },
      runId,
    );

    await pair.drainEvents(runId);
    await new Promise((r) => setTimeout(r, 40));
  }

  const [ws] = await db
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, runId),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
      ),
    )
    .limit(1);
  const [runRow] = await db
    .select({ baseline: runs.operationalIntegrityBaseline })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!ws?.executionWorkspaceId) {
    throw new Error(`Expected bound company workspace handle for run ${runId}`);
  }
  const gen =
    runRow?.baseline &&
    typeof runRow.baseline === "object" &&
    "generation" in runRow.baseline &&
    typeof runRow.baseline.generation === "number"
      ? runRow.baseline.generation
      : -1;
  return {
    workspaceId: ws.id,
    workspaceHandle: ws.executionWorkspaceId,
    baselineGeneration: gen,
  };
}
