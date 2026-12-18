import { expect, it } from "vitest";

import {
  createProjectChecks,
  projectObservation,
  readProjectChecks,
  verifyProjectObservation,
} from "../../../../runtime/project-checks";
import { readProviderCi } from "../ci-provider";
import { evaluateCiObservation } from "../ci-evidence";
import { waitConditionSchema } from "../manifest";

const sha = "1".repeat(40);
const target = {
  headSha: sha,
  ref: "refs/heads/run/1",
  issuer: "github-actions",
  checks: ["build"],
};

it("IT-RPW-07 IT-EDGE-RPW-04 rejects stale or reassigned provider observations for the same wait", () => {
  const input = createProjectChecks({
    operationId: "11111111-1111-4111-8111-111111111111",
    hostId: "host",
    storeId: "store",
    authorityDigest: "a".repeat(64),
    deadline: new Date(Date.now() + 10_000).toISOString(),
    projectId: "project",
    grantRevision: "1",
    sourceRevision: "0",
    commit: sha,
    ref: target.ref,
    claimedAt: "2026-01-02T00:00:00.000Z",
    publicationGeneration: 2,
    repoIdentity: "github.com/org/repo",
    publicationId: "b".repeat(64),
    waitId: "c".repeat(64),
    baseRef: "refs/heads/main",
    prNumber: null,
    query: "ci",
    issuer: target.issuer,
    checks: target.checks,
  });
  const observation = projectObservation(input, {
    headSha: sha,
    outcome: "success",
    attempts: [
      { name: "build", id: "1", issuedAt: "2026-01-03T00:00:00.000Z" },
    ],
    nonPassingChecks: [],
    pr: null,
  });
  expect(verifyProjectObservation(input, observation).outcome).toBe("success");
  const { checksDigest: _checks, requestDigest: _request, ...original } = input;
  const repeat = createProjectChecks({
    ...original,
    operationId: "22222222-2222-4222-8222-222222222222",
  });
  expect(projectObservation(repeat, observation.facts).eventId).toBe(
    observation.eventId,
  );
  expect(() => verifyProjectObservation(repeat, observation)).toThrow(
    /Provider observation scope changed/,
  );
  const [attempt] = observation.facts.attempts;
  const sameSecond = createProjectChecks({ ...original, claimedAt: "2026-01-03T00:00:00.850Z" });
  expect(projectObservation(sameSecond, observation.facts).facts.outcome).toBe("success");
  const pr = createProjectChecks({ ...original, query: "pr", prNumber: 7, checks: [] });
  expect(() => projectObservation(pr, {
    ...observation.facts, outcome: "pending", attempts: [],
    pr: { kind: "state", state: "merged", baseRef: pr.baseRef, headSha: sha,
      mergedAt: "not-a-time", mergeCommitSha: sha, hasConflicts: null },
  })).toThrow(/datetime/i);
  expect(
    projectObservation(input, {
      ...observation.facts,
      attempts: [{ ...attempt, id: "2" }],
    }).eventId,
  ).not.toBe(observation.eventId);
  for (const attempts of [
    [],
    [{ ...attempt, issuedAt: "2026-01-01T00:00:00.000Z" }],
    [attempt, attempt],
    [{ ...attempt, name: "other" }],
  ])
    expect(() =>
      projectObservation(input, { ...observation.facts, attempts }),
    ).toThrow(/Mismatched publication facts/);
  for (const [delta, pattern] of [
    [{ issuer: "other" }, /Invalid provider observation proof/],
    [{ ref: "refs/heads/unrelated" }, /Invalid provider observation proof/],
    [{ publicationGeneration: 1 }, /Invalid provider observation proof/],
    [{ claimedAt: "2026-01-01T00:00:00.000Z" }, /Invalid provider observation proof/],
    [{ commit: "2".repeat(40) }, /Invalid provider observation proof/],
    [{ eventId: "d".repeat(64) }, /Invalid provider observation proof/],
    [{ checksDigest: "e".repeat(64) }, /Invalid provider observation proof/],
    [{ repoIdentity: "github.com/other/repo" }, /Invalid provider observation proof/],
    [{ requestDigest: "0".repeat(64) }, /Provider observation scope changed/],
  ] as const)
    expect(() =>
      verifyProjectObservation(input, { ...observation, ...delta }),
    ).toThrow(pattern);
  expect(() => readProjectChecks({ ...input, checks: ["other"] })).toThrow(
    /Invalid project checks digest/,
  );
  expect(() =>
    readProjectChecks({ ...input, credential: "from-web" }),
  ).toThrow(/unrecognized_keys|Unrecognized key/i);
});

it("B02 reads GitHub check and status pages and retains the current pending check", async () => {
  const paths: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));

    paths.push(url.pathname + url.search);
    if (url.pathname.endsWith("/statuses")) return Response.json([]);
    const first = url.searchParams.get("page") === "1";

    return Response.json(
      {
        check_runs: [
          {
            id: first ? 1 : 2,
            name: "build",
            head_sha: sha,
            status: first ? "completed" : "queued",
            conclusion: first ? "success" : null,
            app: { slug: "github-actions" },
          },
        ],
      },
      {
        headers: first
          ? { link: '<https://opaque.example/api>; rel="next"' }
          : {},
      },
    );
  };
  const observation = await readProviderCi(
    {
      provider: "github",
      apiBase: "https://api.github.com",
      repository: "org/repo",
      headSha: sha,
      ref: target.ref,
    },
    request,
  );

  expect(observation.complete).toBe(true);
  expect(paths).toHaveLength(3);
  expect(paths.every((path) => path.includes(sha))).toBe(true);
  expect(evaluateCiObservation(target, observation)).toBeNull();
});

it.each([
  [
    "gitlab",
    "https://gitlab.example.test/api/v4",
    [
      {
        id: 2,
        name: "Build pipeline",
        sha,
        ref: "run/1",
        source: "push",
        status: "success",
      },
    ],
    "push",
  ],
  [
    "gitea",
    "https://gitea.example.test/api/v1",
    [
      {
        id: 2,
        context: "build / integration",
        status: "success",
        creator: { login: "robot" },
      },
    ],
    "robot",
  ],
] as const)(
  "B02 scopes %s to its exact revision and authenticated issuer",
  async (provider, apiBase, response, issuer) => {
    const label =
      "name" in response[0] ? response[0].name : response[0].context;
    const condition = waitConditionSchema.parse({
      kind: "ci",
      transport: "pull",
      publication: "publish",
      issuer,
      checks: [label],
    });

    if (condition.kind !== "ci") throw new Error("Expected CI condition");
    const observation = await readProviderCi(
      {
        provider,
        apiBase,
        repository: "org/repo",
        headSha: sha,
        ref: target.ref,
      },
      async () => Response.json(response),
    );

    expect(
      evaluateCiObservation(
        { ...target, issuer, checks: condition.checks },
        observation,
      ),
    ).toMatchObject({ outcome: "success" });
  },
);
