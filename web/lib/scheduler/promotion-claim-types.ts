import "server-only";

import type { ConversationClaim } from "@/lib/agent-conversations/admission";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type {
  C2CandidateRow,
  C2ClaimGuard,
} from "@/lib/scheduler/c2-eligibility";
import type { ClaimedScratchIdleResume } from "@/lib/scratch-runs/idle-resume";
import type { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";

export type ClaimedTaskLaunchIntent = NonNullable<
  Awaited<ReturnType<typeof claimTaskLaunchIntent>>
>;

export type RevokedAgentResume = {
  runId: string;
  reason: string;
  hostId: string;
};

export type PromotionDecision =
  | { kind: "conversation_preparation" }
  | { kind: "conversation"; id: string }
  | { kind: "task_intent"; claim: ClaimedTaskLaunchIntent }
  | { kind: "task_bound"; intentId: string }
  | { kind: "scratch_create"; id: string; leaseToken: string }
  | {
      kind: "run";
      id: string;
      isResume: boolean;
      isAgent: boolean;
      isScratchResume: false;
    }
  | {
      kind: "run";
      id: string;
      isResume: true;
      isAgent: false;
      isScratchResume: true;
      scratchClaim: ClaimedScratchIdleResume;
    }
  | { kind: "c2"; candidate: C2CandidateRow; claimGuard: C2ClaimGuard };

export type ConversationPreflight = {
  kind: "preflight_conversation";
  runIds: string[];
};

export type ConversationPreflightState = Readonly<{
  claims: ReadonlyMap<string, ConversationClaim>;
  excluded: ReadonlySet<string>;
  allowPreflight: boolean;
}>;

export type C3ClaimOutcome =
  | PromotionDecision
  | { kind: "permanent_revocation"; revoked: RevokedAgentResume }
  | null;

export type ClaimC1RunArgs = {
  tx: ExecutionDbTransaction;
  runId: string;
  runKind: string;
  isAgent: boolean;
  conversation?: ConversationClaim;
  now: Date;
  waitId: string | null;
  projectId: string | null;
  resumeStartedAt: Date | null;
};

export type ClaimC1RunFn = (
  args: ClaimC1RunArgs,
) => Promise<PromotionDecision | null>;
