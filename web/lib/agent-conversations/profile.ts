import "server-only";

import type { ConversationActor } from "./access";
import type { ContextManifest, ConversationEnvelope } from "./inputs";
import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { LoadedAgentContext } from "@/lib/agents/launch-types";
import type {
  EffectiveProjectAgentProfile,
  ProjectAgentProfileSnapshot,
} from "@/lib/agents/project-instance-profile";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { SessionEnforcementProfile } from "@/lib/flows/enforcement-profile";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  concealUnavailable,
  requireConversationReader,
  requireExecutionSources,
} from "./access";
import { conversationRefusal } from "./http-errors";

import { loadRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import {
  loadAgentContext,
  resolveRunnerForAgent,
} from "@/lib/agents/launch-runtime";
import { isAgentLaunchError } from "@/lib/agents/launch-types";
import {
  captureProjectAgentProfile,
  resolveEffectiveProjectAgentProfile,
} from "@/lib/agents/project-instance-profile";
import { requireProjectActionForUser } from "@/lib/authz";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import {
  runs,
  runSessions,
  projectAgentConversationTurns as turns,
  projectAgentConversations as conversations,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { requireConversationHostIsolation } from "@/lib/execution-host/conversation-host-isolation";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { findActiveLocalHost } from "@/lib/execution-host/hosts";
import { previewDirectHostIds } from "@/lib/execution-host/project-preference";
import { resolveConversationIsolation } from "@/lib/execution-isolation/standalone-agent-admission";
import {
  assertConversationEnforcementEvidence,
  isConversationRunner,
} from "@/lib/flows/enforcement-evidence";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";

const log = pino({
  name: "private-agent-profile",
  level: process.env.LOG_LEVEL ?? "info",
});
const purpose = "project_agent_conversation";

export function conversationProfileSummary(
  input: Readonly<{
    agentId: string;
    definitionRevision: string;
    personaOrigin: "package" | "project";
    runnerId: string;
    model: string | null;
  }>,
) {
  return {
    ...input,
    isolation: purpose,
    tools: [],
    restrictions: [
      "read_only_context",
      "no_tools",
      "no_mcp",
      "no_delegation",
      "no_mutations",
    ],
  } as const;
}
const proofNamespace = "maister.project-agent-conversation.preview.v1";
const previewLifetimeMs = 5 * 60_000;

export type ConversationProfileActor = Readonly<
  ConversationActor & { agentLinkId: string }
>;
export type ConversationPreviewBinding = Readonly<
  ConversationProfileActor & {
    conversationId: string | null;
    expectedVersion: string | null;
    retryOfTurnId: string | null;
    requestEnvelope: ConversationEnvelope;
    contextManifest: ContextManifest;
    selectionDigest: string | null;
    profileDigest: string;
  }
>;

const proofBody = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  expiresAt: z.iso.datetime({ precision: 3 }),
});

/** Authenticate only the reviewed digest and expiration. No identity or private text crosses the wire. */
export function signConversationPreview(
  binding: ConversationPreviewBinding,
  now = Date.now(),
) {
  const body = {
    digest: contentDigest(binding),
    expiresAt: new Date(now + previewLifetimeMs).toISOString(),
  };

  return { ...body, proof: signCursorPayload(proofNamespace, body) };
}

/** New submissions only. A lost-response replay is checked against its stored receipt first. */
export function verifyConversationPreview(
  proof: string,
  binding: ConversationPreviewBinding,
  now = Date.now(),
): string {
  try {
    const body = proofBody.safeParse(parseCursorPayload(proofNamespace, proof));

    if (
      !body.success ||
      body.data.digest !== contentDigest(binding) ||
      signCursorPayload(proofNamespace, body.data) !== proof
    )
      throw conversationRefusal("preview_mismatch");
    const expires = Date.parse(body.data.expiresAt);

    if (now >= expires || expires - now > previewLifetimeMs)
      throw conversationRefusal("preview_expired");

    return body.data.digest;
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError)
      throw conversationRefusal("preview_mismatch");
    throw error;
  }
}

function conversationCeiling() {
  const enforcementProfile: SessionEnforcementProfile = {
    tools: { allow: [] },
    mcps: { allowServers: [] },
    enforcedClasses: ["tools", "mcps"],
    escalationThreshold: 1,
    forbidNativeSubagents: true,
  };

  return {
    version: 1,
    purpose,
    forbidNativeSubagents: true,
    enforcementProfile,
  } as const;
}

function profileRefusal(error: unknown): never {
  if (isAgentLaunchError(error)) {
    if (error.kind === "not_registered" || error.kind === "not_attached")
      throw conversationRefusal("attachment_changed");
    if (error.kind === "subagent" || error.kind === "trigger_missing")
      throw conversationRefusal("unsupported_agent_kind");
  }
  if (
    isMaisterError(error) &&
    ["PRECONDITION", "CONFIG", "EXECUTOR_UNAVAILABLE"].includes(error.code)
  ) {
    log.warn(
      { reason: "profile_unqualified", code: error.code },
      "Refused conversation profile",
    );
    throw conversationRefusal("profile_unqualified");
  }
  throw error;
}

function validateIdentity(
  context: LoadedAgentContext,
  actor: ConversationProfileActor,
): void {
  const { agent, link, effective } = context;
  const parsed = effective.parsed;

  if (link.id !== actor.agentLinkId)
    throw conversationRefusal("attachment_changed");
  if (
    agent.kind !== "code_delivery" ||
    parsed.kind !== "code_delivery" ||
    parsed.mode !== "session" ||
    parsed.flow !== null
  )
    throw conversationRefusal("unsupported_agent_kind");
  if (
    !effective.resolvedRevision ||
    effective.requestedPlatformMcp ||
    parsed.capabilityProfile?.mcps?.length
  )
    throw conversationRefusal("profile_unqualified");
}

/** Project the persona and revision while dropping all executable task grants. */
function privateSnapshot(
  effective: EffectiveProjectAgentProfile,
): ProjectAgentProfileSnapshot {
  return {
    version: 1,
    projectId: effective.projectId,
    agentId: effective.agentId,
    packageInstallId: effective.packageInstallId,
    prompt: effective.prompt.effectivePrompt,
    promptOrigin: effective.prompt.origin,
    promptSha256: effective.prompt.sha256,
    packageMcpRefs: [],
    additionalMcpRefs: [],
    mcpTargets: [],
    sharedMcps: [],
    selectedSkillPins: [],
    nativeSubagentPolicy: "forbidden",
    linkRevision: effective.revisions.schedulesRevision,
    attachmentLinkRevision: effective.revisions.linkRevision,
    attachmentDigest: effective.attachmentDigest,
  };
}

async function resolvePersona(db: Db, actor: ConversationProfileActor) {
  const { userId, projectId, agentId, agentLinkId } = actor;

  await requireConversationReader(db, actor);
  await requireProjectActionForUser(userId, projectId, "launchRun", db);
  const context = await loadAgentContext(db, {
    agentId,
    projectId,
    trigger: { source: "manual" },
  }).catch(profileRefusal);

  validateIdentity(context, actor);
  const selected = await resolveRunnerForAgent(db, context, null, "none").catch(
    profileRefusal,
  );
  const runner = selected.runnerSnapshot;

  if (!isConversationRunner(runner))
    throw conversationRefusal("profile_unqualified");
  const effective = await resolveEffectiveProjectAgentProfile(db, {
    projectId,
    agentId,
  }).catch(profileRefusal);
  const { link } = context;

  if (
    effective.linkId !== agentLinkId ||
    !effective.enabled ||
    effective.revisions.linkRevision !== link.linkRevision ||
    effective.revisions.schedulesRevision !== link.schedulesRevision ||
    effective.packageInstallId !== context.effective.packageInstallId ||
    effective.resolvedRevision !== context.effective.resolvedRevision
  )
    throw conversationRefusal("attachment_changed");
  if (
    effective.runner.resolvedRunnerId !== runner.id ||
    effective.runner.model !== runner.model ||
    effective.runner.adapter !== runner.adapter
  )
    throw conversationRefusal("profile_unqualified");

  return { context, selected, effective };
}

async function isolate(
  db: Db,
  projectId: string,
  selected: RunnerResolution,
  authorityDigest: string,
) {
  const isolationDecision = await resolveConversationIsolation(
    db,
    projectId,
    selected.runnerSnapshot,
    authorityDigest,
  );

  if (!isolationDecision?.required)
    throw conversationRefusal("purpose_isolation_unavailable");

  return { ...selected, isolationDecision };
}

function projectProfile({
  context,
  effective,
  selected,
}: Awaited<ReturnType<typeof resolvePersona>>) {
  if (!effective.resolvedRevision)
    throw conversationRefusal("profile_unqualified");
  const profile = privateSnapshot(effective);
  const activity = buildAgentActivitySnapshot(
    effective.agentId,
    context.effective,
  );
  const configuration = effective.config.resolved;
  const knowledge = {
    memoryEnabled: effective.knowledge.memoryEnabled,
    canReadBrain: effective.knowledge.canReadBrain,
    ambientMemoryEnabled:
      context.effective.parsed.ambientMemoryEnabled === true,
  };
  const ceiling = conversationCeiling();
  const summary = conversationProfileSummary({
    agentId: effective.agentId,
    definitionRevision: effective.resolvedRevision,
    personaOrigin: profile.promptOrigin,
    runnerId: selected.runnerId,
    model: selected.runnerSnapshot.model,
  });
  const authorityDigest = contentDigest({
    profile,
    activity,
    configuration,
    knowledge,
    ceiling,
    executionPolicy: effective.executionPolicy,
    agentLinkId: effective.linkId,
    host: context.project.defaultExecutionHostId,
    sourceRevision: context.project.executionHostSourceRevision.toString(),
  });

  return {
    activity,
    profile,
    configuration,
    knowledge,
    ceiling,
    summary,
    authorityDigest,
  };
}

async function resolveProfile(
  db: Db,
  persona: Awaited<ReturnType<typeof resolvePersona>>,
) {
  const { effective, selected, context } = persona;
  const projection = projectProfile(persona);
  const resolution = await isolate(
    db,
    effective.projectId,
    selected,
    projection.authorityDigest,
  ).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "PRECONDITION")
      throw conversationRefusal("purpose_isolation_unavailable");
    throw error;
  });
  const profileDigest = contentDigest({
    authority: projection.authorityDigest,
    resolution,
  });

  log.debug(
    {
      personaOrigin: projection.profile.promptOrigin,
      runnerOrigin: effective.runner.origin,
      source: "project_attachment",
      purpose,
    },
    "Resolved private agent profile",
  );

  return {
    ...projection,
    projectId: effective.projectId,
    agentId: effective.agentId,
    agentLinkId: effective.linkId,
    defaultHostId: context.project.defaultExecutionHostId,
    resolution,
    profileDigest,
  };
}

export type ConversationProfile = Awaited<ReturnType<typeof resolveProfile>>;

/** Compare only retained, independently authorized fields. Model configuration does not prove provider execution. */
export function compareConversationProfile(
  current: ConversationProfile,
  historical: Readonly<{
    definitionSha256: string | null;
    promptSha256: string | null;
    runnerId: string | null;
    configuredModel: string | null;
  }>,
) {
  const compare = (
    before: string | null,
    now: string | null,
  ): "same" | "changed" | "unknown" =>
    before === null || now === null
      ? "unknown"
      : before === now
        ? "same"
        : "changed";

  return {
    definition: compare(
      historical.definitionSha256,
      current.activity.definitionSha256,
    ),
    persona: compare(historical.promptSha256, current.profile.promptSha256),
    runner: compare(historical.runnerId, current.summary.runnerId),
    model: compare(historical.configuredModel, current.summary.model),
  };
}

/** Safe in a read-only transaction. No vault, ambient search, Run, session or placement provisioning. */
export async function resolveConversationProfile(
  db: Db,
  actor: ConversationProfileActor,
): Promise<ConversationProfile> {
  return resolveProfile(db, await resolvePersona(db, actor));
}

/** Freeze the exact admitted attachment under the native project-profile locks. */
export async function captureConversationProfile(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
): Promise<ConversationProfile> {
  const advisory = await resolvePersona(tx, actor);
  await loadRunnerIsolationSettings(
    { projectId: actor.projectId, runnerIds: [advisory.selected.runnerId] },
    tx,
  );
  // Keep both the install trust and the original attachment stable through the owning transaction.
  const locked = await tx.execute(sql`
    SELECT 1 FROM agents a JOIN agent_project_links l ON l.agent_id=a.id
      JOIN project_package_attachments p ON p.project_id=l.project_id AND p.package_name=${advisory.effective.packageName}
      JOIN package_installs i ON i.id=p.package_install_id
    WHERE a.id=${actor.agentId} AND l.project_id=${actor.projectId} AND l.id=${actor.agentLinkId}
      AND i.id=${advisory.effective.packageInstallId} FOR SHARE OF a,l,p,i`);
  if (!locked.rows.length) throw conversationRefusal("attachment_changed");
  const persona = await resolvePersona(tx, actor);
  if (persona.selected.runnerId !== advisory.selected.runnerId)
    throw conversationRefusal("preview_mismatch");
  const { effective } = persona.context;
  const captured = await captureProjectAgentProfile(tx, {
    projectId: actor.projectId,
    agentId: actor.agentId,
    packageInstallId: effective.packageInstallId,
    packageName: effective.packageName,
    definition: effective.parsed,
  });
  const current = await resolveProfile(tx, persona);
  const profile = current.profile;

  if (
    captured.attachmentLinkRevision !== profile.attachmentLinkRevision ||
    captured.linkRevision !== profile.linkRevision ||
    captured.promptSha256 !== profile.promptSha256 ||
    captured.promptOrigin !== profile.promptOrigin
  )
    throw conversationRefusal("preview_mismatch");

  return current;
}

export async function requireConversationReadiness(
  db: Db,
  resolved: ConversationProfile,
) {
  const host = await findActiveLocalHost(db);

  if (
    !host ||
    host.readiness !== "ready" ||
    host.transport.kind !== "local_direct" ||
    (resolved.defaultHostId !== null && resolved.defaultHostId !== host.id) ||
    !(await previewDirectHostIds(db, resolved.projectId)).includes(host.id)
  )
    throw conversationRefusal("execution_host_unavailable");
  await requireConversationHostIsolation(
    db,
    host.id,
    resolved.resolution.isolationDecision,
  );
  const diagnostics = await defaultTransport().diagnostics({
    refresh: true,
    conversationV1: true,
  });

  if (diagnostics.kind !== "ready")
    throw conversationRefusal("execution_host_unavailable");
  const policyDigest = resolved.resolution.isolationDecision.policyDigest;
  assertConversationEnforcementEvidence({
    runner: resolved.resolution.runnerSnapshot,
    diagnostics,
    hostKey: host.hostKey,
    policyDigest,
  });
  const adapterVersion = diagnostics.diagnostics.adapters.find(
    (adapter) => adapter.id === "claude",
  )?.version;
  const profileDigest = contentDigest({
    profile: resolved.profileDigest,
    hostId: host.id,
    hostKey: host.hostKey,
    adapterVersion,
  });

  return { ...resolved, hostId: host.id, hostKey: host.hostKey, profileDigest };
}

/** Revalidate the reviewed Run, agent and owner before claim or first provider disclosure.
 * The caller supplies the freshly rebuilt manifest and checks fresh host evidence outside the lock. */
export async function assertConversationProfileCurrent(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  input: { turnRunId: string; manifest: ContextManifest },
): Promise<ConversationProfile> {
  const { turnRunId, manifest } = input;
  const [frozen] = await tx
    .select({
      activity: runs.agentActivitySnapshot,
      profile: runs.projectAgentProfile,
      configuration: runs.agentConfig,
      capture: runs.isolationDecisions,
      runnerId: runSessions.runnerId,
      runner: runSessions.runnerSnapshot,
      tier: runSessions.runnerResolutionTier,
      manifest: turns.contextManifest,
    })
    .from(turns)
    .innerJoin(conversations, eq(conversations.id, turns.conversationId))
    .innerJoin(
      runs,
      and(
        eq(runs.id, turns.runId),
        eq(runs.agentConversationId, conversations.id),
      ),
    )
    .innerJoin(
      runSessions,
      and(
        eq(runSessions.runId, runs.id),
        eq(runSessions.sessionName, "default"),
      ),
    )
    .where(
      and(
        eq(turns.runId, turnRunId),
        eq(conversations.ownerUserId, actor.userId),
        eq(conversations.projectId, actor.projectId),
        eq(conversations.agentLinkId, actor.agentLinkId),
        eq(conversations.sourceAgentId, actor.agentId),
        isNull(turns.stopRequestedAt),
        isNull(turns.settledAt),
        isNull(conversations.archivedAt),
      ),
    )
    .for("share");

  if (!frozen) throw conversationRefusal("conversation_resource_not_found");
  const current = await captureConversationProfile(tx, actor);
  const { resolution } = current;

  if (
    contentDigest(frozen) !==
    contentDigest({
      activity: current.activity,
      profile: current.profile,
      configuration: current.configuration,
      capture: { slots: [resolution.isolationDecision], workspace: null },
      runnerId: resolution.runnerId,
      runner: resolution.runnerSnapshot,
      tier: resolution.runnerResolutionTier,
      manifest,
    })
  )
    throw conversationRefusal("preview_mismatch");
  await authorizeSourceRestrictions(
    tx,
    { kind: "user", userId: actor.userId },
    manifest.restrictions,
  ).catch(concealUnavailable);
  await requireExecutionSources(tx, actor, turnRunId, manifest);

  return current;
}
