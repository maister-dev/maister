import "server-only";

import type { EvidenceAnchor, EvidenceItem } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { conversationRefusal } from "./http-errors";

import { retainedProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { isMaisterError } from "@/lib/errors";
import { taskLaunchInputForRun } from "@/lib/tasks/launch-execution-input";

const activitySchema = z.object({
  version: z.literal(1),
  agentId: z.string(),
  packageName: z.string(),
  packageInstallId: z.string(),
  definitionSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  packageVersion: z.string().optional(),
  versionLabel: z.string().optional(),
});
type LaunchRow = {
  activity: unknown;
  profile: unknown;
  taskLaunchIntentId: string;
  launchedAt: string;
  attempt: number;
  targetRevision: number;
  inputRevision: number;
  workspace: string;
  runner: string | null;
  configuredModel: string | null;
  packageInstallId: string;
};

async function originalInput(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  launch: LaunchRow,
) {
  try {
    return await taskLaunchInputForRun(tx, {
      id: anchor.runId,
      taskId: anchor.taskId,
      projectId: anchor.projectId,
      taskLaunchIntentId: launch.taskLaunchIntentId,
    });
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "launch_input_snapshot_incomplete"
    )
      return null;
    throw error;
  }
}

/** Only the original intent, retained launch profile and safe default runner fields are evidence. */
export async function executionEvidence(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
): Promise<EvidenceItem[]> {
  const {
    rows: [launch],
  } = await tx.execute<LaunchRow>(sql`
    SELECT r.agent_activity_snapshot AS activity,r.project_agent_profile AS profile,
      r.task_launch_intent_id AS "taskLaunchIntentId",r.primary_attempt_number AS attempt,
      to_char(r.launched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "launchedAt",
      (r.execution_witness->>'targetRevision')::int AS "targetRevision",
      (r.execution_witness->>'inputRevision')::int AS "inputRevision",
      r.agent_workspace AS workspace, i.settings_snapshot->>'packageInstallId' AS "packageInstallId",
      COALESCE(s.runner_snapshot->>'adapter',cfg.snapshot->>'adapter') AS runner,
      COALESCE(s.runner_snapshot->>'model',cfg.snapshot->>'model') AS "configuredModel"
    FROM runs r JOIN task_launch_intents i ON i.id=r.task_launch_intent_id AND i.original_run_id=r.id
    LEFT JOIN run_sessions s ON s.run_id=r.id AND s.session_name='default'
    LEFT JOIN LATERAL (
       SELECT elem->'runnerSnapshot' AS snapshot FROM jsonb_array_elements(i.settings_snapshot->'sessions') elem
       WHERE elem->>'sessionName'='default' LIMIT 1
    ) cfg ON true
    WHERE r.id=${anchor.runId} AND r.project_id=${anchor.projectId} AND r.task_id=${anchor.taskId}`);
  if (!launch) throw conversationRefusal("conversation_resource_not_found");
  const activity = activitySchema.safeParse(launch.activity);
  if (
    !activity.success ||
    activity.data.agentId !== anchor.agentId ||
    launch.packageInstallId !== activity.data.packageInstallId
  )
    throw conversationRefusal("conversation_resource_not_found");

  const {
    packageName,
    packageInstallId,
    definitionSha256,
    packageVersion,
    versionLabel,
  } = activity.data;
  const owner = {
    projectId: anchor.projectId,
    agentId: anchor.agentId,
    packageInstallId,
  };
  const profile = retainedProjectAgentProfile(launch.profile, owner);
  const input = await originalInput(tx, anchor, launch);
  const recordedAt = launch.launchedAt;
  const sourceId = anchor.runId;
  const taskText = input
    ? [
        input.title,
        input.prompt,
        ...input.clarifications.map((c) => JSON.stringify(c)),
      ].join("\n")
    : null;
  return [
    {
      kind: "execution_witness",
      sourceId,
      revision: String(launch.attempt),
      label: "primary_attempt",
      recordedAt,
      provenance: "execution_witness",
      excerpt: JSON.stringify({
        attempt: launch.attempt,
        targetRevision: launch.targetRevision,
        inputRevision: launch.inputRevision,
      }),
    },
    {
      kind: "task",
      sourceId: launch.taskLaunchIntentId,
      revision: String(launch.inputRevision),
      label: "original_task",
      recordedAt,
      provenance: "task_launch_input_v2",
      excerpt: taskText,
      limitation: input ? null : "original_input_unavailable",
    },
    {
      kind: "configuration",
      sourceId,
      revision: definitionSha256,
      label: "launch_configuration",
      recordedAt,
      provenance: "launch_configuration",
      limitation: "provider_model_unconfirmed",
      excerpt: JSON.stringify({
        packageName,
        version: packageVersion ?? versionLabel ?? null,
        workspace: launch.workspace,
        runner: launch.runner,
        configuredModel: launch.configuredModel,
        origin: profile?.promptOrigin ?? null,
        attachmentRevision: profile?.attachmentLinkRevision ?? null,
        skills: profile?.selectedSkillPins ?? null,
        authority: profile?.toolAuthorityOverride ?? null,
        nativeSubagents: profile?.nativeSubagentPolicy ?? null,
      }),
    },
    {
      kind: "instructions",
      sourceId,
      revision: profile?.promptSha256 ?? null,
      label: "persona",
      recordedAt,
      provenance: "retained_persona",
      excerpt: profile?.prompt ?? null,
      limitation: profile
        ? "composed_prompt_unavailable"
        : "historical_instructions_unavailable",
    },
  ];
}
