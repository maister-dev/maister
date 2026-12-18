import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Provider } from "@/lib/repo-source";
import type { PrStateReadResult } from "@/lib/runs/pr-adapter";
import { providerSourceForPublication } from "../../../runtime/ci-provider";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { isProviderThrottleResponse } from "../../../runtime/pull-request-state";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { normalizePublicationOrigin } from "../../../runtime/workspace-publication";

import { observeBoundPublication } from "@/lib/execution-host/project-checks";
import {
  projects,
  runs,
  runPublications,
  runWaits,
  executionHosts,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getPrState } from "@/lib/runs/pr-adapter";
import { evaluateCiObservation } from "@/lib/waits/ci-evidence";
import {
  readProviderCi,
  readProviderPublicationHead,
} from "@/lib/waits/ci-provider";
import { readTrustedWaitDelivery } from "@/lib/waits/facts";
import { waitConditionSchema } from "@/lib/waits/manifest";
import { recordPublicationObservation } from "@/lib/waits/publication-observations";

const log = pino({
  name: "wait-provider-scan",
  level: process.env.LOG_LEVEL ?? "info",
});

export { providerSourceForPublication };

function publicationPrOutcome(
  observed: Extract<PrStateReadResult, { kind: "state" }>,
  publication: { sourceHead: string; baseRef: string },
): "pending" | "stale" | "merged" | "closed" | "conflict" {
  if (observed.headSha !== publication.sourceHead) return "stale";
  if (!observed.baseRef) return "pending";
  if (observed.baseRef !== publication.baseRef) return "stale";
  if (observed.state !== "open") return observed.state;

  return observed.hasConflicts ? "conflict" : "pending";
}

export const DEFAULT_WAIT_SCAN_CANDIDATES = 5;

export async function scanWaitPublications(input: {
  db: Db;
  projectId: string;
  provider: Provider;
  remoteUrl: string;
  deadline: number;
  limit?: number;
  readPr?: typeof getPrState;
  fetchPage?: typeof fetch;
}): Promise<{ waitCandidates: number; rateLimited: boolean }> {
  const {
    db,
    provider,
    remoteUrl,
    limit = DEFAULT_WAIT_SCAN_CANDIDATES,
  } = input;

  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    limit > DEFAULT_WAIT_SCAN_CANDIDATES
  )
    throw new MaisterError("CONFIG", "Invalid publication wait scan budget");
  let waitCandidates = 0;
  let rateLimited = false;

  if (limit === 0) return { waitCandidates, rateLimited };
  const readPr: typeof getPrState = async (args) => {
    const result = await (input.readPr ?? getPrState)(args);

    if (result.kind === "skip" && result.rateLimited) rateLimited = true;

    return result;
  };
  const candidates = await db
    .select({
      wait: runWaits,
      publication: runPublications,
      hostId: executionHosts.id,
      hostKind: executionHosts.kind,
      projectSourceKind: projects.sourceKind,
      projectRepoPath: projects.repoPath,
    })
    .from(runWaits)
    .innerJoin(projects, eq(projects.id, runWaits.projectId))
    .innerJoin(runPublications, eq(runPublications.id, runWaits.publicationId))
    .innerJoin(runs, eq(runs.id, runWaits.runId))
    .innerJoin(workspaces, eq(workspaces.id, runPublications.workspaceId))
    .leftJoin(executionHosts, eq(executionHosts.id, workspaces.executionHostId))
    .where(
      and(
        eq(runWaits.projectId, input.projectId),
        eq(runPublications.phase, "observed"),
        inArray(runWaits.state, ["open", "resolved"]),
        inArray(runs.status, ["Waiting", "Pending", "Running", "Review"]),
        sql`NOT EXISTS (SELECT 1 FROM run_publications newer WHERE newer.run_id=${runPublications.runId} AND newer.generation>${runPublications.generation} AND newer.phase='observed')`,
      ),
    )
    .orderBy(
      sql`${runWaits.providerScannedAt} ASC NULLS FIRST`,
      asc(runWaits.id),
    )
    .limit(limit);

  for (const {
    wait,
    publication,
    hostId,
    hostKind,
    projectSourceKind,
    projectRepoPath,
  } of candidates) {
    if (rateLimited || Date.now() >= input.deadline) break;
    waitCandidates++;
    const pages = new AbortController();
    const fetchPage: typeof fetch = async (url, options) => {
      pages.signal.throwIfAborted();
      const response = await (input.fetchPage ?? fetch)(url, {
        ...options,
        signal: options?.signal
          ? AbortSignal.any([options.signal, pages.signal])
          : pages.signal,
      });

      if (isProviderThrottleResponse(response)) {
        rateLimited = true;
        // GitHub check runs and commit statuses can be paging concurrently.
        pages.abort();
      }

      return response;
    };
    let verifiedAt: Date | null = null;

    try {
      if (normalizePublicationOrigin(remoteUrl) !== publication.repoIdentity)
        continue;
      const scope = { publicationId: publication.id, waitId: wait.id };
      const { timeoutSeconds: _timeout, ...parameters } =
        wait.condition.parameters;
      const condition = waitConditionSchema.parse({
        kind: wait.conditionKind,
        ...parameters,
      });

      const isRemoteProject =
        projectSourceKind === "remote" || projectRepoPath === null;
      if (
        hostKind === "outbound" &&
        hostId &&
        (condition.kind === "ci" || condition.kind === "pr")
      ) {
        const delivery =
          condition.kind === "ci" &&
          condition.transport === "push" &&
          wait.state === "open"
            ? await readTrustedWaitDelivery(db, wait)
            : null;
        const remote = await observeBoundPublication(
          db,
          hostId,
          wait.id,
          publication.id,
          input.deadline,
        );
        if (remote.rateLimited) {
          rateLimited = true;
          continue;
        }
        const { facts, eventId, generation } = remote;
        const { headSha, pr } = facts;
        const proof = { eventId, publicationGeneration: generation };
        if (condition.kind === "ci") {
          const issuer =
            condition.transport === "push"
              ? condition.provider_issuer
              : condition.issuer;
          await recordPublicationObservation(db, {
            ...scope,
            kind: "ref",
            headSha,
            fact: {
              ...proof,
              ...(delivery ? { deliveryId: delivery.sourceId } : {}),
            },
          });
          if (
            remote.query === "ci" &&
            issuer &&
            headSha === publication.sourceHead
          )
            await recordPublicationObservation(db, {
              ...scope,
              kind: "ci",
              headSha,
              fact: {
                ...proof,
                issuer,
                requiredChecks: condition.checks,
                attempts: facts.attempts,
                checks: facts.nonPassingChecks,
                outcome: facts.outcome,
              },
            });
        } else if (pr && publication.prNumber) {
          await recordPublicationObservation(db, {
            ...scope,
            kind: "pr",
            headSha,
            fact: {
              ...proof,
              outcome: publicationPrOutcome(pr, publication),
              prNumber: publication.prNumber,
              baseRef: pr.baseRef,
              mergedAt: pr.mergedAt,
              mergeCommitSha: pr.mergeCommitSha,
            },
          });
        } else continue;
        verifiedAt = new Date();
        continue;
      }

      if (isRemoteProject) continue;
      const source = providerSourceForPublication(provider, publication);

      if (condition.kind === "ci") {

        if (!source) continue;
        const observeHead = async (): Promise<string> => {
          try {
            return await readProviderPublicationHead(source, fetchPage);
          } catch (error) {
            if (
              !isMaisterError(error) ||
              error.details?.status !== 404 ||
              !publication.prNumber ||
              wait.resumeState !== "applied"
            )
              throw error;
            const pr = await readPr({
              provider,
              remoteUrl,
              prNumber: publication.prNumber,
            });

            if (
              pr.kind !== "state" ||
              pr.state !== "merged" ||
              pr.headSha !== publication.sourceHead ||
              pr.baseRef !== publication.baseRef ||
              !pr.mergeCommitSha ||
              !GIT_OBJECT_ID.test(pr.mergeCommitSha)
            )
              throw error;

            return pr.headSha;
          }
        };
        const push = condition.transport === "push";
        const delivery =
          push && wait.state === "open"
            ? await readTrustedWaitDelivery(db, wait)
            : null;
        const refFact: Record<string, string> = delivery
          ? { deliveryId: delivery.sourceId }
          : {};
        const initialHead = await observeHead();
        const providerIssuer = push
          ? condition.provider_issuer
          : condition.issuer;

        // Push delivery can enter the graph even when provider check access fails.
        if (push)
          await recordPublicationObservation(db, {
            ...scope,
            kind: "ref",
            headSha: initialHead,
            fact: refFact,
          });
        const ci =
          initialHead === publication.sourceHead && providerIssuer
            ? evaluateCiObservation(
                {
                  headSha: publication.sourceHead,
                  ref: publication.headRef,
                  claimedAt: publication.createdAt.getTime(),
                  issuer: providerIssuer,
                  checks: condition.checks,
                },
                await readProviderCi(source, fetchPage),
              )
            : null;
        const headSha = ci ? await observeHead() : initialHead;

        if (!push || headSha !== initialHead)
          await recordPublicationObservation(db, {
            ...scope,
            kind: "ref",
            headSha,
            fact: refFact,
          });
        if (providerIssuer && headSha === publication.sourceHead)
          await recordPublicationObservation(db, {
            ...scope,
            kind: "ci",
            headSha,
            fact: {
              outcome: ci?.outcome ?? "pending",
              attempts: ci?.attempts ?? [],
              checks: [...(ci?.nonPassingChecks ?? [])],
              requiredChecks: condition.checks,
              issuer: providerIssuer,
            },
          });
        verifiedAt = new Date();
      } else if (condition.kind === "pr" && publication.prNumber) {
        const observed = await readPr({
          provider,
          remoteUrl,
          prNumber: publication.prNumber,
        });

        if (observed.kind !== "state" || !observed.headSha) continue;

        await recordPublicationObservation(db, {
          ...scope,
          kind: "pr",
          headSha: observed.headSha,
          fact: {
            outcome: publicationPrOutcome(observed, publication),
            prNumber: publication.prNumber,
            baseRef: observed.baseRef,
            mergedAt: observed.mergedAt,
            mergeCommitSha: observed.mergeCommitSha,
          },
        });
        verifiedAt = new Date();
      }
    } catch (error: unknown) {
      log.warn(
        {
          waitId: wait.id,
          publicationId: publication.id,
          errorType: error instanceof Error ? error.name : typeof error,
        },
        "provider wait observation deferred",
      );
    } finally {
      pages.abort();
      await db
        .update(runWaits)
        .set({ providerScannedAt: new Date(), providerVerifiedAt: verifiedAt })
        .where(eq(runWaits.id, wait.id));
    }
  }

  return { waitCandidates, rateLimited };
}
