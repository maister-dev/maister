import "server-only";

import type { OperationalIntegrityEntry } from "@/lib/run-results/operational-types";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { CompanyAgentSessionContext } from "@/lib/agents/company-session-context";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { agents, AgentTurn, Project } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { captureTaskAgentPackage } from "@/lib/tasks/launch-agent-definition";
import type { ConsensusDraftPayload } from "./launch-types";
import type {
  SessionCompanyWorkspace,
  SessionDriverRun,
} from "./session-workspace-prep";

import { mkdir } from "node:fs/promises";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { lockVaultCutover } from "@/lib/agent-memory-vault/cutover";
import {
  stageInstallationAgentMemory,
  stageProjectAgentMemory,
} from "@/lib/agent-memory-vault/injection";
import { buildCompanyAgentPrompt } from "@/lib/agents/company-session-context";
import { agentFacadeMcpServerForRun } from "@/lib/agents/facade-mcp";
import {
  agentTaskCompletionPrompt,
  operationalCompletionPrompt,
} from "@/lib/agents/launch-contract";
import {
  packageSkillMaterializationRoots,
  resolveAgentProfileMcpServers,
} from "@/lib/agents/profile-mcp";
import {
  connectedAgentMcpRefs,
  retainedProjectAgentProfile,
  assertCurrentAgentGrants,
  retainedAgentExternalMcps,
  requiredAgentResumeMcps,
} from "@/lib/agents/project-instance-profile";
import { assertQualifierSkillSelection } from "@/lib/agents/qualification-policy";
import { resolveAgentMcpAuthorityView } from "@/lib/agents/tool-authority";
import {
  applyAgentMemoryForLaunch,
  buildAgentPrompt,
  consensusAgentDraftPrompt,
  resolveStandaloneAgentAmbientBlock,
} from "@/lib/agents/prompt-builder";
import { operationalAgentRuntimePath } from "@/lib/agents/workspace-paths";
import { assertNativeRunKnowledgeInputs } from "@/lib/brain/knowledge-execution-access";
import {
  materializeAdapterCapabilityHome,
  materializeOperationalAdapterCapabilityHome,
} from "@/lib/capabilities/adapter-home";
import { workspacePackageSkillsPrompt } from "@/lib/capabilities/package-skills";
import { QUALIFICATION_SKILL } from "@/lib/capabilities/inline-skill";
import { resolvePackageSkillTokens } from "@/lib/capabilities/package-skill-tokens";
import { resolveAgentSelectedSkills } from "@/lib/capabilities/selected-skills";
import { normalizeCapabilityTokens } from "@/lib/capabilities/token-normalizer";
import { agentProjectLinks, specialistRunLinks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { hookEnvDefaults, resolveHooksConfig } from "@/lib/flows/hooks-config";
import { retainRunMemoryAuthoring } from "@/lib/memory-authoring/run-context";
import { formatMemoryAuthoringContext } from "@/lib/memory-authoring/settings";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { nativeFindingsCompletionPrompt } from "@/lib/run-results/findings-prompt";
import { loadApprovedSuccessorQuestionPromptBlock } from "@/lib/services/agent-question-media";
import { loadApprovedReturnForCorrectionsPromptBlock } from "@/lib/tasks/return-for-corrections";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import { appendSpecialistAssignmentContextPrompt } from "@/lib/specialist-assignments/projection";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

type Agent = typeof agents.$inferSelect;

export type PromptAndCapabilitiesResult = Readonly<{
  prompt: string;
  ambientSnapshotId: string | null;
  profileMcpServers: AgentMcpServer[];
  hooksConfig: ReturnType<typeof resolveHooksConfig>;
  packageSkillHome: Awaited<
    ReturnType<typeof materializeAdapterCapabilityHome>
  > | null;
  projectProfile: ReturnType<typeof retainedProjectAgentProfile> | null;
}>;

export type AssemblePromptAndCapabilitiesArgs = Readonly<{
  expectedGitignore?: OperationalIntegrityEntry | null;
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  assignmentId: string | null;
  agent: Agent;
  project: Project | undefined;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  workspace: "none" | "repo_read" | "worktree";
  cwd: string | null;
  companyContext: CompanyAgentSessionContext | null;
  companyWorkspace: SessionCompanyWorkspace;
  draftPayload: ConsensusDraftPayload | null;
  agentTurn: AgentTurn | undefined;
  overridePrompt: string | undefined;
  packageCapture: {
    current: Awaited<ReturnType<typeof captureTaskAgentPackage>> | null;
  };
  onStageChange: (stage: string) => void;
}>;

async function loadAgentPromptMemory(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  assignmentId: string | null;
  agent: Agent;
  project: Project | undefined;
  companyContext: CompanyAgentSessionContext | null;
  agentTurn: AgentTurn | undefined;
  overridePrompt: string | undefined;
}): Promise<{
  installationMemory: string | null;
  memory: { legacy: string | null; vault: string | null };
}> {
  const {
    db,
    run,
    runId,
    assignmentId,
    agent,
    project,
    companyContext,
    agentTurn,
    overridePrompt,
  } = args;
  const installationMemory =
    companyContext?.installation && assignmentId && !agentTurn
      ? await db.transaction((tx: ExecutionDb) =>
          stageInstallationAgentMemory(
            tx,
            assignmentId,
            runId,
            Boolean(run.acpSessionId),
          ),
        )
      : null;
  const memory = companyContext
    ? { legacy: null, vault: installationMemory }
    : await db.transaction(async (tx: ExecutionDb) => {
        if ((await lockVaultCutover(tx)) === null)
          return {
            legacy: await applyAgentMemoryForLaunch(
              tx,
              run,
              project!.slug,
              overridePrompt != null,
            ),
            vault: null,
          };
        if (agentTurn) return { legacy: null, vault: null };
        if (!assignmentId)
          throw new MaisterError(
            "PRECONDITION",
            "Agent memory requires an owned session",
          );
        const prepared = await stageProjectAgentMemory(
          tx,
          {
            runId,
            projectId: project!.id,
            agentId: agent.id,
            sessionKey: assignmentId,
          },
          Boolean(run.acpSessionId),
        );

        return {
          legacy: null,
          vault: prepared.mode === "vault" ? prepared.text : null,
        };
      });

  return { installationMemory, memory };
}

async function resolveSessionProfileMcpServers(args: {
  db: ExecutionDb;
  runId: string;
  project: Project | undefined;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  companyContext: CompanyAgentSessionContext | null;
  projectProfile: ReturnType<typeof retainedProjectAgentProfile> | null;
  requiredMcpRefs: readonly string[];
}): Promise<AgentMcpServer[]> {
  const {
    db,
    runId,
    project,
    effective,
    snapshot,
    companyContext,
    projectProfile,
  } = args;
  const connected =
    project &&
    projectProfile &&
    (projectProfile.sharedMcps.length ||
      projectProfile.additionalMcpRefs.length ||
      projectProfile.packageMcpRefs.length)
      ? new Set(await connectedAgentMcpRefs(db, project.id))
      : new Set<string>();

  const effectiveMcpRefs = projectProfile
    ? resolveAgentMcpAuthorityView({
        declaredRequired: projectProfile.packageMcpRefs,
        sharedWithAgents: projectProfile.sharedMcps.map((item) => item.refId),
        additionalRefs: projectProfile.additionalMcpRefs,
        toolAuthorityOverride: projectProfile.toolAuthorityOverride ?? null,
        platformFacade: {
          enabled: effective.parsed.platformMcp,
          scopes: [],
        },
        connectedRefs: connected,
        mode: "enforce",
      }).effectiveExternalMcps
    : undefined;

  return companyContext
    ? []
    : resolveAgentProfileMcpServers({
        db,
        projectId: project!.id,
        frozenTargets: projectProfile?.mcpTargets,
        requiredMcpRefs: args.requiredMcpRefs,
        capabilityProfile: projectProfile
          ? {
              ...effective.parsed.capabilityProfile,
              mcps: effectiveMcpRefs ?? [],
            }
          : (effective.parsed.capabilityProfile ?? undefined),
        capabilityAgent: snapshot.capabilityAgent,
        execTrust: effective.execTrust,
        runId,
      });
}

export async function assemblePromptAndCapabilities(
  args: AssemblePromptAndCapabilitiesArgs,
): Promise<PromptAndCapabilitiesResult> {
  const {
    db,
    run,
    runId,
    assignmentId,
    agent,
    project,
    effective,
    snapshot,
    workspace,
    cwd,
    companyContext,
    companyWorkspace,
    draftPayload,
    agentTurn,
    overridePrompt,
    packageCapture,
    onStageChange,
  } = args;

  onStageChange("prompt");
  if (usesStructuredKnowledgeContext(run))
    await assertNativeRunKnowledgeInputs(db, runId);
  const { installationMemory, memory } = await loadAgentPromptMemory({
    db,
    run,
    runId,
    assignmentId,
    agent,
    project,
    companyContext,
    agentTurn,
    overridePrompt,
  });
  const projectProfile =
    !companyContext && run.projectAgentProfile
      ? retainedProjectAgentProfile(run.projectAgentProfile, {
          projectId: project!.id,
          agentId: agent.id,
          packageInstallId: effective.packageInstallId,
        })
      : null;

  if (projectProfile) {
    log.info(
      {
        runId,
        agentId: projectProfile.agentId,
        packageInstallId: projectProfile.packageInstallId,
        linkRevision: projectProfile.linkRevision,
        promptOrigin: projectProfile.promptOrigin,
        personaSha256: projectProfile.promptSha256,
      },
      "project agent persona resolved",
    );
  }
  const ambient =
    overridePrompt === undefined && !run.acpSessionId && !agentTurn
      ? await resolveStandaloneAgentAmbientBlock({
          db,
          runId,
          run,
          projectSlug: project?.slug ?? null,
          companyContext,
        })
      : null;
  const basePrompt = companyContext
    ? [
        buildCompanyAgentPrompt(companyContext),
        installationMemory,
        ambient?.promptBlock,
      ]
        .filter(Boolean)
        .join("\n\n")
    : await buildAgentPrompt(
        db,
        effective.parsed,
        run,
        memory?.legacy,
        memory?.vault,
        ambient?.promptBlock,
      );
  const selectedPrompt =
    overridePrompt === undefined
      ? draftPayload
        ? consensusAgentDraftPrompt(basePrompt, draftPayload)
        : basePrompt
      : memory?.vault && !agentTurn
        ? [memory.vault, overridePrompt].join("\n\n")
        : overridePrompt;
  const successorAnswerBlock =
    !agentTurn && overridePrompt === undefined
      ? run.executionWitness?.predecessorHandoff?.kind ===
        "question_new_attempt"
        ? await loadApprovedSuccessorQuestionPromptBlock(db, run)
        : run.executionWitness?.predecessorHandoff?.kind ===
            "return_for_corrections"
          ? await loadApprovedReturnForCorrectionsPromptBlock(db, run)
          : null
      : null;
  const promptWithSuccessorAnswer = successorAnswerBlock
    ? `${selectedPrompt}\n\n${successorAnswerBlock}`
    : selectedPrompt;
  const completionPrompt = nativeFindingsCompletionPrompt(
    run.resultContract,
    agentTaskCompletionPrompt(
      run,
      operationalCompletionPrompt(run, promptWithSuccessorAnswer),
    ),
  );

  // RD7: the agent's capability_profile.mcps resolve through the existing
  // platform/project catalog (precedence + exec-trust stdio gate) and ride
  // createSession alongside the facade.
  const contextPrompt = usesStructuredKnowledgeContext(run)
    ? await appendSpecialistAssignmentContextPrompt(
        db,
        runId,
        null,
        completionPrompt,
      )
    : completionPrompt;
  const profileMcpServers = await resolveSessionProfileMcpServers({
    db,
    runId,
    project,
    effective,
    snapshot,
    companyContext,
    projectProfile,
    requiredMcpRefs: projectProfile && run.acpSessionId && run.executionRole === "primary"
      ? requiredAgentResumeMcps(projectProfile)
      : projectProfile?.packageMcpRefs ?? effective.parsed.capabilityProfile?.mcps ?? [],
  });
  if (projectProfile) {
    // Missing optional targets stay withheld at initial dispatch. A resumed
    // session can still hold every server admitted in its original profile.
    await assertCurrentAgentGrants(db, {
      ...projectProfile,
      effectiveExternalMcps: run.acpSessionId
        ? retainedAgentExternalMcps(projectProfile)
        : profileMcpServers.map((server) => server.name),
    });
  }

  // ADR-108 (M40): explicit agent guardrail hooks. Agent runs carry no
  // execution-policy preset, so there is no `unattended` auto-arm — only what
  // the agent definition declares (undefined when it declares none). Resolved
  // once so it can be both logged and threaded; resolver stays pure. NOTE:
  // resolved-and-sent ≠ enforced — the supervisor interceptor lands in Phase 2;
  // until then the session body is accept-and-ignore.
  const hooksConfig = resolveHooksConfig({
    hooks: effective.parsed.hooks ?? undefined,
    preset: undefined,
    defaults: hookEnvDefaults(),
  });

  if (hooksConfig) {
    log.debug(
      { runId, rules: Object.keys(hooksConfig) },
      "guardrail hooks resolved (enforcement: Phase 2)",
    );
  }

  onStageChange("capability_materialization");
  await packageCapture.current?.assertCurrentPath();
  const explicitSkillPins =
    !companyContext &&
    project &&
    projectProfile?.selectedSkillPins !== undefined &&
    projectProfile.selectedSkillPins !== null
      ? projectProfile.selectedSkillPins
      : null;

  assertQualifierSkillSelection(effective, explicitSkillPins);
  const resolvedSelectedSkillSet =
    explicitSkillPins !== null && project
      ? await resolveAgentSelectedSkills(db, {
          projectId: project.id,
          agentId: agent.id,
          providerPackageName: effective.packageName,
          providerPackageInstallId: effective.packageInstallId,
          declaredSkills: effective.parsed.capabilityProfile?.skills,
          selectedSkillPins: explicitSkillPins,
          mode: "enforce",
        })
      : null;
  const packageSkillRoots =
    cwd && resolvedSelectedSkillSet === null
      ? await packageSkillMaterializationRoots(effective, db, run.projectId)
      : [];
  const namespaced = companyContext
    ? cwd !== null && run.agentActivitySnapshot?.skillNamespaceVersion === 1
    : projectProfile?.skillNamespaceVersion === 1;

  log.debug(
    {
      runId,
      agentId: agent.id,
      projectId: project?.id ?? null,
      companyId: run.companyId ?? null,
      packageInstallId: effective.packageInstallId,
      installedPath: effective.installedPath,
      skillRoots: packageSkillRoots,
      skillRootCount: packageSkillRoots.length,
      selectedSkillCount: resolvedSelectedSkillSet?.resolved.length ?? null,
      adapterId: snapshot.adapter,
      workspace,
    },
    "standalone agent package capability inventory resolved",
  );
  const redirectsHome =
    run.agentKind === "operational" &&
    getAdapterSupportById(snapshot.adapter as AdapterId)?.materialization
      ?.mode === "home-redirect";
  const capabilityRoot =
    cwd && redirectsHome
      ? (companyWorkspace?.runtimePath ??
        (project ? operationalAgentRuntimePath(project.slug, runId) : null))
      : cwd;
  const hasSkillsToMaterialize =
    resolvedSelectedSkillSet !== null
      ? resolvedSelectedSkillSet.resolved.length > 0
      : packageSkillRoots.length > 0;

  if (capabilityRoot && hasSkillsToMaterialize && redirectsHome)
    await mkdir(capabilityRoot, { recursive: true });
  const qualifier = run.taskQualificationSnapshot?.role === "qualifier";
  const capabilityHomeInput = {
    agent: snapshot.adapter as AdapterId,
    worktreePath: cwd,
    runId,
    installedPaths: packageSkillRoots,
    inlineSkill: qualifier ? QUALIFICATION_SKILL : undefined,
    skillPackages: namespaced
      ? new Map(packageSkillRoots.map((root) => [root, effective.packageName]))
      : undefined,
    ...(resolvedSelectedSkillSet !== null
      ? {
          resolvedSelectedSkills: resolvedSelectedSkillSet.resolved,
          namespaceSelectedSkills: namespaced,
        }
      : (!companyContext || namespaced) &&
          effective.parsed.capabilityProfile?.skills !== undefined
        ? { selectedSkills: effective.parsed.capabilityProfile.skills }
        : {}),
  };
  const packageSkillHome =
    !cwd || !capabilityRoot || !hasSkillsToMaterialize
      ? null
      // A parent checkout has no delivery artifacts to ignore. Only leased
      // paths may change between the baseline and the dispatch witness.
      : run.agentKind === "operational" || workspace === "repo_read"
        ? await materializeOperationalAdapterCapabilityHome({
            ...capabilityHomeInput,
            worktreePath: cwd,
            runtimePath: capabilityRoot,
          })
        : await materializeAdapterCapabilityHome({
            ...capabilityHomeInput,
            expectedGitignore: args.expectedGitignore,
            worktreePath: cwd,
          });
  const skillPrompt =
    packageSkillHome && cwd
      ? await workspacePackageSkillsPrompt(
          cwd,
          runId,
          undefined,
          packageSkillHome.packageSkills,
        )
      : "";
  if (resolvedSelectedSkillSet !== null) {
    const installedSlugs = new Set(
      resolvedSelectedSkillSet.resolved.map((s) => s.slug),
    );
    const referencedTokens = [
      ...new Set(
        Array.from(
          contextPrompt.matchAll(/@skill:([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)/g),
          (m) => m[1]!,
        ),
      ),
    ];
    const missingFromInventory = referencedTokens.filter(
      (slug) => !installedSlugs.has(slug),
    );

    log.debug(
      {
        runId,
        agentId: agent.id,
        installedSlugs: [...installedSlugs],
        referencedTokens,
        missingFromInventory,
      },
      "package-skill-prompt-inventory-compared",
    );
  }
  const deliveredSkills =
    projectProfile?.addressedPackageSkills?.flatMap(({ slug, projection }) =>
      projection ? [{ slug, ...projection }] : [],
    ) ??
    packageSkillHome?.packageSkills ??
    [];
  // Only the captured persona owns skill references. Task evidence, memory and
  // continuation text may quote arbitrary tokens that must remain verbatim.
  const persona = companyContext
    ? companyContext.effective.parsed.prompt.trim()
    : projectProfile?.prompt;
  const renderedPrompt =
    namespaced &&
    overridePrompt === undefined &&
    persona?.includes("@skill:") &&
    contextPrompt.startsWith(persona)
      ? normalizeCapabilityTokens(
          resolvePackageSkillTokens(
            persona,
            deliveredSkills,
            effective.packageName,
          ),
          snapshot.adapter as AdapterId,
        ).text + contextPrompt.slice(persona.length)
      : contextPrompt;
  const indexedPrompt =
    skillPrompt && !renderedPrompt.startsWith(`${skillPrompt}\n\n`)
      ? `${skillPrompt}\n\n${renderedPrompt}`
      : renderedPrompt;
  const instructions = qualifier
    ? projectProfile?.addressedQualificationSkill ?? packageSkillHome?.inlineInstructions
    : undefined;
  if (qualifier && explicitSkillPins && !instructions)
    throw new MaisterError(
      "PRECONDITION",
      "The selected qualification procedure is unavailable for this session",
      { details: { reason: "package_skill_view_integrity" } },
    );
  const promptWithSkills = instructions
    ? [
        "## Packaged task-qualification (inline SKILL.md)",
        "This is the selected package copy. Read it here once. No file or shell call is required to load it.",
        instructions,
        "## Agent instructions",
        indexedPrompt,
      ].join("\n\n")
    : indexedPrompt;
  const [knowledgeGrant] =
    !companyContext && effective.parsed.platformMcp && project?.brainEnabled
      ? await db
          .select({
            read: agentProjectLinks.canReadBrain,
            write: agentProjectLinks.canWriteBrain,
          })
          .from(agentProjectLinks)
          .where(
            and(
              eq(agentProjectLinks.projectId, project.id),
              eq(agentProjectLinks.agentId, agent.id),
              eq(agentProjectLinks.enabled, true),
            ),
          )
          .limit(1)
      : [];
  const entitled =
    ambient?.promptBlock ||
    knowledgeGrant?.read ||
    knowledgeGrant?.write ||
    (effective.parsed.platformMcp &&
      companyContext?.installation?.scopes.includes("knowledge:read"));
  const prompt = entitled
    ? `${formatMemoryAuthoringContext(await retainRunMemoryAuthoring(db, runId))}\n\n${promptWithSkills}`
    : promptWithSkills;

  if (packageCapture.current) {
    await packageCapture.current.release();
    packageCapture.current = null;
  }

  return {
    prompt,
    ambientSnapshotId: ambient?.snapshotId ?? null,
    profileMcpServers,
    hooksConfig,
    packageSkillHome,
    projectProfile,
  };
}

export async function buildAgentFacadeMcpServers(args: {
  run: SessionDriverRun;
  runId: string;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  assignmentId: string;
  companyContext: CompanyAgentSessionContext | null;
  secret: string;
  queryDb: ExecutionDb;
}): Promise<AgentMcpServer[]> {
  const {
    run,
    runId,
    effective,
    snapshot,
    assignmentId,
    companyContext,
    secret,
    queryDb,
  } = args;

  if (!effective.parsed.platformMcp) return [];
  const facadeServer = await agentFacadeMcpServerForRun(
    queryDb,
    runId,
    secret,
    companyContext ? "company" : "project-run",
  );

  if (!facadeServer)
    throw new MaisterError(
      "PRECONDITION",
      `Agent Run ${runId} requires the MAIster MCP facade. Build it with pnpm --filter @maister/mcp build or set MAISTER_MCP_FACADE_COMMAND.`,
    );

  if (!companyContext?.installation) {
    let mediaOwner: "task" | "specialist" | undefined;

    if (
      run.projectId &&
      run.taskId &&
      process.env.MAISTER_R3_TASK_FILE_QUESTIONS === "1"
    )
      mediaOwner = "task";
    if (
      (run.projectId || run.companyId) &&
      !run.taskId &&
      run.agentKind === "operational" &&
      process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS === "1"
    ) {
      const [appointment] = await queryDb
        .select({ runId: specialistRunLinks.runId })
        .from(specialistRunLinks)
        .where(
          and(
            eq(specialistRunLinks.runId, runId),
            isNull(specialistRunLinks.workId),
          ),
        )
        .limit(1);

      if (appointment) mediaOwner = "specialist";
    }
    if (
      mediaOwner &&
      (await readMediaQuestionVersion(queryDb, assignmentId, snapshot, {
        domain: mediaOwner,
      }))
    )
      return [
        {
          ...facadeServer,
          env: {
            ...facadeServer.env,
            MAISTER_NATIVE_MEDIA_ASK_OWNER: mediaOwner,
          },
        },
      ];

    return [facadeServer];
  }

  return [
    {
      ...facadeServer,
      env: {
        ...facadeServer.env,
        MAISTER_MCP_TOOLSET: "installation",
        MAISTER_INSTALLATION_SCOPES:
          companyContext.installation.scopes.join(","),
      },
    },
  ];
}
