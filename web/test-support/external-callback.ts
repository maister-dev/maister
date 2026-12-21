import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

export async function seedPushCallback(
  pool: StartedPostgresTestDb["pool"],
  projectId: string,
  runId: string,
  issuer: string,
) {
  const head = "a".repeat(40);
  const ref = "refs/heads/run/candidate";
  const attempt = randomUUID();

  await pool.query(
    "UPDATE projects SET repo_url='https://github.com/example/project.git' WHERE id=$1",
    [projectId],
  );
  await pool.query(
    `INSERT INTO node_attempts(id,run_id,node_id,node_type,status,execution_assignment_id)
    SELECT $2,id,'publish','publish','Running',execution_assignment_id FROM runs WHERE id=$1`,
    [runId, attempt],
  );
  const reserve = async (generation: number) => {
    const id = randomUUID().replaceAll("-", "").repeat(2);
    const waitId = randomUUID().replaceAll("-", "").repeat(2);

    await pool.query(
      `INSERT INTO run_publications(id,run_id,project_id,node_attempt_id,workspace_id,
      operation_key,flow_revision,assignment_id,remote_name,repo_identity,head_ref,base_ref,source_head,generation,pr_mode,phase)
      SELECT $2,r.id,r.project_id,$3,w.id,$2,r.flow_revision,r.execution_assignment_id,'origin','github.com/example/project',
        $4,'refs/heads/main',$5,$6,'none','claimed' FROM runs r JOIN workspaces w ON w.run_id=r.id WHERE r.id=$1`,
      [runId, id, attempt, ref, head, generation],
    );
    await pool.query(
      `INSERT INTO run_waits(id,project_id,run_id,owner_kind,occurrence_key,flow_revision,condition_kind,
      condition,source_target_id,publication_id,reserved_until,binding_head_sha,state)
      SELECT $2,project_id,run_id,'flow',$2,flow_revision,'ci',$3,id,id,clock_timestamp()+interval '1 hour',source_head,'reserved'
      FROM run_publications WHERE id=$1`,
      [
        id,
        waitId,
        JSON.stringify({
          schemaVersion: 1,
          kind: "ci",
          outcomes: ["success"],
          parameters: {
            transport: "push",
            name: "build",
            issuer,
          },
        }),
      ],
    );

    return waitId;
  };

  return { head, ref, reserve, attempt };
}
