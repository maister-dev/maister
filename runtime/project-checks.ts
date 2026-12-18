import { Buffer } from "node:buffer";
import { z } from "zod";

import { issuedAfterClaim } from "./ci-evidence.ts";
import { canonicalCommandJson } from "./command-json.ts";
import { branchNameViolation } from "./git-branch.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";
import { workspaceEvidenceDigest } from "./workspace-prepare.ts";
import { PUBLICATION_REPO_IDENTITY } from "./workspace-publication.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const sha = z.string().regex(GIT_OBJECT_ID);
const ref = z
  .string()
  .startsWith("refs/heads/")
  .refine((value) => !branchNameViolation(value.slice(11)));
const label = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const keys = {
  operationId: z.guid(),
  hostId: id,
  storeId: id,
  authorityDigest: digest,
  projectId: id,
  grantRevision: z.string().regex(/^[1-9]\d{0,18}$/u),
  sourceRevision: z.string().regex(/^(0|[1-9]\d{0,18})$/u),
  publicationId: digest,
  waitId: digest,
  claimedAt: z.iso.datetime(),
  publicationGeneration: z.int().positive(),
  repoIdentity: z.string().max(512).regex(PUBLICATION_REPO_IDENTITY),
  commit: sha,
  ref,
  baseRef: ref,
  prNumber: z.int().positive().nullable(),
  issuer: id,
  query: z.enum(["ci", "pr", "ref"]),
};
const selector = z
  .strictObject({
    ...keys,
    deadline: z.iso.datetime(),
    checks: z.array(label).max(32),
  })
  .refine(
    (value) =>
      new Set(value.checks).size === value.checks.length &&
      (value.query === "ci") === value.checks.length > 0 &&
      (value.query !== "pr" || value.prNumber !== null),
  );
const command = selector.safeExtend({
  requestDigest: digest,
  checksDigest: digest,
});
export type ProjectChecks = z.infer<typeof command>;

export function createProjectChecks(
  input: z.infer<typeof selector>,
): ProjectChecks {
  const scope = selector.parse(input);
  const checksDigest = workspaceEvidenceDigest([
    scope.query,
    scope.issuer,
    scope.checks,
  ]);
  return {
    ...scope,
    checksDigest,
    requestDigest: workspaceEvidenceDigest({ ...scope, checksDigest }),
  };
}

export function readProjectChecks(input: unknown): ProjectChecks {
  const { requestDigest, checksDigest, ...scope } = command.parse(input);
  const expected = createProjectChecks(scope);
  if (
    expected.requestDigest !== requestDigest ||
    expected.checksDigest !== checksDigest
  )
    throw new Error("Invalid project checks digest");
  return expected;
}

const facts = z.strictObject({
  headSha: sha,
  outcome: z.enum(["pending", "success", "failure", "cancelled"]),
  attempts: z
    .array(
      z.strictObject({
        name: label,
        id: z.string().regex(/^[1-9]\d{0,18}$/u),
        issuedAt: z.iso.datetime(),
      }),
    )
    .max(32),
  nonPassingChecks: z.array(label).max(32),
  pr: z
    .strictObject({
      kind: z.literal("state"),
      state: z.enum(["open", "merged", "closed"]),
      mergedAt: z.iso.datetime({ offset: true }).max(64).nullable(),
      mergeCommitSha: sha.nullable(),
      hasConflicts: z.boolean().nullable(),
      headSha: sha,
      baseRef: ref,
    })
    .nullable(),
});
const observed = z.strictObject({
  ...keys,
  requestDigest: digest,
  checksDigest: digest,
  eventId: digest,
  facts,
  proof: z.strictObject({
    objectId: z.guid(),
    sha256: digest,
    byteLength: z.int().positive().max(65536),
  }),
});
export type ProjectObservation = z.infer<typeof observed>;

function providerEventId(
  scope: Omit<ProjectObservation, "facts" | "proof" | "eventId">,
  sha256: string,
): string {
  const {
    operationId: _operationId,
    requestDigest: _requestDigest,
    ...stable
  } = scope;
  return workspaceEvidenceDigest({ ...stable, sha256 });
}

/** Inline bounded provider facts are sealed against the complete scoped read. */
export function projectObservation(
  request: ProjectChecks,
  value: z.infer<typeof facts>,
): ProjectObservation {
  const { deadline: _deadline, checks, ...scope } = request;
  const body = facts.parse(value);
  const attested = new Set(body.attempts.map(({ name }) => name));
  if (
    (request.query === "pr") !== !!body.pr ||
    (body.pr &&
      (body.pr.headSha !== body.headSha ||
        body.pr.baseRef !== request.baseRef ||
        (body.pr.state === "merged" && !body.pr.mergeCommitSha))) ||
    (body.outcome !== "pending" &&
      (request.query !== "ci" || body.headSha !== request.commit)) ||
    (body.outcome === "pending" &&
      (attested.size || body.nonPassingChecks.length)) ||
    (body.outcome === "success" &&
      (body.nonPassingChecks.length || checks.length !== attested.size)) ||
    ((body.outcome === "failure" || body.outcome === "cancelled") &&
      !body.nonPassingChecks.length) ||
    attested.size !== body.attempts.length ||
    body.attempts.some(
      ({ name, issuedAt }) =>
        !checks.includes(name) ||
        !issuedAfterClaim(Date.parse(issuedAt), Date.parse(request.claimedAt)) ||
        Date.parse(issuedAt) > Date.parse(request.deadline),
    ) ||
    body.nonPassingChecks.some((name) => !attested.has(name))
  )
    throw new Error("Mismatched publication facts");
  const proof = {
    objectId: request.operationId,
    sha256: workspaceEvidenceDigest(body),
    byteLength: Buffer.byteLength(canonicalCommandJson(body)),
  };
  return observed.parse({
    ...scope,
    facts: body,
    proof,
    eventId: providerEventId(scope, proof.sha256),
  });
}

export function readProjectObservation(value: unknown): ProjectObservation {
  const result = observed.parse(value);
  const { facts: body, eventId, proof, ...scope } = result;
  if (
    proof.objectId !== scope.operationId ||
    proof.sha256 !== workspaceEvidenceDigest(body) ||
    proof.byteLength !== Buffer.byteLength(canonicalCommandJson(body)) ||
    eventId !== providerEventId(scope, proof.sha256)
  )
    throw new Error("Invalid provider observation proof");
  return result;
}

export function verifyProjectObservation(
  request: ProjectChecks,
  value: unknown,
): z.infer<typeof facts> {
  const receipt = readProjectObservation(value);
  const expected = projectObservation(request, receipt.facts);
  if (
    receipt.operationId !== request.operationId ||
    receipt.requestDigest !== request.requestDigest ||
    expected.eventId !== receipt.eventId
  )
    throw new Error("Provider observation scope changed");
  return receipt.facts;
}
