import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { CapabilityCatalogRecord } from "@/lib/capabilities/types";
import type {
  MaterializationPlan,
  NodeAttempt,
  RunnerSnapshot,
} from "@/lib/db/schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";
import type { DeclaredDelegationBounds } from "@/lib/run-results/types";
import type pino from "pino";
import type { ExecutionFlowContext } from "../../types";
import type {
  AgentExecution,
  AgentSessionCapabilities,
} from "../../runner-agent";
import type { CompiledNode } from "../compile";
import type { RestrictionPathSet } from "../mutation-check";
import type { LoadedRun, RunnerExecutor } from "../runner-core";

import { hookEnvDefaults, resolveHooksConfig } from "../../hooks-config";
import {
  markNodeFailed,
  setEnforcementSnapshot,
  setMaterializationPlan,
} from "../ledger";
import { restrictionPathSets } from "../mutation-check";
import {
  asError,
  isAddressedCompanyFlow,
  isCompanyFlowRun,
  requireRepositoryFlowRun,
} from "../runner-core";
import { workspaceEvidenceDigest } from "../../../../../runtime/workspace-prepare";

import {
  graphLog,
  refusalReason,
  type MaterializedNodeCapabilities,
} from "./types";

import { materializeCompanyFlowNodeCapabilities } from "@/lib/agents/company-flow-materialization";
import { witnessCompanyFlowMaterialization } from "@/lib/agents/company-flow-workspace";
import { agentFacadeMcpServerForRun } from "@/lib/agents/facade-mcp";
import { resolveFlowBoundAgent, retainedFlowSessionAuthority } from "@/lib/agents/flow-binding";
import {
  assertCurrentAgentGrants,
  assertRetainedAgentSkillPins,
} from "@/lib/agents/project-instance-profile";
import { resolveAgentSessionGuard } from "@/lib/agents/tool-authority";
import {
  issueCompanyFlowNodeRunToken,
  issueNativeNodeRunToken,
  issueOrchestratorRunToken,
  issueProductPublicationNodeToken,
} from "@/lib/agents/tokens";
import {
  materializeCapabilityProfile,
  prepareAddressedCapabilityProfile,
} from "@/lib/capabilities/materialize";
import {
  resolvePackageSession,
  sessionNameForPackageNode,
} from "@/lib/capabilities/package-delivery";
import { retainedNodeSkillIds } from "@/lib/capabilities/package-skill-tokens";
import {
  materializePackageSessionSkills,
  witnessPackageSkillView,
} from "@/lib/capabilities/package-skills";
import { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import { resolveCurrentPackageSessionCatalog } from "@/lib/capabilities/session-package-catalog";
import { allNodeMcpRefs, normalizeNodeMcps } from "@/lib/config.schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { requireFlowWorktree } from "@/lib/execution-host/legacy-workspace";
import {
  assertNodeLaunchable,
  capabilityBearingSettings,
  evaluateNodeEnforcement,
} from "@/lib/flows/enforcement";
import { assertEnforcementEvidence } from "@/lib/flows/enforcement-evidence";
import {
  admitFacadeServer,
  deriveSessionEnforcementProfile,
  foldEnforcementProfileIntoDigest,
  intersectSessionGuards,
} from "@/lib/flows/enforcement-profile";
import { loadProjectMcpBindings } from "@/lib/mcp/binding-service";
import {
  assertRequiredMcpServers,
  gateAndOverlayMcpServers,
} from "@/lib/mcp/materialization-gate";
import {
  currentInstanceCeilings,
  writeDelegationBoundsIfChanged,
} from "@/lib/orchestrator/bounds-store";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { presetFromSnapshot } from "@/lib/runs/execution-policy";
import {
  readDataPlaneMediaCapability,
  readMediaQuestionVersion,
} from "@/lib/services/structured-ask-media";

export { writeDelegationBoundsIfChanged };

export function productArtifactsEnabled(
  node: CompiledNode,
  loaded: LoadedRun,
): boolean {
  const definition = node.source.node;

  return (
    !isCompanyFlowRun(loaded) &&
    loaded.run.taskId != null &&
    definition.type === "ai_coding" &&
    definition.settings?.productArtifacts === true
  );
}

/**
 * ADR-228: in-memory resolution of restriction path sets for `must_not_touch`
 * gates on `human_rework` gates-only completions — avoids worktree file writes
 * (`.claude/settings.local.json`) and host diagnostics probes when no agent
 * session will be spawned, while honoring package-scoped capability catalogs.
 */
export async function resolveNodeRestrictionPaths(
  node: CompiledNode,
  loaded: LoadedRun,
  agent: LoadedRun["executor"]["agent"],
  catalog: CapabilityCatalogRecord[],
  db: Db,
): Promise<RestrictionPathSet[]> {
  const projectId = loaded.run.projectId ?? null;
  const settings = capabilityBearingSettings(node.nodeType, node.settings);

  if (!settings?.restrictions?.length || !projectId) return [];

  let effectiveCatalog = catalog;
  const delivery = loaded.run.resolvedCapabilitySet?.delivery;

  if (delivery && loaded.run.resolvedCapabilitySet) {
    const scoped = resolvePackageSession(
      delivery,
      node.id,
      settings.mcps === undefined ? undefined : allNodeMcpRefs(settings.mcps),
    );

    if (scoped) {
      const mcpBindings = await loadProjectMcpBindings(projectId, db);
      const current = await resolveCurrentPackageSessionCatalog(db, {
        projectId,
        delivery,
        snapshot: loaded.run.resolvedCapabilitySet,
        skills: scoped.skills,
        selected: scoped.mcps,
        required: normalizeNodeMcps(settings.mcps).required,
        bindings: mcpBindings,
      });

      effectiveCatalog = current.catalog;
    }
  }

  const profile = resolveCapabilityProfile({
    projectId,
    executorAgent: agent,
    selectedMcpIds: [],
    selectedSkillIds: [],
    selectedRuleIds: [],
    selectedAgentDefinitionIds: [],
    selectedRestrictionIds: settings.restrictions,
    planMode: "off",
    catalog: effectiveCatalog,
  });

  return restrictionPathSets([...profile.enforced, ...profile.instructed]);
}

export async function materializeNodeCapabilities(
  node: CompiledNode,
  loaded: LoadedRun,
  // M42 (ADR-114): the node's session runner (judge/named-session nodes pin
  // their OWN model + agent here, not the run-level executor).
  executor: LoadedRun["executor"],
  worktreePath: string | undefined,
  nodeAttemptId: string,
  catalog: CapabilityCatalogRecord[],
  db: Db,
  logger: pino.Logger,
  checkDiagnostics: () => Promise<SupervisorDiagnosticsStatus>,
  session: {
    runner: RunnerSnapshot;
    isResume: boolean;
    ensureExecution: () => Promise<AgentExecution>;
  },
): Promise<MaterializedNodeCapabilities | undefined> {
  if (isCompanyFlowRun(loaded)) {
    const addressedCompany = isAddressedCompanyFlow(loaded);
    const companyWorktree = addressedCompany
      ? undefined
      : requireFlowWorktree(worktreePath);
    const definition = node.source.node;

    if (definition.type !== "ai_coding" && definition.type !== "orchestrator")
      throw new MaisterError(
        "CONFIG",
        "Company capability materialization requires an agent node",
      );
    const settings = definition.settings;
    const agentId = settings?.agent ?? loaded.run.sourceAgentId;

    if (!agentId)
      throw new MaisterError(
        "CONFIG",
        "A company node requires its reviewed responsible professional",
      );
    await resolveFlowBoundAgent({
      agentId,
      runId: loaded.run.id,
      nodeAttemptId,
      executorAgent: executor.agent,
      worktreePath: companyWorktree,
      db,
      requireFlowTrigger: settings?.agent !== undefined,
    });
    const native = await materializeCompanyFlowNodeCapabilities({
      db,
      runId: loaded.run.id,
      nodeAttemptId,
      sessionName: node.session ?? "default",
      worktreePath: companyWorktree ?? null,
      addressed: addressedCompany,
      checkDiagnostics,
    });

    return { ...native, restrictionPaths: [] };
  }
  const agent = executor.agent;
  const settings = capabilityBearingSettings(node.nodeType, node.settings);
  const declares =
    !!settings &&
    !!(
      allNodeMcpRefs(settings.mcps).length ||
      settings.skills?.length ||
      settings.restrictions?.length ||
      settings.tools?.[agent]?.length ||
      ("agent" in settings &&
        settings.agent &&
        (node.nodeType === "ai_coding" ||
          usesStructuredKnowledgeContext(loaded.run))) ||
      settings.permissionMode
    );

  // claude pins its run model through settings.local.json, and this materialize
  // path is its ONLY writer — a capability-less claude node would otherwise
  // launch on the adapter-default model while the runner snapshot says otherwise
  // (ADR-076). So claude with a configured model still materializes a model-only
  // profile. codex pins supervisor-side via setSessionModel, so a settings-less
  // codex node needs no materialization.
  const pinModelOnly = !declares && agent === "claude" && !!executor.model;

  const delivery = loaded.run.resolvedCapabilitySet?.delivery;
  const scoped = delivery
    ? resolvePackageSession(
        delivery,
        node.id,
        settings?.mcps === undefined
          ? undefined
          : allNodeMcpRefs(settings.mcps),
      )
    : undefined;

  if (
    !scoped &&
    !declares &&
    !pinModelOnly &&
    !productArtifactsEnabled(node, loaded) &&
    !usesStructuredKnowledgeContext(loaded.run)
  )
    return undefined;

  const selectedMcpIds =
    scoped?.mcps ??
    (declares && settings
      ? settings.mcps === undefined
        ? undefined
        : allNodeMcpRefs(settings.mcps)
      : []);
  // Only retained revisions can supply an explicit node skill selection.
  const selectedSkillIds =
    scoped && delivery && settings?.skills
      ? retainedNodeSkillIds(
          settings.skills,
          scoped.skills,
          delivery.flowPackageName,
        )
      : (settings?.skills ?? []);
  const selectedRuleIds: string[] = [];
  const selectedAgentDefinitionIds: string[] = [];

  // ADR-130 (W-B): bindings redirect the winning MCP record per ref so the
  // materialized server matches the launch snapshot's bound target. Thread the
  // caller's `db` (a transaction or the injected test connection) — never fall
  // back to getDb(), which would query a different connection.
  const mcpBindings = await loadProjectMcpBindings(loaded.run.projectId, db);

  const bound = delivery?.bindings[node.id];
  const authority = bound ? await retainedFlowSessionAuthority(db, bound) : undefined;
  const required = [...new Set([
    ...normalizeNodeMcps(settings?.mcps).required,
    ...(authority?.packageMcpRefs ?? []),
  ])];
  const current =
    scoped && delivery && loaded.run.resolvedCapabilitySet
      ? await resolveCurrentPackageSessionCatalog(db, {
          projectId: loaded.run.projectId,
          delivery,
          snapshot: loaded.run.resolvedCapabilitySet,
          skills: scoped.skills,
          selected: scoped.mcps,
          required,
          bindings: mcpBindings,
        })
      : undefined;

  if (current?.withheld.length)
    logger.warn(
      { nodeId: node.id, refs: current.withheld },
      "Optional MCP targets are unavailable under their captured identity",
    );
  if (bound && authority && current && scoped) {
    const retained = {
      ...authority,
      agentId: bound.agentId,
      packageInstallId: bound.installId,
      projectId: loaded.run.projectId,
      effectiveExternalMcps: session.isResume ? scoped.mcps : current.mcps,
    };
    await assertCurrentAgentGrants(db, retained);
    await assertRetainedAgentSkillPins(db, retained);
  }
  const profile = resolveCapabilityProfile({
    projectId: loaded.run.projectId,
    executorAgent: agent,
    mcpBindings,
    // declares: undefined mcps → resolver default set; explicit list → that set
    // (required ∪ additional, T-C6). model-only pin → explicit [] so NO default
    // MCPs are pulled in (idsForKind treats undefined as "the default set").
    selectedMcpIds: current?.mcps ?? selectedMcpIds,
    selectedSkillIds,
    selectedRuleIds,
    selectedAgentDefinitionIds,
    selectedRestrictionIds: declares && settings ? settings.restrictions : [],
    planMode: "off",
    catalog: current?.catalog ?? catalog,
  });

  const capabilityArgs = {
    scopedSession: scoped ? (true as const) : undefined,
    runId: loaded.run.id,
    profile,
    nodeAttemptId,
    tools: declares && settings ? settings.tools?.[agent] : undefined,
    permissionMode: declares && settings ? settings.permissionMode : undefined,
    // ADR-108 (M40) P4: re-resolve the node's guardrail config (pure, mirrors the
    // executeNodeAction resolution) so the native materializer can fold a claude
    // PreToolUse path-guard hook into this single settings.local.json write when
    // the node armed hooks.pathGuard.
    hooksConfig: resolveHooksConfig({
      hooks: settings?.hooks,
      preset: presetFromSnapshot(loaded.run.executionPolicy ?? null),
      defaults: hookEnvDefaults(),
    }),
    executor: {
      executorRefId: executor.executorRefId,
      agent,
      model: executor.model,
    },
  };
  const addressed = loaded.workspace.ownershipKind === "host_owned";
  const m = addressed
    ? prepareAddressedCapabilityProfile(capabilityArgs)
    : await materializeCapabilityProfile({
        ...capabilityArgs,
        worktreePath: requireFlowWorktree(worktreePath),
      });

  // ADR-130 (W-C/W-E): one shared gate+overlay pass (spec §13) — platform-trust
  // + exec-trust withhold (visible-but-not-executable, persisted to the run-level
  // sink), then per-binding NAME-only overlays on the executable set (wire shape
  // unchanged; the supervisor still resolves values from process.env). The
  // per-node matplan below adds per-node withheld granularity. This supersedes the
  // old gateStdioMcpsByExecTrust (it already applies exec-trust withholding).
  const {
    mcpServers,
    withheld: withheldMcps,
    overlaidRefs,
  } = await gateAndOverlayMcpServers({
    db,
    projectId: loaded.run.projectId,
    runId: loaded.run.id,
    supported: profile.supported,
    mcpServers: m.mcpServers,
    execTrust: loaded.execTrust,
    // ADR-179: the transport gate's adapter. A REQUIRED ref the adapter cannot
    // use already refused this launch at the precondition; this pass drops the
    // ADDITIONAL ones.
    adapter: agent,
  });

  if (scoped) assertRequiredMcpServers(required, mcpServers, withheldMcps);
  if (overlaidRefs.length > 0) {
    logger.debug(
      { nodeId: node.id, overlaidRefs },
      "[runner.graph] MCP config overlays applied",
    );
  }

  // ADR-130: derive the capability-enforcement set (allow-list, DES-7) from the
  // node settings filtered to strict + enforceable tools/mcps. The mcps allow-set
  // is the resolved (exec-trust-gated + overlaid) server namespaces. A strict tools
  // class with no declared allow-set throws CONFIG here (never enforce-nothing).
  const mcpServerNames = mcpServers.map((s) => s.name);
  const nodeGuard = deriveSessionEnforcementProfile({
    settings,
    agent,
    mcpServerNames,
  });
  const flowSessionSlotName = sessionNameForPackageNode(
    delivery,
    node.id,
    node.session ?? "default",
  );
  const requiredIsolationSlot =
    loaded.run.isolationCaptureVersion === 1
      ? (loaded.run.isolationDecisions?.slots.find(
          (slot) =>
            slot.required &&
            (slot.slot === flowSessionSlotName ||
              slot.slot === (node.session ?? "default")),
        ) ??
        loaded.run.isolationDecisions?.slots.find((slot) => slot.required))
      : undefined;
  const personaGuard = bound && authority &&
    (authority.toolAuthorityOverride || authority.nativeSubagentPolicy === "forbidden")
    ? await resolveAgentSessionGuard({
        projectId: loaded.run.projectId,
        agentId: bound.agentId,
        hostId: (await session.ensureExecution()).client.host.id,
        runner: session.runner,
        isResume: session.isResume,
        mode: requiredIsolationSlot ? "isolated" : "native",
        isolationPolicyCeiling: requiredIsolationSlot
          ? {
              toolIds: requiredIsolationSlot.policy.toolIds,
              mcpIds: requiredIsolationSlot.policy.mcpIds,
            }
          : null,
        nativeSubagentPolicy: authority.nativeSubagentPolicy,
        toolAuthorityOverride: authority.toolAuthorityOverride,
        effectiveExternalMcps: bound.mcpRefs,
        platformFacadeEnabled: false,
        checkDiagnostics,
      })
    : undefined;
  const enforcementProfile = intersectSessionGuards(nodeGuard, personaGuard, mcpServerNames);

  const nativePolicy =
    addressed && agent === "claude"
      ? {
          permissions:
            "claudePermissions" in m ? (m.claudePermissions ?? null) : null,
          pathGuard: capabilityArgs.hooksConfig?.pathGuard ?? null,
        }
      : undefined;
  const addressedRole =
    addressed &&
    (node.nodeType === "ai_coding" || node.nodeType === "orchestrator")
      ? ((settings && "agent" in settings ? settings.agent : undefined) ??
        loaded.run.agentId)
      : null;

  if (!addressed && scoped && delivery && worktreePath) {
    await materializePackageSessionSkills({
      cwd: worktreePath,
      runId: loaded.run.id,
      nodeAttemptId,
      delivery,
      skills: scoped.skills,
    });
  }
  const plan: MaterializationPlan = {
    ...(scoped ? { packageSkills: scoped.skills } : {}),
    // Fold the enforcement profile into the digest so the long-lived-session
    // consistency guard catches a mid-session enforcement change (D4).
    profileDigest: foldEnforcementProfileIntoDigest(
      nativePolicy?.permissions || nativePolicy?.pathGuard || addressedRole
        ? workspaceEvidenceDigest({
            profileDigest: profile.profileDigest,
            nativePolicy: nativePolicy ?? null,
            addressedRole: addressedRole ?? null,
          })
        : profile.profileDigest,
      enforcementProfile,
    ),
    resolvedRevisions: profile.supported.map((e) => ({
      refId: e.capabilityRefId,
      kind: e.kind,
      sha: e.revision ?? "",
    })),
    materializedFiles: "materializedFiles" in m ? m.materializedFiles : [],
    enforcedClasses: profile.enforced.map((e) => e.capabilityRefId),
    // `profile.instructed` includes downgraded (unsupported, silently-dropped)
    // caps; source from supported-but-not-enforced so the immutable plan never
    // lists a dropped capability as instructed (symmetric with enforcedClasses,
    // consistent with resolvedRevisions which uses profile.supported).
    instructedClasses: profile.supported
      .filter((e) => e.enforceability !== "enforced")
      .map((e) => e.capabilityRefId),
    refusedClasses: profile.refused.map((e) => e.capabilityRefId),
    withheldMcps,
    // ADR-130: durable launch-time AUDIT snapshot of the DERIVED profile (author
    // intent). The orchestrator `maister` facade, when present, is admitted into the
    // DELIVERED copy AFTER this write (see admitFacadeServer below), so the snapshot
    // records the author's allow-lists, not the platform's injected delegation
    // channel. Not read on resume — a fresh attempt re-derives it (deterministic on
    // stable inputs); the graph forces new-session so no cross-attempt consistency
    // guard reads it back.
    enforcementProfile: enforcementProfile ?? null,
    cleanup: { status: addressed ? "done" : "pending" },
  };

  if (withheldMcps.length > 0) {
    logger.warn(
      {
        nodeId: node.id,
        execTrust: loaded.execTrust,
        withheld: withheldMcps.map((w) => `${w.refId}:${w.reason}`),
      },
      "[runner.graph] MCP servers withheld (trust/exec-trust) — persisted",
    );
  }

  logger.info(
    {
      nodeId: node.id,
      profileDigest: profile.profileDigest,
      matPath: "profilePath" in m ? m.profilePath : undefined,
      ownershipKind: loaded.workspace.ownershipKind,
    },
    "[runner.graph] node materialized",
  );

  return {
    selectedPackageSkills:
      delivery?.skillNamespaceVersion === 1 ? scoped?.skills : undefined,
    packageSkillView:
      scoped && worktreePath && "settingsLocalPath" in m
        ? await witnessPackageSkillView(
            worktreePath,
            loaded.run.id,
            nodeAttemptId,
            m.settingsLocalPath,
          )
        : undefined,
    addressedPackageSkills:
      addressed && scoped
        ? scoped.skills.map(({ slug, alias, packageName, digest }) => {
            if (!digest)
              throw new MaisterError(
                "PRECONDITION",
                `Addressed skill ${slug} has no captured tree digest`,
              );

            return {
              slug,
              treeDigest: digest,
              ...(alias && {
                projection: { version: 1 as const, packageName, alias },
              }),
            };
          })
        : undefined,
    ...("capabilityContent" in m
      ? {
          capabilityContent: m.capabilityContent,
          claudePermissions: m.claudePermissions,
          adapterLaunch: {},
        }
      : {
          capabilityProfilePath: m.profilePath,
          capabilityInstructionsPath: m.instructionsPath,
          adapterLaunch: m.adapterLaunch,
        }),
    mcpServers,
    plan,
    // enforced + instructed together cover every selected (non-refused)
    // record, so a downgraded-but-selected restriction still gets sensed.
    restrictionPaths: restrictionPathSets([
      ...profile.enforced,
      ...profile.instructed,
    ]),
    enforcementProfile,
  };
}

export async function prepareSessionCapabilities(args: {
  node: CompiledNode;
  loaded: LoadedRun;
  nodeAttemptId: string;
  nodeRunnerSnapshot: RunnerSnapshot;
  capabilities: MaterializedNodeCapabilities;
  productTaskNode: boolean;
  structuredKnowledge: boolean;
  db: Db;
  ensureExecution: () => Promise<AgentExecution>;
}): Promise<AgentSessionCapabilities> {
  const {
    node,
    loaded,
    nodeAttemptId,
    nodeRunnerSnapshot,
    capabilities,
    productTaskNode,
    structuredKnowledge,
    db,
    ensureExecution,
  } = args;
  const runId = loaded.run.id;
  const company = isCompanyFlowRun(loaded);
  const publicationAssignmentId = productTaskNode
    ? (await ensureExecution()).client.assignment.id
    : undefined;
  const artifactOnly = productTaskNode && !structuredKnowledge;
  const nodeTokenInput = { runId, nodeAttemptId, db };
  const projectTokenInput = company
    ? null
    : {
        ...nodeTokenInput,
        projectId: requireRepositoryFlowRun(loaded).run.projectId,
      };
  const issued = !projectTokenInput
    ? await issueCompanyFlowNodeRunToken(nodeTokenInput)
    : node.nodeType === "orchestrator"
      ? await issueOrchestratorRunToken(projectTokenInput)
      : publicationAssignmentId && !structuredKnowledge
        ? await issueProductPublicationNodeToken({
            ...projectTokenInput,
            publicationAssignmentId,
          })
        : await issueNativeNodeRunToken({
            ...projectTokenInput,
            publicationAssignmentId,
          });
  const descriptor = await agentFacadeMcpServerForRun(
    db,
    runId,
    issued.secret,
    company
      ? "company"
      : artifactOnly
        ? "product-artifact"
        : productTaskNode
          ? "product-flow"
          : "project-run",
  );
  const mediaPublisher = Boolean(
    publicationAssignmentId &&
    (await readDataPlaneMediaCapability(db, publicationAssignmentId)),
  );
  const companySpecialistMedia = Boolean(
    company &&
    process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS === "1" &&
    (await readMediaQuestionVersion(
      db,
      (await ensureExecution()).client.assignment.id,
      nodeRunnerSnapshot,
      { domain: "specialist" },
    )),
  );
  const facadeServer =
    descriptor && (mediaPublisher || companySpecialistMedia)
      ? {
          ...descriptor,
          env: {
            ...descriptor.env,
            ...(mediaPublisher ? { MAISTER_RUN_ATTACHMENT_PUBLISH: "1" } : {}),
            ...(companySpecialistMedia
              ? { MAISTER_NATIVE_MEDIA_ASK_OWNER: "specialist" }
              : {}),
          },
        }
      : descriptor;

  if (!facadeServer && productTaskNode)
    throw new MaisterError(
      "PRECONDITION",
      "Product artifact publication requires the built MAIster MCP facade before dispatch",
      { details: { reason: "product_artifact_facade_unavailable" } },
    );
  if (!facadeServer && structuredKnowledge)
    throw new MaisterError(
      "PRECONDITION",
      "Native Flow execution requires the built MAIster MCP facade before dispatch",
      {
        details: { reason: "native_knowledge_facade_unavailable" },
      },
    );

  return {
    mcpServers: [
      ...capabilities.mcpServers,
      ...(facadeServer ? [facadeServer] : []),
    ],
    // The system-injected facade remains subject to the same
    // capability enforcement contract as its canonical descriptor.
    enforcementProfile:
      capabilities.enforcementProfile && facadeServer
        ? admitFacadeServer(capabilities.enforcementProfile, facadeServer.name)
        : capabilities.enforcementProfile,
  };
}

export type PreDispatchContextOutcome =
  | { ok: true; context: ExecutionFlowContext }
  | { ok: false; errorCode: MaisterErrorCode; errorReason?: string };

export type PrepareNodeCapabilitiesAndEnforcementResult =
  | {
      ok: true;
      context: ExecutionFlowContext;
      materialized: MaterializedNodeCapabilities | undefined;
      humanReworkRestrictionPaths: RestrictionPathSet[] | undefined;
      prepareSessionCapabilities:
        (() => Promise<AgentSessionCapabilities>) | undefined;
      nativeTokenFamilyNeedsCleanup: boolean;
    }
  | {
      ok: false;
      errorCode: MaisterErrorCode;
      errorReason?: string;
    };

export async function prepareNodeCapabilitiesAndEnforcement(args: {
  node: CompiledNode;
  loaded: LoadedRun;
  isResume: boolean;
  nodeAttemptId: string;
  completedAction: NodeAttempt["actionCompletion"];
  nodeExecutor: RunnerExecutor;
  nodeRunnerSnapshot: RunnerSnapshot;
  worktreePath: string | undefined;
  addressedCompany: boolean;
  catalog: CapabilityCatalogRecord[];
  engineMin: string | null;
  db: Db;
  log: typeof graphLog;
  ensureExecution: () => Promise<AgentExecution>;
  resolveContextAndInputs: () => Promise<PreDispatchContextOutcome>;
}): Promise<PrepareNodeCapabilitiesAndEnforcementResult> {
  const {
    node,
    loaded,
    nodeAttemptId,
    completedAction,
    nodeExecutor,
    nodeRunnerSnapshot,
    worktreePath,
    addressedCompany,
    catalog,
    engineMin,
    db,
    log: log2,
    ensureExecution,
    resolveContextAndInputs,
  } = args;
  const runId = loaded.run.id;

  // M11c (ADR-032): per-node enforcement gate. For capability-bearing
  // (ai_coding/judge/orchestrator) nodes, record the resolved verdict
  // snapshot on the attempt and REFUSE the node before any agent session is
  // spawned when a strict intent cannot be honored by the resolved agent. The
  // gate runs BEFORE executeNodeAction → no createSession, so no permission
  // deferred can leak (3.6). The snapshot is written on BOTH paths (2.2).
  // M37 (ADR-098): orchestrator inherits the ai_coding enforcement contract.
  if (
    completedAction?.source !== "human_rework" &&
    (node.nodeType === "ai_coding" ||
      node.nodeType === "judge" ||
      node.nodeType === "orchestrator")
  ) {
    const settings = capabilityBearingSettings(node.nodeType, node.settings);
    const snapshot = evaluateNodeEnforcement(settings, nodeExecutor.agent);

    await setEnforcementSnapshot(nodeAttemptId, snapshot, db);

    try {
      assertNodeLaunchable(
        { id: node.id, nodeType: node.nodeType, settings },
        nodeExecutor.agent,
      );
      // ADR-130 (DES-6): a strict tools/mcps node launches only once the
      // resolved adapter's capabilityEnforcement smoke is cached ok — else
      // refuse (EXECUTOR_UNAVAILABLE) naming the missing evidence. Never a
      // false-enforce (ADR-032). Runs before the agent session is spawned.
      await assertEnforcementEvidence({
        settings,
        agent: nodeExecutor.agent,
        permissionPolicy: nodeRunnerSnapshot.permissionPolicy,
        checkDiagnostics: async () =>
          (await ensureExecution()).admin.diagnostics({ refresh: true }),
      });
    } catch (err) {
      const e = isMaisterError(err)
        ? err
        : new MaisterError("CRASH", asError(err).message, {
            cause: asError(err),
          });

      log2.warn(
        { nodeId: node.id, code: e.code },
        "node refused by enforcement gate — Failed (no agent spawned)",
      );
      await markNodeFailed(nodeAttemptId, { errorCode: e.code }, db);

      return {
        ok: false,
        errorCode: e.code,
        errorReason: refusalReason(e),
      };
    }
  }

  const contextOutcome = await resolveContextAndInputs();

  if (!contextOutcome.ok) {
    return contextOutcome;
  }

  // M14 T4.1: for capability-declaring ai_coding/judge nodes, resolve +
  // materialize the per-node capability profile and hand its path +
  // adapterLaunch to executeNodeAction → createSession. Settings-less nodes
  // get undefined (no materialization). A resolve/materialize throw is
  // handled here like the enforcement gate above (markNodeFailed + break) so
  // the in-flight attempt never stays stale at Running on the outer catch.
  let prepareSessionCapabilitiesFn:
    (() => Promise<AgentSessionCapabilities>) | undefined;
  let materialized: MaterializedNodeCapabilities | undefined;
  let humanReworkRestrictionPaths: RestrictionPathSet[] | undefined;
  let nativeTokenFamilyNeedsCleanup = false;

  if (completedAction?.source === "human_rework") {
    // ADR-228 (REQ-FC15): gates-only human rework completion spawns no ACP
    // session and must not dirty the worktree with .claude/settings.local.json
    // or probe host diagnostics. Resolve restriction path sets in memory.
    try {
      humanReworkRestrictionPaths = await resolveNodeRestrictionPaths(
        node,
        loaded,
        nodeExecutor.agent,
        catalog,
        db,
      );
      log2.debug(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          gateCount: node.gates.length,
          hasRestrictionPaths: humanReworkRestrictionPaths.length > 0,
        },
        "[runner-graph.humanReworkGates] bypassing agent action and worktree capability materialization",
      );
    } catch (err) {
      if (isProjectionTransactionUnavailable(err)) throw err;
      const e = isMaisterError(err)
        ? err
        : new MaisterError("CRASH", asError(err).message, {
            cause: asError(err),
          });

      log2.warn(
        { nodeId: node.id, code: e.code },
        "[FIX:ADR-228] human_rework restriction resolution failed — Failed",
      );
      await markNodeFailed(nodeAttemptId, { errorCode: e.code }, db);

      return {
        ok: false,
        errorCode: e.code,
        errorReason: refusalReason(e),
      };
    }
  } else if (
    node.nodeType === "ai_coding" ||
    node.nodeType === "judge" ||
    node.nodeType === "orchestrator"
  ) {
    try {
      materialized = await materializeNodeCapabilities(
        node,
        loaded,
        nodeExecutor,
        worktreePath,
        nodeAttemptId,
        catalog,
        db,
        log2,
        async () =>
          (await ensureExecution()).admin.diagnostics({ refresh: true }),
        { runner: nodeRunnerSnapshot, isResume: args.isResume, ensureExecution },
      );
      if (isCompanyFlowRun(loaded) && !addressedCompany)
        await witnessCompanyFlowMaterialization(db, runId);

      // T4.2: persist the run-start materialization plan (write-once).
      if (materialized) {
        await setMaterializationPlan(nodeAttemptId, materialized.plan, db);
      }

      // ADR-165 (T6.1/D6): snapshot the EFFECTIVE delegation bounds on the
      // orchestrator run, keyed by this node ATTEMPT. Written here — beside
      // current capability checks, which run on every start and wake — so
      // admission and the scheduler read a value that cannot drift when
      // an env ceiling is edited mid-tree. Idempotent per attempt: a wake on
      // the same attempt rewrites nothing (W5).
      if (node.nodeType === "orchestrator") {
        await writeDelegationBoundsIfChanged(db, runId, {
          instance: currentInstanceCeilings(),
          engineMin,
          declared:
            (
              node as {
                settings?: { delegation?: DeclaredDelegationBounds };
              }
            ).settings?.delegation ?? null,
          nodeId: node.id,
          nodeAttemptId,
        });
      }

      // M37 (ADR-098): an orchestrator delegates through the maister MCP
      // facade. Mint and inject only when the owned-session create prepares
      // a new descriptor; replay must preserve the live session credential.
      const productTaskNode = productArtifactsEnabled(node, loaded);
      const structuredKnowledge = usesStructuredKnowledgeContext(loaded.run);

      if (
        materialized &&
        (node.nodeType === "orchestrator" ||
          structuredKnowledge ||
          productTaskNode) &&
        (!isCompanyFlowRun(loaded) ||
          materialized.enforcementProfile?.mcps?.allowServers.includes(
            "maister",
          ))
      ) {
        // Cleanup remains required on completed-action replay, even when
        // no create payload is prepared during this traversal.
        nativeTokenFamilyNeedsCleanup = true;
        const capabilities = materialized;

        prepareSessionCapabilitiesFn = () =>
          prepareSessionCapabilities({
            node,
            loaded,
            nodeAttemptId,
            nodeRunnerSnapshot,
            capabilities,
            productTaskNode,
            structuredKnowledge,
            db,
            ensureExecution,
          });
      }
    } catch (err) {
      if (isProjectionTransactionUnavailable(err)) throw err;
      const e = isMaisterError(err)
        ? err
        : new MaisterError("CRASH", asError(err).message, {
            cause: asError(err),
          });

      log2.warn(
        { nodeId: node.id, code: e.code },
        "node capability materialization failed — Failed (no agent spawned)",
      );
      await markNodeFailed(nodeAttemptId, { errorCode: e.code }, db);

      return {
        ok: false,
        errorCode: e.code,
        errorReason: refusalReason(e),
      };
    }
  }

  return {
    ok: true,
    context: contextOutcome.context,
    materialized,
    humanReworkRestrictionPaths,
    prepareSessionCapabilities: prepareSessionCapabilitiesFn,
    nativeTokenFamilyNeedsCleanup,
  };
}
