import assert from "node:assert/strict";
import test from "node:test";

import {
  IsolationPolicyError,
  parseEffectiveIsolationPolicy,
  parseIsolationRestriction,
  resolveIsolationPolicy,
  type IsolationPolicyInput,
} from "../isolation-access-policy.ts";

const protectedCreate: IsolationPolicyInput = {
  platform: { toolIds: ["codex"] },
  restrictions: [
    { layer: "runner", restriction: { toolIds: ["codex"] } },
    { layer: "project", restriction: { required: true, network: "none" } },
  ],
  assignedGrants: { toolIds: ["codex"] },
  demand: { workspace: "worktree", requiredGrants: { toolIds: ["codex"] } },
};

test("protected create produces the specified effective policy digest", () => {
  const decision = resolveIsolationPolicy(protectedCreate);
  assert.ok(decision.allowed);
  assert.equal(decision.required, true);
  assert.equal(
    decision.policyDigest,
    "0ef34f9f3d68c89fa3c5267c38acf26a675fd6299a450d7587032e092bfbe0cb",
  );
  assert.equal(decision.limitingLayer, "project");
  assert.deepEqual(decision.policy.toolIds, ["codex"]);
});

test("a required writable workspace above the Flow ceiling is refused", () => {
  assert.deepEqual(
    resolveIsolationPolicy({
      ...protectedCreate,
      restrictions: [
        ...protectedCreate.restrictions,
        { layer: "workspace", restriction: { workspace: "repo_read" } },
      ],
    }),
    {
      allowed: false,
      required: true,
      reason: "access_exceeds_ceiling",
      field: "workspace",
      limitingLayer: "workspace",
    },
  );
});

test("an explicitly empty grant denies required access and a clear inherits", () => {
  assert.deepEqual(
    resolveIsolationPolicy({
      ...protectedCreate,
      restrictions: [
        ...protectedCreate.restrictions,
        { layer: "workload", restriction: { toolIds: [] } },
      ],
    }),
    {
      allowed: false,
      required: true,
      reason: "access_exceeds_ceiling",
      field: "toolIds",
      limitingLayer: "workload",
    },
  );
  assert.deepEqual(
    resolveIsolationPolicy({
      ...protectedCreate,
      restrictions: [
        ...protectedCreate.restrictions,
        { layer: "workload", restriction: null },
      ],
    }),
    resolveIsolationPolicy(protectedCreate),
  );
});

test("a public ceiling preserves named allowlist and assigned authority boundaries", () => {
  const input: IsolationPolicyInput = {
    platform: { required: true, network: "public", serviceIds: ["preview"] },
    restrictions: [
      {
        layer: "company",
        restriction: {
          network: "allowlist",
          destinationIds: ["api-b", "api-a"],
          serviceIds: ["preview"],
        },
      },
    ],
    assignedGrants: { destinationIds: ["api-a"], serviceIds: ["preview"] },
    demand: {
      workspace: "none",
      requiredGrants: { destinationIds: ["api-a"] },
    },
  };
  const decision = resolveIsolationPolicy(input);
  assert.ok(decision.allowed);
  assert.equal(decision.policy.network, "allowlist");
  assert.deepEqual(decision.policy.destinationIds, ["api-a"]);
  assert.deepEqual(decision.policy.serviceIds, ["preview"]);

  const unselected = resolveIsolationPolicy({
    ...input,
    restrictions: [],
    demand: { workspace: "none" },
  });
  assert.ok(unselected.allowed);
  assert.equal(unselected.policy.network, "none");
  assert.deepEqual(unselected.policy.serviceIds, []);

  const empty = resolveIsolationPolicy({
    ...input,
    restrictions: [
      ...input.restrictions,
      { layer: "workload", restriction: { destinationIds: [] } },
    ],
  });
  assert.ok(!empty.allowed);
  assert.equal(empty.field, "destinationIds");

  const offline = resolveIsolationPolicy({
    ...input,
    demand: { workspace: "none", network: "none" },
  });
  assert.ok(offline.allowed);
  assert.equal(offline.policy.network, "none");
  assert.deepEqual(offline.policy.destinationIds, []);
  assert.deepEqual(offline.policy.serviceIds, []);
  assert.equal(offline.limitingLayer, "workload");

  assert.deepEqual(
    resolveIsolationPolicy({
      ...input,
      demand: {
        workspace: "none",
        network: "none",
        requiredGrants: { serviceIds: ["preview"] },
      },
    }),
    {
      allowed: false,
      required: true,
      reason: "access_exceeds_ceiling",
      field: "serviceIds",
      limitingLayer: "workload",
    },
  );

  const wider = resolveIsolationPolicy({
    ...input,
    demand: { workspace: "none", network: "public" },
  });
  assert.deepEqual(wider, {
    allowed: false,
    required: true,
    reason: "access_exceeds_ceiling",
    field: "network",
    limitingLayer: "company",
  });
});

test("unconfigured settings keep legacy admission eligible without implied grants", () => {
  const decision = resolveIsolationPolicy({
    platform: null,
    restrictions: [],
    assignedGrants: { toolIds: ["codex"], serviceIds: ["preview"] },
    demand: { workspace: "worktree" },
  });
  assert.ok(decision.allowed);
  assert.equal(decision.required, false);
  assert.equal(decision.limitingLayer, null);
  assert.equal(decision.policy.network, "none");
  assert.deepEqual(decision.policy.toolIds, []);
  assert.deepEqual(decision.policy.serviceIds, []);
});

test("hard limit requirements accumulate while finite limits narrow", () => {
  const decision = resolveIsolationPolicy({
    ...protectedCreate,
    platform: {
      toolIds: ["codex"],
      limits: { timeoutMs: 4_000_000, processes: 30 },
      hardLimits: ["processes"],
    },
    restrictions: [
      ...protectedCreate.restrictions,
      {
        layer: "workload",
        restriction: {
          limits: { processes: 9 },
          hardLimits: ["cpuMillicores"],
        },
      },
    ],
    demand: {
      ...protectedCreate.demand,
      hardLimits: ["memoryBytes", "processes"],
    },
  });
  assert.ok(decision.allowed);
  assert.deepEqual(decision.policy.hardLimits, [
    "cpuMillicores",
    "memoryBytes",
    "processes",
  ]);
  assert.equal(decision.policy.limits.processes, 9);
  assert.equal(decision.policy.limits.timeoutMs, 4_000_000);
});

test("policy parsers bound shape, finite values, opaque grants and total bytes", () => {
  const refs = Array.from(
    { length: 32 },
    (_, index) => `ref${index.toString().padStart(2, "0")}${"x".repeat(123)}`,
  );
  assert.deepEqual(
    parseIsolationRestriction({
      toolIds: refs,
      limits: { timeoutMs: 86_400_000 },
    }).toolIds,
    refs,
  );
  for (const value of [
    {},
    { required: false },
    { docker: true },
    { toolIds: ["/private/root"] },
    { toolIds: ["same", "same"] },
    { toolIds: [...refs, "extra"] },
    { toolIds: ["x".repeat(129)] },
    { network: "none", serviceIds: ["preview"] },
    { network: "public", destinationIds: ["private"] },
    { limits: { timeoutMs: 0 } },
    { limits: { timeoutMs: 86_400_001 } },
    {
      toolIds: refs,
      mcpIds: refs,
      readOnlyRootIds: refs,
      writableRootIds: refs,
    },
  ])
    assert.throws(() => parseIsolationRestriction(value), IsolationPolicyError);

  const decision = resolveIsolationPolicy(protectedCreate);
  assert.ok(decision.allowed);
  assert.throws(
    () =>
      parseEffectiveIsolationPolicy({
        ...decision.policy,
        toolIds: ["b", "a"],
      }),
    IsolationPolicyError,
  );
});
