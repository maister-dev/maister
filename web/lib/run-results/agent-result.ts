import type { RawNodeOutputPayload } from "@/lib/flows/graph/cli-output-path";
import type {
  RunResultContract,
  RunResultInvalidReason,
} from "@/lib/run-results/types";
import type { OperationalValidationDiagnostic } from "@/lib/run-results/operational-types";

import { extractSentinelBlockWithCount } from "@/lib/flows/graph/node-output";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { OPERATIONAL_EVIDENCE_CONTRACT } from "@/lib/agents/kind";
import { validateResultValue } from "@/lib/run-results/validate";
import {
  operationalResultSchema,
  operationalValidationDiagnostics,
} from "@/lib/run-results/operational-schema";
import {
  agentTaskResultV1Schema,
  hasSupportedAgentTaskDigest,
} from "@/lib/run-results/agent-task-schema";

// ADR-165 (T5.4 / D10): the agent-run publish decision, as a PURE function.
//
// It is separated from `finalizeAgentRun` so the D10 table can be table-tested
// directly, and so the finalizer's transaction body reads as one branch on a
// decided outcome rather than a nested parse/validate/classify block wedged
// between a CAS and an emit.

export type AgentResultDecision =
  /** No contract, or an outcome that never publishes. */
  | { kind: "none" }
  /** An OPTIONAL contract with nothing emitted — settle normally. */
  | { kind: "absent" }
  | { kind: "valid"; value: Record<string, unknown>; valueBytes: number }
  | {
      kind: "invalid";
      reason: RunResultInvalidReason;
      message: string;
      validationDiagnostics?: OperationalValidationDiagnostic[];
    };

function validationDiagnostics(
  contract: RunResultContract,
  reason: RunResultInvalidReason,
  value?: unknown,
): { validationDiagnostics?: OperationalValidationDiagnostic[] } {
  if (contract.kind !== "agent_operational") return {};
  if (reason === "schema_mismatch") {
    const parsed = operationalResultSchema(contract.contractName).safeParse(
      value,
      {
        reportInput: true,
      },
    );

    if (!parsed.success)
      return {
        validationDiagnostics: operationalValidationDiagnostics(
          parsed.error.issues,
        ),
      };
  }

  return {
    validationDiagnostics: [
      {
        code:
          reason === "result_missing" ||
          reason === "malformed_json" ||
          reason === "oversize"
            ? reason
            : "invalid_structure",
        path: "$",
      },
    ],
  };
}

export function decideAgentResult(args: {
  contract: RunResultContract;
  finalText: string | undefined;
  /** Overridable for tests; defaults to the instance cap. */
  maxBytes?: number;
}): AgentResultDecision {
  const extracted = extractSentinelBlockWithCount(
    args.finalText ?? "",
    // The sentinel extractor takes the SAME cap the flow-node path uses: a
    // block whose closing fence fell past the capture ceiling is not a block,
    // and reads as absent rather than as a truncated parse.
    args.maxBytes ?? nodeOutputMaxBytes(),
  );

  return decideAgentResultFromOutput({
    ...args,
    output: extracted.payload,
    blockCount: extracted.blockCount,
  });
}

/** Apply the same public contract to a fully consumed original output stream. */
export function decideAgentResultFromOutput(args: {
  contract: RunResultContract;
  output: RawNodeOutputPayload;
  blockCount?: number;
  maxBytes?: number;
}): AgentResultDecision {
  const block = args.output;

  if (block.kind === "absent") {
    // `required` excuses ABSENCE only — and an agent contract is always
    // required, because the delegation explicitly asked for a profile.
    return args.contract.required
      ? {
          kind: "invalid",
          reason: "result_missing",
          ...validationDiagnostics(args.contract, "result_missing"),
          message:
            "the agent finished without emitting a ```json maister:output block, but its delegation requires a public result",
        }
      : { kind: "absent" };
  }

  if (block.kind === "invalid") {
    // The extractor already applied the byte cap and the JSON parse; classify
    // by the same vocabulary the flow path uses.
    const reason = block.reason.includes("exceeds")
      ? "oversize"
      : "malformed_json";

    return {
      kind: "invalid",
      reason,
      message: block.reason,
      ...validationDiagnostics(args.contract, reason),
    };
  }

  if (
    args.contract.kind === "agent_task" &&
    args.blockCount !== undefined &&
    args.blockCount > 1
  ) {
    return {
      kind: "invalid",
      reason: "malformed_json",
      message:
        "multiple maister:output blocks emitted; standalone agent_task requires exactly one bounded block",
    };
  }

  const verdict = validateResultValue({
    raw: JSON.stringify(block.value),
    schema: args.contract.schema,
    nativeContract:
      args.contract.kind === "agent_operational" ||
      args.contract.kind === "agent_task"
        ? undefined
        : args.contract.nativeContract,
    maxBytes: args.maxBytes ?? nodeOutputMaxBytes(),
    label: "public result",
  });

  if (!verdict.ok) {
    return {
      kind: "invalid",
      reason: verdict.reason,
      message: verdict.message,
      ...validationDiagnostics(args.contract, verdict.reason, block.value),
    };
  }

  if (args.contract.kind === "agent_task") {
    if (!hasSupportedAgentTaskDigest(args.contract)) {
      return {
        kind: "invalid",
        reason: "schema_mismatch",
        message: "standalone agent_task contract digest is missing or unsupported",
      };
    }

    const parsed = agentTaskResultV1Schema.safeParse(verdict.value);

    if (!parsed.success) {
      return {
        kind: "invalid",
        reason: "schema_mismatch",
        message: `standalone agent_task result violates contract v1: ${parsed.error.issues
          .slice(0, 8)
          .map((issue) => `${JSON.stringify(issue.path)} (${issue.message})`)
          .join(", ")}`,
      };
    }

    return {
      kind: "valid",
      value: parsed.data,
      valueBytes: verdict.valueBytes,
    };
  }

  if (args.contract.kind === "agent_operational") {
    const expectedVersion =
      args.contract.contractName === OPERATIONAL_EVIDENCE_CONTRACT ? 2 : 1;
    const operational = operationalResultSchema(
      args.contract.contractName,
    ).safeParse(verdict.value, {
      reportInput: true,
    });

    if (
      args.contract.semanticVersion !== expectedVersion ||
      !operational.success
    )
      return {
        kind: "invalid",
        reason: "schema_mismatch",
        validationDiagnostics:
          args.contract.semanticVersion !== expectedVersion
            ? [{ code: "unsupported_version", path: "schemaVersion" }]
            : !operational.success
              ? operationalValidationDiagnostics(operational.error.issues)
              : [],
        message: operational.success
          ? "unsupported operational semantic version"
          : "operational result violates its versioned completion contract",
      };
  }

  return {
    kind: "valid",
    value: verdict.value,
    valueBytes: verdict.valueBytes,
  };
}
