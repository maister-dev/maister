export type CiCheck = {
  name: string;
  headSha: string;
  ref: string;
  issuer: string;
  attempt: bigint;
  issuedAt?: string;
  state: "success" | "failure" | "cancelled" | "pending" | "invalid";
};

type CiTarget = Pick<CiCheck, "headSha" | "ref" | "issuer"> & {
  checks: readonly string[];
  claimedAt?: number;
};

type CiObservation = Readonly<{
  complete: boolean;
  checks: readonly CiCheck[];
}>;

type CiResolution = {
  outcome: "success" | "failure" | "cancelled";
  nonPassingChecks: readonly string[];
  attempts?: { name: string; id: string; issuedAt: string }[];
};

// Provider events can be truncated to seconds. Preserve finer clocks when available.
export function issuedAfterClaim(issued: number, claimed: number): boolean {
  return issued >= claimed || (issued % 1000 === 0 && issued === Math.floor(claimed / 1000) * 1000);
}

/** Every required check must have a current success before a publication can pass. */
export function evaluateCiObservation(
  target: CiTarget,
  observation: CiObservation,
): CiResolution | null {
  if (!observation.complete || target.checks.length === 0) return null;

  const required = new Set(target.checks);
  const current = new Map<string, CiCheck>();

  for (const check of observation.checks) {
    if (
      !required.has(check.name) ||
      check.headSha !== target.headSha ||
      check.ref !== target.ref ||
      check.issuer !== target.issuer
    )
      continue;
    const prior = current.get(check.name);

    if (!prior || prior.attempt < check.attempt) current.set(check.name, check);
    else if (
      prior.attempt === check.attempt &&
      (prior.state !== check.state || prior.issuedAt !== check.issuedAt)
    )
      current.set(check.name, { ...check, state: "invalid" });
  }

  // Choose the latest attempt first. An undated rerun must mask an earlier success.
  const attempts: NonNullable<CiResolution["attempts"]> = [];
  if (target.claimedAt !== undefined) {
    const latest = Date.now() + 5_000;
    for (const [name, check] of current) {
      const issued =
        check.issuedAt && /(?:Z|[+-]\d{2}:\d{2})$/u.test(check.issuedAt)
          ? Date.parse(check.issuedAt)
          : NaN;
      if (!(issuedAfterClaim(issued, target.claimedAt) && issued <= latest)) {
        current.delete(name);
        continue;
      }
      attempts.push({
        name,
        id: check.attempt.toString(),
        issuedAt: new Date(issued).toISOString(),
      });
    }
    attempts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  const proof = target.claimedAt === undefined ? {} : { attempts };
  const failed = target.checks.filter(
    (name) => current.get(name)?.state === "failure",
  );

  if (failed.length)
    return { ...proof, outcome: "failure", nonPassingChecks: failed };
  const cancelled = target.checks.filter(
    (name) => current.get(name)?.state === "cancelled",
  );

  if (cancelled.length)
    return { ...proof, outcome: "cancelled", nonPassingChecks: cancelled };
  if (target.checks.every((name) => current.get(name)?.state === "success"))
    return { ...proof, outcome: "success", nonPassingChecks: [] };

  return null;
}
