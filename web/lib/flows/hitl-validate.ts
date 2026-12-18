import "server-only";

import { MaisterError } from "@/lib/errors";
import {
  consensusDraftForDecision,
  decodeConsensusResolutionSchema,
  isConsensusDraftPickable,
  isConsensusResolutionKind,
} from "@/lib/flows/consensus-resolution";
import {
  isPlainObject,
  validateStructuredOutput,
} from "@/lib/flows/output-schema";
import {
  structuredAskDeclaration,
  validateStructuredAskResponse,
} from "@/lib/structured-ask";

// Legacy HITL forms and node results share their original FormSchema grammar.
export function validateHitlResponse(
  response: unknown,
  schema: unknown,
): { ok: true } | { ok: false; message: string } {
  const declaration = structuredAskDeclaration(schema);

  if (declaration !== undefined)
    return validateStructuredAskResponse(declaration, response);

  return validateStructuredOutput(response, schema);
}

export function assertHitlResponse(response: unknown, schema: unknown): void {
  const result = validateHitlResponse(response, schema);

  if (!result.ok) {
    throw new MaisterError("NEEDS_INPUT", result.message);
  }
}

// --- M11a: graph review-decision validation (ADR-028 / Phase 5) ------------
// A graph `human_review` HITL stores `{ review: true, allowedDecisions,
// transitions, reworkTargets, workspacePolicies }` (server-state derived from
// the pinned manifest at creation). The reviewer's decision rides INSIDE the
// `response` payload and is validated against that allow-list — never trusted
// from the body — BEFORE any state mutation.

type ReviewSchemaLike = {
  review?: boolean;
  allowedDecisions?: string[];
  transitions?: Record<string, string>;
  reworkTargets?: string[];
  workspacePolicies?: string[];
  // ADR-072: server-state loop fields stamped by the runner at gate creation.
  // maxLoops = the node's rework bound (null when no rework declared);
  // gateAttempt = the 1-based visit number of this gate.
  maxLoops?: number | null;
  gateAttempt?: number;
};

import type { SessionPolicy } from "@/lib/config.schema";

export type ResolvedReviewDecision = {
  decision: string;
  // Set only when the decision routes to a rework target.
  workspacePolicy?: string;
  reworkTarget?: string;
  // ADR-247: optional per-rework session policy and preview confirmation digest.
  sessionPolicy?: SessionPolicy;
  confirmationFingerprint?: string;
  // M17 ADR-054: responder self-reported confidence in [0,1].
  confidence?: number;
};

/**
 * M17 ADR-054: resolve the raw confidence value from the response body.
 * undefined → undefined (absent is valid).
 * finite number in [0,1] → that number.
 * anything else → throws NEEDS_INPUT.
 */
export function resolveConfidence(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;

  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new MaisterError(
      "NEEDS_INPUT",
      "confidence must be a number in [0,1]",
    );
  }
  if (raw < 0 || raw > 1) {
    throw new MaisterError(
      "NEEDS_INPUT",
      "confidence must be a number in [0,1]",
    );
  }

  return raw;
}

export function isReviewSchema(schema: unknown): boolean {
  return isPlainObject(schema) && (schema as ReviewSchemaLike).review === true;
}

export type ResolvedConsensusDecision = {
  decision: string;
  response: {
    decision: string;
    resolution?: string;
  };
};

export function isConsensusResolutionSchema(schema: unknown): boolean {
  return isConsensusResolutionKind(schema);
}

export function validateConsensusDecision(
  response: unknown,
  schema: unknown,
): ({ ok: true } & ResolvedConsensusDecision) | { ok: false; message: string } {
  const decoded = decodeConsensusResolutionSchema(schema);

  if (!decoded) {
    return {
      ok: false,
      message: "consensus hitl schema is missing or malformed",
    };
  }
  if (!isPlainObject(response)) {
    return { ok: false, message: "response must be a JSON object" };
  }

  const allowed = decoded.allowedDecisions;
  const decision = response.decision;

  if (typeof decision !== "string" || !allowed.includes(decision)) {
    return {
      ok: false,
      message: `decision must be one of [${allowed.join(", ")}]`,
    };
  }

  if (decision.startsWith("pick-draft-")) {
    // The same decoder the inbox card uses, so a slot the card disables is
    // exactly a slot this refuses — legacy positional choices included.
    const selected = consensusDraftForDecision(decoded, decision);

    if (selected && !isConsensusDraftPickable(selected)) {
      return { ok: false, message: "draft is unavailable" };
    }
  }

  if (decision === "provide-resolution") {
    const resolution = response.resolution;

    if (typeof resolution !== "string" || resolution.trim().length === 0) {
      return {
        ok: false,
        message: "provide-resolution requires a non-empty resolution",
      };
    }
    if (resolution.length > 32_000) {
      return {
        ok: false,
        message: "resolution must be at most 32000 characters",
      };
    }

    return {
      ok: true,
      decision,
      response: { decision, resolution },
    };
  }

  return { ok: true, decision, response: { decision } };
}

export function assertConsensusDecision(
  response: unknown,
  schema: unknown,
): ResolvedConsensusDecision {
  const result = validateConsensusDecision(response, schema);

  if (!result.ok) {
    throw new MaisterError("NEEDS_INPUT", result.message);
  }

  return {
    decision: result.decision,
    response: result.response,
  };
}

export function validateReviewDecision(
  response: unknown,
  schema: unknown,
  rawConfidence?: unknown,
): ({ ok: true } & ResolvedReviewDecision) | { ok: false; message: string } {
  if (!isPlainObject(schema)) {
    return { ok: false, message: "review hitl schema is missing or malformed" };
  }
  if (!isPlainObject(response)) {
    return { ok: false, message: "response must be a JSON object" };
  }

  const s = schema as ReviewSchemaLike;
  const allowed = s.allowedDecisions ?? [];
  const decision = response.decision;

  if (typeof decision !== "string" || !allowed.includes(decision)) {
    return {
      ok: false,
      message: `decision must be one of [${allowed.join(", ")}]`,
    };
  }

  const transitions = s.transitions ?? {};

  if (!Object.hasOwn(transitions, decision)) {
    return {
      ok: false,
      message: `decision "${decision}" has no declared transition`,
    };
  }

  // M17 ADR-054: confidence may arrive as a field inside the response object
  // (graph review path) or as a separate rawConfidence argument (service layer).
  // Prefer the explicit argument; fall back to response.confidence.
  const confidenceRaw =
    rawConfidence !== undefined ? rawConfidence : response.confidence;
  let confidence: number | undefined;

  try {
    confidence = resolveConfidence(confidenceRaw);
  } catch {
    return { ok: false, message: "confidence must be a number in [0,1]" };
  }

  const target = transitions[decision];
  const isRework = (s.reworkTargets ?? []).includes(target);

  if (!isRework) {
    return { ok: true, decision, confidence };
  }

  // ADR-072 loop exhaustion: total allowed gate visits = maxLoops + 1, so a
  // rework at gateAttempt > maxLoops would start a visit beyond the bound.
  // Fires only when the stored schema carries BOTH server-stamped fields —
  // pre-ADR-072 rows lack them and a no-rework node stamps maxLoops null, so
  // the rule stays off there (the engine CONFIG throw remains the backstop).
  // Non-rework decisions never reach this check.
  if (
    typeof s.maxLoops === "number" &&
    typeof s.gateAttempt === "number" &&
    s.gateAttempt > s.maxLoops
  ) {
    return {
      ok: false,
      message: `rework loop exhausted at gate visit ${s.gateAttempt} (rework.maxLoops = ${s.maxLoops}, total allowed visits = ${s.maxLoops + 1}); choose a non-rework decision`,
    };
  }

  const rawSessionPolicy = response.sessionPolicy;
  let sessionPolicy: SessionPolicy | undefined;

  if (rawSessionPolicy !== undefined) {
    if (rawSessionPolicy !== "resume" && rawSessionPolicy !== "new_session") {
      return {
        ok: false,
        message: "sessionPolicy must be one of [resume, new_session]",
      };
    }
    sessionPolicy = rawSessionPolicy;
  }

  const rawConfirmationFp = response.confirmationFingerprint;
  let confirmationFingerprint: string | undefined;

  if (rawConfirmationFp !== undefined) {
    if (
      typeof rawConfirmationFp !== "string" ||
      !/^[a-f0-9]{64}$/.test(rawConfirmationFp)
    ) {
      return {
        ok: false,
        message:
          "confirmationFingerprint must be a 64-character lowercase hex SHA-256 digest",
      };
    }
    confirmationFingerprint = rawConfirmationFp;
  }

  // Rework decision: a submitted workspacePolicy must be allowed; an omitted
  // policy defaults to the first declared (typically `keep`).
  const policies = s.workspacePolicies ?? [];
  const submitted = response.workspacePolicy;

  if (submitted !== undefined) {
    if (typeof submitted !== "string" || !policies.includes(submitted)) {
      return {
        ok: false,
        message: `workspacePolicy must be one of [${policies.join(", ")}]`,
      };
    }

    return {
      ok: true,
      decision,
      workspacePolicy: submitted,
      reworkTarget: target,
      ...(sessionPolicy ? { sessionPolicy } : {}),
      ...(confirmationFingerprint ? { confirmationFingerprint } : {}),
      confidence,
    };
  }

  return {
    ok: true,
    decision,
    workspacePolicy: policies[0] ?? "keep",
    reworkTarget: target,
    ...(sessionPolicy ? { sessionPolicy } : {}),
    ...(confirmationFingerprint ? { confirmationFingerprint } : {}),
    confidence,
  };
}

export function assertReviewDecision(
  response: unknown,
  schema: unknown,
  rawConfidence?: unknown,
): ResolvedReviewDecision {
  const result = validateReviewDecision(response, schema, rawConfidence);

  if (!result.ok) {
    throw new MaisterError("NEEDS_INPUT", result.message);
  }

  return {
    decision: result.decision,
    workspacePolicy: result.workspacePolicy,
    reworkTarget: result.reworkTarget,
    ...(result.sessionPolicy ? { sessionPolicy: result.sessionPolicy } : {}),
    ...(result.confirmationFingerprint
      ? { confirmationFingerprint: result.confirmationFingerprint }
      : {}),
    confidence: result.confidence,
  };
}
