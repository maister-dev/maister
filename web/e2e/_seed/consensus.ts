import type { PoolClient } from "pg";

import { randomUUID } from "node:crypto";

import { test as base } from "@playwright/test";

import { withE2ETransaction } from "./db";
import { M17_MANIFEST } from "./hitl-manifest";
import { insertUnpinnedFlowRun } from "./flow-run-record";
import { insertProjectRecord } from "./project-record";
import { scenarioNamespace } from "./scenario-namespace";

type ConsensusFixture = Readonly<{
  projectName: string;
  runId: string;
  partialChildId: string;
  partialArtifact: string;
  debateArtifact: string;
}>;

function consensusIds() {
  return {
    project: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    partialChild: randomUUID(),
    unavailableChild: randomUUID(),
    completeChild: randomUUID(),
    attempt: randomUUID(),
    request: randomUUID(),
  };
}

type ConsensusIds = Readonly<ReturnType<typeof consensusIds>>;

async function seedConsensus(
  client: PoolClient,
  ids: ConsensusIds,
  namespace: string,
): Promise<ConsensusFixture> {
  const projectId = ids.project;
  const flowId = ids.flow;
  const projectName = "Consensus " + namespace;
  const repoPath = await insertProjectRecord(client, {
    id: projectId,
    slug: "e2e-consensus-" + namespace,
    name: projectName,
    taskKey: "CE" + namespace.slice(0, 8).toUpperCase(),
    nextTaskNumber: 2,
  });

  await client.query(
    "INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version) VALUES ($1, $2, 'aif', 'github.com/maister/maister-flow-aif', 'v0.0.1', $3, $4, 1)",
    [
      flowId,
      projectId,
      repoPath + "/flows/aif@v0.0.1",
      JSON.stringify(M17_MANIFEST),
    ],
  );
  // Seeded in the shape the P0-5 writer produces: agent-kind draft children with
  // production artifact ids/defs, the round debate on the PARENT run, and a HITL
  // schema with stable slots, classifications and an escalation reason.
  const draftArtifactId = (childRunId: string, participantId: string) =>
    `run:${childRunId}:consensus-draft:${ids.attempt}:${participantId}:r1`;
  const partialArtifact = draftArtifactId(ids.partialChild, "planner-a");
  const completeArtifact = draftArtifactId(ids.completeChild, "planner-c");
  const debateArtifact = `run:${ids.attempt}:consensus-round-debate:1`;
  const fullDraft = `${"draft body ".repeat(6_000)}\nCONSENSUS-E2E-LAST-LINE`;
  const marker =
    "\n[consensus text truncated: dropped 40960 UTF-8 bytes; cap 32000 bytes]";

  await client.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
       VALUES ($1, $2, 1,
         'P0-5 consensus evidence', 'Review the partial draft', $3, 'InFlight', 'Backlog')`,
    [ids.task, projectId, flowId],
  );
  await insertUnpinnedFlowRun(client, {
    id: ids.run,
    taskId: ids.task,
    projectId,
    flowId,
    status: "NeedsInput",
    currentStepId: "review",
    flowVersion: "v0.0.1",
  });
  for (const [childId, participantId, status] of [
    [ids.partialChild, "planner-a", "Failed"],
    [ids.unavailableChild, "planner-b", "Failed"],
    [ids.completeChild, "planner-c", "Done"],
  ] as const) {
    await client.query(
      `INSERT INTO runs (id, run_kind, agent_id, trigger_source, trigger_payload, agent_workspace,
           task_id, project_id, flow_id, parent_run_id, root_run_id, status, current_step_id,
           flow_version, flow_revision, launch_mode, delegation_snapshot, workspace_mode,
           started_at, ended_at)
         VALUES ($1, 'agent', NULL, 'flow', $2, 'repo_read', $3, $4, NULL, $5, $5, $6,
           'consensus-draft', 'agent', 'manual', 'manual', $7, 'own', now(), now())`,
      [
        childId,
        JSON.stringify({
          kind: "consensus_draft",
          nodeAttemptId: ids.attempt,
          participantId,
          participantKind: "runner",
          round: 1,
          workspaceMode: "repo_read",
        }),
        ids.task,
        projectId,
        ids.run,
        status,
        JSON.stringify({
          kind: "runner",
          runnerId: "claude",
          participantId,
          nodeId: "review",
          nodeAttemptId: ids.attempt,
          round: 1,
          workspaceMode: "repo_read",
        }),
      ],
    );
  }
  await client.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
       VALUES ($1, $2, 'review', 'consensus', 1, 'NeedsInput', now())`,
    [ids.attempt, ids.run],
  );
  await client.query(
    `INSERT INTO artifact_instances
         (id, run_id, node_id, artifact_def_id, kind, producer, locator, visibility)
       VALUES ($1, $2, 'consensus-draft', 'default:consensus-draft', 'human_note', 'runner', $3, 'internal'),
              ($4, $5, 'consensus-draft', 'default:consensus-draft', 'human_note', 'runner', $6, 'internal')`,
    [
      partialArtifact,
      ids.partialChild,
      JSON.stringify({
        kind: "inline",
        text: fullDraft,
        partial: true,
        stopReason: "end_turn",
        reason: "output_cap_exceeded",
      }),
      completeArtifact,
      ids.completeChild,
      JSON.stringify({ kind: "inline", text: "Complete plan body" }),
    ],
  );
  await client.query(
    `INSERT INTO artifact_instances
         (id, run_id, node_attempt_id, node_id, attempt, artifact_def_id, kind, producer, locator, visibility)
       VALUES ($1, $2, $3, 'review', 1, 'consensus-round-debate', 'human_note', 'runner', $4, 'internal')`,
    [
      debateArtifact,
      ids.run,
      ids.attempt,
      JSON.stringify({ kind: "inline", text: '{"round":1,"verdicts":[]}' }),
    ],
  );
  await client.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, criticality)
       VALUES ($1, $2, 'review', 'human', $3, 'Choose a consensus draft', 'medium')`,
    [
      ids.request,
      ids.run,
      JSON.stringify({
        kind: "consensus_resolution",
        nodeAttemptId: ids.attempt,
        round: 1,
        maxRounds: 2,
        allowedDecisions: [
          "pick-draft-1",
          "pick-draft-2",
          "pick-draft-3",
          "provide-resolution",
          "re-run-round",
          "abort",
        ],
        escalationReason: "technical_only",
        drafts: [
          {
            decision: "pick-draft-1",
            slot: 1,
            classification: "partial",
            stopReason: "end_turn",
            reason: "output_cap_exceeded",
            excerpt: `Partial proposal${marker}`,
            excerptBounds: {
              bytes: 72_960,
              retainedBytes: 32_000,
              droppedBytes: 40_960,
              cap: 32_000,
            },
            artifactRef: partialArtifact,
            artifactRunId: ids.partialChild,
          },
          {
            decision: "pick-draft-2",
            slot: 2,
            classification: "unavailable",
          },
          {
            decision: "pick-draft-3",
            slot: 3,
            classification: "complete",
            excerpt: "Complete plan body",
            artifactRef: completeArtifact,
            artifactRunId: ids.completeChild,
          },
        ],
        disagreements: [],
        technicalFailures: [
          {
            verifierId: "reviewer-b",
            targetParticipantId: "planner-c",
            parseStatus: "invalid_json",
            errorCode: "invalid_json",
            targetSlot: 3,
          },
        ],
        debateLog: {
          excerpt: '{"round":1,"verdicts":[]}',
          artifactRef: debateArtifact,
          artifactRunId: ids.run,
        },
      }),
    ],
  );

  return {
    projectName,
    runId: ids.run,
    partialChildId: ids.partialChild,
    partialArtifact,
    debateArtifact,
  };
}

async function retireConsensus(
  client: PoolClient,
  ids: ConsensusIds,
): Promise<void> {
  // Coordinate with the projection worker, which claims consumer rows
  // before it updates their runs.
  await client.query(
    "DELETE FROM execution_event_consumers WHERE run_id = ANY($1::text[])",
    [[ids.run, ids.partialChild, ids.unavailableChild, ids.completeChild]],
  );
  await client.query("DELETE FROM runs WHERE parent_run_id = $1", [ids.run]);
  await client.query("DELETE FROM runs WHERE id = $1", [ids.run]);
  await client.query("DELETE FROM tasks WHERE id = $1", [ids.task]);

  await client.query("DELETE FROM projects WHERE id = $1", [ids.project]);
}

export const test = base.extend<{ consensus: ConsensusFixture }>({
  consensus: async ({}, provide, info) => {
    const ids = consensusIds();
    const fixture = await withE2ETransaction((client) =>
      seedConsensus(client, ids, scenarioNamespace(info)),
    );

    await using resources = new AsyncDisposableStack();

    resources.defer(() =>
      withE2ETransaction((client) => retireConsensus(client, ids)),
    );
    await provide(fixture);
  },
});
