import type { FormSchema } from "@/lib/config.schema";
import type {
  AgentTaskRunResultContract,
  RunResultContract,
} from "@/lib/run-results/types";

import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { postgresTextSchema } from "@/lib/text-schema";

const nonempty = (maximum: number) =>
  postgresTextSchema
    .min(1)
    .max(maximum)
    .refine((value) => value.trim().length > 0, "must not be blank");

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const commitHex = z.string().regex(/^[0-9a-f]{7,64}$/);
const positiveInt = z.number().int().min(1).max(2_147_483_647);

export const agentTaskOutcomeSchema = z.enum(["complete", "partial", "blocked"]);
export type AgentTaskOutcome = z.infer<typeof agentTaskOutcomeSchema>;

export const agentTaskReportedCheckSchema = z
  .object({
    name: nonempty(256),
    status: z.enum(["passed", "failed", "skipped", "not_run"]),
    command: nonempty(1000).optional(),
    summary: nonempty(1000).optional(),
  })
  .strict();

export const agentTaskObservedCheckSchema = z
  .object({
    verificationId: nonempty(128),
    status: z.enum(["passed", "failed", "inconclusive"]).optional(),
    summary: nonempty(500).optional(),
  })
  .strict();

export const agentTaskOutstandingIssueSchema = z
  .object({
    id: nonempty(128).optional(),
    severity: z.enum(["blocker", "warning", "info"]),
    summary: nonempty(1000),
    nextAction: nonempty(1000).optional(),
  })
  .strict();

export const agentTaskEvidenceReferenceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("artifact"),
      artifactId: nonempty(128),
      sha256: sha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("knowledge"),
      id: nonempty(128),
      revision: positiveInt,
      version: nonempty(128).optional(),
      sha256: sha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("witness"),
      id: nonempty(128),
      version: nonempty(128).optional(),
      sha256: sha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("result"),
      id: nonempty(128),
      revision: positiveInt,
      version: nonempty(128).optional(),
      sha256: sha256Hex.optional(),
    })
    .strict(),
]);

export type AgentTaskEvidenceReference = z.infer<
  typeof agentTaskEvidenceReferenceSchema
>;

export const agentTaskResultV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    outcome: agentTaskOutcomeSchema,
    summary: nonempty(2000),
    work: z
      .object({
        summary: nonempty(4000),
        changedPaths: z.array(nonempty(512)).max(500).optional(),
        commits: z.array(commitHex).max(100).optional(),
      })
      .strict(),
    verification: z
      .object({
        reportedChecks: z.array(agentTaskReportedCheckSchema).max(100),
        observedChecks: z.array(agentTaskObservedCheckSchema).max(64).optional(),
        notRunReason: nonempty(1000).optional(),
      })
      .strict(),
    limitations: z.array(nonempty(1000)).max(64),
    outstandingIssues: z
      .array(agentTaskOutstandingIssueSchema)
      .max(64)
      .optional(),
    evidenceReferences: z
      .array(agentTaskEvidenceReferenceSchema)
      .max(64)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.outcome === "blocked") {
      const hasActionableIssue = Boolean(
        value.outstandingIssues?.some(
          (issue) =>
            issue.severity === "blocker" || Boolean(issue.nextAction?.trim()),
        ),
      );

      if (!hasActionableIssue && value.limitations.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["outstandingIssues"],
          message:
            "blocked outcome requires at least one outstanding issue or limitation explaining the blocker and next action",
        });
      }
    }

    if (value.evidenceReferences) {
      const seen = new Set<string>();

      for (const [index, ref] of value.evidenceReferences.entries()) {
        const key =
          ref.kind === "artifact"
            ? `artifact:${ref.artifactId}`
            : ref.kind === "witness"
              ? `witness:${ref.id}`
              : `${ref.kind}:${ref.id}:${ref.revision}`;

        if (seen.has(key)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["evidenceReferences", index],
            message: "evidenceReferences must not contain duplicates",
          });
        }
        seen.add(key);
      }
    }
  });

export type AgentTaskResultV1 = z.infer<typeof agentTaskResultV1Schema>;

/**
 * FormSchema projection matching `agentTaskResultV1Schema` for the single
 * ADR-162/165 structural & field validator.
 */
export const AGENT_TASK_FORM_SCHEMA: FormSchema = {
  schemaVersion: 1,
  fields: [
    { name: "schemaVersion", type: "number", required: true },
    {
      name: "outcome",
      type: "enum",
      required: true,
      options: ["complete", "partial", "blocked"],
    },
    { name: "summary", type: "string", required: true },
    { name: "work", type: "object", required: true },
    { name: "verification", type: "object", required: true },
    { name: "limitations", type: "array", required: true },
    { name: "outstandingIssues", type: "array", required: false },
    { name: "evidenceReferences", type: "array", required: false },
  ],
};

export const AGENT_TASK_PROMPT_APPENDIX = `Standalone task completion contract: agent_task (schemaVersion 1).
End your completing turn with exactly ONE fenced json maister:output block (never emit multiple maister:output blocks in the same turn). Do not emit undeclared fields.
Example shape:
\`\`\`json maister:output
{"schemaVersion":1,"outcome":"complete","summary":"Concise summary of the completed task.","work":{"summary":"What changed and why.","changedPaths":["path/to/file.ts"]},"verification":{"reportedChecks":[{"name":"unit tests","status":"passed","command":"pnpm test:unit"}],"observedChecks":[]},"limitations":[]}
\`\`\`
Allowed outcomes:
- "complete": the assigned task work is finished and ready for review/delivery.
- "partial": meaningful progress was preserved, but work remains incomplete (remains in Review, non-completable).
- "blocked": cannot proceed without an external decision or missing prerequisite; preserve changes and include at least one entry in outstandingIssues (with nextAction) or limitations explaining what is needed (remains in Review, non-completable).
Distinguish self-reported checks in verification.reportedChecks from server-recorded verification IDs in verification.observedChecks (leave observedChecks empty unless citing an exact platform-recorded verification artifact ID).
Only include authorized evidenceReferences ({kind:"artifact",artifactId,sha256?}, {kind:"knowledge",id,revision}, {kind:"witness",id}, or {kind:"result",id,revision}). Never invent artifact IDs or hashes. Missing, malformed, oversized, ambiguous, or invalid-reference output fails the attempt explicitly.`;

function agentTaskContractDigest(
  schema: FormSchema,
  promptAppendix: string,
): string {
  return createHash("sha256")
    .update(
      canonicalCommandJson({
        kind: "agent_task",
        schemaVersion: 1,
        schema,
        promptAppendix,
      }),
    )
    .digest("hex");
}

export const AGENT_TASK_CONTRACT_SHA256 = agentTaskContractDigest(
  AGENT_TASK_FORM_SCHEMA,
  AGENT_TASK_PROMPT_APPENDIX,
);

export function buildAgentTaskContract(): AgentTaskRunResultContract {
  const sha256 = AGENT_TASK_CONTRACT_SHA256;

  return {
    kind: "agent_task",
    schemaRef: `maister:agent_task@${sha256}`,
    schemaVersion: 1,
    sha256,
    required: true,
    schema: structuredClone(AGENT_TASK_FORM_SCHEMA),
    promptAppendix: AGENT_TASK_PROMPT_APPENDIX,
  };
}

export function isAgentTaskContract(
  contract: RunResultContract | null | undefined,
): contract is AgentTaskRunResultContract {
  return contract?.kind === "agent_task";
}

export function hasSupportedAgentTaskDigest(
  contract: AgentTaskRunResultContract,
): boolean {
  return (
    contract.kind === "agent_task" &&
    contract.schemaVersion === 1 &&
    contract.required === true &&
    contract.sha256 === AGENT_TASK_CONTRACT_SHA256 &&
    contract.schemaRef === `maister:agent_task@${contract.sha256}` &&
    contract.sha256 ===
      agentTaskContractDigest(contract.schema, contract.promptAppendix)
  );
}

export function parseAgentTaskResult(value: unknown): AgentTaskResultV1 | null {
  const parsed = agentTaskResultV1Schema.safeParse(value);

  return parsed.success ? parsed.data : null;
}

/**
 * Only a valid `agent_task` result with `outcome === "complete"` satisfies
 * completion/promotion prerequisites. `partial` and `blocked` remain readable
 * in Review and recoverable, never completable.
 */
export function isAgentTaskResultCompletable(value: unknown): boolean {
  const parsed = parseAgentTaskResult(value);

  return parsed?.outcome === "complete";
}
