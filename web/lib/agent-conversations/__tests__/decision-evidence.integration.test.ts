import type { EvidenceWitness } from "../inputs";
import type { EvidenceAnchor, EvidenceItem } from "../source";

import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { decisionEvidence } from "../decision-evidence";

import { readAuthorizedTaskEvidence } from "@/lib/knowledge-learning/project-lessons";
import { seedCompletedAgentAttempt } from "@/test-support/agent-completion";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

function witness({ runId, taskId }: EvidenceAnchor, item: EvidenceItem): EvidenceWitness {
  return {
    handle: "E1", taskId, runId, kind: item.kind,
    sourceId: item.sourceId, revision: item.revision, sha256: null,
  };
}

it("IT-PAE-01 binds public rationale and feedback to exact authorized native decision records", async () => {
  await withSelectedHostCase("private_decision_evidence", async ({ database }) => {
    const anchor = await seedCompletedAgentAttempt(database);
    const { runId, userId, projectId } = anchor;
    const { db, pool } = database;
    const answer = randomUUID();
    const review = randomUUID();
    const comment = randomUUID();
    const reply = randomUUID();
    const rationale = "Reviewers need one line per failure.";
    const feedback = "Keep the recorded failure reason available.";
    const laterFeedback = "Preserve the notification wording.";

    await pool.query(`INSERT INTO hitl_requests
        (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note,review_tip_sha)
      VALUES ($1,$2,'review','form','How should checks display?',$3::jsonb,$4::jsonb,$5::jsonb,
        now()-interval '3 minutes',$6,$7)`,
      [answer,runId,{ options:["summary","SENTINEL-UNSELECTED"] },JSON.stringify("summary"),
        {version:1,answeredVia:"session",ownerUserId:userId},rationale,"9".repeat(40)]);
    await pool.query(`INSERT INTO review_comments
        (id,run_id,hitl_request_id,node_id,gate_attempt,author_user_id,author_label,file_path,side,line,line_content,body)
      VALUES ($1,$2,$3,'review',1,$4,'SENTINEL-LABEL','src/checks.ts','new',18,'SENTINEL-CODE',$5)`,
      [review,runId,answer,userId,feedback]);
    await pool.query(`INSERT INTO gate_chat_messages
        (id,run_id,hitl_request_id,node_id,gate_attempt,role,author_user_id,author_label,body,seq)
      VALUES ($1,$2,$3,'review',1,'user',$4,'Reviewer',$5,1),
        ($6,$2,$3,'review',1,'agent',NULL,'Agent','SENTINEL-AUTOREPLY',2)`,
      [comment,runId,answer,userId,laterFeedback,reply]);

    const sources = await decisionEvidence(db,anchor);
    const choice = sources.find((item) => item.sourceId === "choice:" + answer);
    const annotation = sources.find((item) => item.sourceId === "comment:" + review);

    expect(choice).toMatchObject({
      kind:"human_answer", author:userId, recordedRationale:true,
      excerpt:expect.stringContaining(rationale), recordedAt:expect.any(String),
    });
    expect(choice?.excerpt).toContain("summary");
    expect(annotation).toMatchObject({
      kind:"review",author:userId,recordedRationale:false,excerpt:feedback,
    });
    expect(sources).toContainEqual(expect.objectContaining({
      kind:"review",sourceId:"comment:" + comment,author:userId,excerpt:laterFeedback,
    }));
    expect(JSON.stringify(sources)).not.toContain("SENTINEL");
    if (!choice || !annotation) throw new Error("Expected native sources");
    for (const item of [choice,annotation]) {
      const native = await readAuthorizedTaskEvidence(db,{ runId,userId,evidenceId:item.sourceId });

      expect(item.href).toEqual(native?.href);
    }

    const frozen = [witness(anchor,annotation)];

    await pool.query(`INSERT INTO gate_chat_messages
        (id,run_id,hitl_request_id,node_id,gate_attempt,role,author_user_id,author_label,body,seq)
      SELECT gen_random_uuid(),$1,$2,'review',1,'user',$3,'Reviewer','Newer feedback',n
        FROM generate_series(3,10) n`,[runId,answer,userId]);

    expect(await decisionEvidence(db,anchor)).toHaveLength(4);
    expect(await decisionEvidence(db,anchor,frozen)).toEqual([annotation]);
    expect(await decisionEvidence(db,anchor,[])).toEqual([]);
    expect(await decisionEvidence(db,anchor,[{...frozen[0],sourceId:"comment:" + reply}])).toEqual([]);
    expect(await decisionEvidence(db,anchor,[{...frozen[0],kind:"human_answer"}])).toEqual([]);
    expect(await decisionEvidence(db,{...anchor,taskId:randomUUID()},frozen)).toEqual([]);

    await pool.query("UPDATE review_comments SET body='Revised feedback' WHERE id=$1",[review]);
    expect(await decisionEvidence(db,anchor,frozen)).toEqual([]);
    await pool.query("DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",[userId,projectId]);
    expect(await decisionEvidence(db,anchor,[witness(anchor,choice)])).toEqual([]);
    expect(await decisionEvidence(db,anchor)).toEqual([]);
  });
},120_000);
