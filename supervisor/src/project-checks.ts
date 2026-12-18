import type { Logger } from "pino";
import type { HostState } from "./host-state";
import type {
  ProjectChecks,
  ProjectObservation,
} from "../../runtime/project-checks";

import { evaluateCiObservation } from "../../runtime/ci-evidence";
import {
  providerSourceForPublication,
  readProviderCi,
  readProviderPublicationHead,
} from "../../runtime/ci-provider";
import { isMaisterError } from "../../runtime/maister-error";
import { projectObservation } from "../../runtime/project-checks";
import {
  getPrState,
  isProviderThrottleResponse,
} from "../../runtime/pull-request-state";
import { detectProvider } from "../../runtime/repository-url";
import { normalizePublicationOrigin } from "../../runtime/workspace-publication";
import { SupervisorError } from "./types";

function boundLocator(state: HostState, input: ProjectChecks): string {
  const source = state.boundRepository(
    input.projectId,
    input.grantRevision,
    input.sourceRevision,
  );
  const remaining = Date.parse(input.deadline) - Date.now();
  if (
    input.storeId !== state.storeId ||
    !source ||
    normalizePublicationOrigin(source) !== input.repoIdentity ||
    remaining <= 0 ||
    remaining > 60_000
  )
    throw new SupervisorError(
      "PRECONDITION",
      "The publication read no longer owns its project binding",
    );
  return source;
}

export async function observeProjectChecks(
  state: HostState,
  input: ProjectChecks,
  logger: Pick<Logger, "debug" | "warn">,
): Promise<ProjectObservation> {
  const remoteUrl = boundLocator(state, input);
  const provider = detectProvider(remoteUrl);
  const signal = AbortSignal.timeout(
    Math.min(30_000, Math.max(1, Date.parse(input.deadline) - Date.now())),
  );
  const verify = () => {
    if (signal.aborted || boundLocator(state, input) !== remoteUrl)
      throw new SupervisorError(
        "PRECONDITION",
        "The provider read expired or the project source changed",
      );
  };
  const readPr = async () => {
    if (!input.prNumber)
      throw new SupervisorError(
        "PRECONDITION",
        "Publication has no pull request",
      );
    verify();
    const current = await getPrState(
      { provider, remoteUrl, prNumber: input.prNumber, signal },
      logger,
    );
    if (current.kind === "skip" && current.rateLimited)
      throw new ProviderRateLimited();
    if (current.kind === "skip" && current.transient)
      throw new ProviderUnavailable(
        "The provider pull request observation is temporarily unavailable",
      );
    if (
      current.kind !== "state" ||
      !current.headSha ||
      !current.baseRef ||
      current.baseRef !== input.baseRef
    )
      throw new SupervisorError(
        "PRECONDITION",
        "The provider could not verify the published pull request",
      );
    return { ...current, headSha: current.headSha, baseRef: current.baseRef };
  };
  if (input.query === "pr") {
    const pr = await readPr();
    verify();
    return projectObservation(input, {
      headSha: pr.headSha,
      outcome: "pending",
      attempts: [],
      nonPassingChecks: [],
      pr,
    });
  }
  const source = providerSourceForPublication(provider, {
    repoIdentity: input.repoIdentity,
    headRef: input.ref,
    sourceHead: input.commit,
  });
  if (!source)
    throw new SupervisorError(
      "PRECONDITION",
      "The provider cannot verify this publication",
    );
  const fetchPage: typeof fetch = async (url, options) => {
    verify();
    const response = await fetch(url, {
      ...options,
      signal: options?.signal
        ? AbortSignal.any([options.signal, signal])
        : signal,
    });
    if (isProviderThrottleResponse(response)) {
      await response.body?.cancel();
      throw new ProviderRateLimited();
    }
    return response;
  };
  const observe = async () => {
    try {
      return await readProviderPublicationHead(source, fetchPage);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.details?.status !== 404 ||
        !input.prNumber
      )
        throw error;
      const pr = await readPr();
      if (
        pr.state !== "merged" ||
        !pr.mergeCommitSha ||
        pr.headSha !== input.commit
      )
        throw error;
      return pr.headSha;
    }
  };
  const head = await observe();
  const ci =
    input.query === "ci" && head === input.commit
      ? evaluateCiObservation(
          {
            headSha: head,
            ref: input.ref,
            claimedAt: Date.parse(input.claimedAt),
            issuer: input.issuer,
            checks: input.checks,
          },
          await readProviderCi(source, fetchPage),
        )
      : null;
  const headSha = ci ? await observe() : head;
  verify();
  const current = headSha === head ? ci : null;
  return projectObservation(input, {
    headSha,
    outcome: current?.outcome ?? "pending",
    attempts: current?.attempts ?? [],
    nonPassingChecks: [...(current?.nonPassingChecks ?? [])],
    pr: null,
  });
}

export class ProviderRateLimited extends Error {}
export class ProviderUnavailable extends Error {}
