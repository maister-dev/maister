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
  assert.equal(unselected.policy.network, "public");
  assert.deepEqual(unselected.policy.serviceIds, ["preview"]);
  assert.deepEqual(unselected.policy.destinationIds, []);
  assert.equal(unselected.limitingLayer, "platform");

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

test("platform.network allowlist/public inherits when lower restrictions omit network without inventing grants", () => {
  const allowlistInherited = resolveIsolationPolicy({
    platform: {
      required: true,
      network: "allowlist",
      toolIds: ["codex"],
      destinationIds: ["api-a", "api-b"],
      serviceIds: ["preview"],
    },
    restrictions: [{ layer: "runner", restriction: { toolIds: ["codex"] } }],
    assignedGrants: {
      toolIds: ["codex"],
      destinationIds: ["api-a"],
      serviceIds: ["preview"],
    },
    demand: {
      workspace: "worktree",
      requiredGrants: { toolIds: ["codex"], destinationIds: ["api-a"] },
    },
  });
  assert.ok(allowlistInherited.allowed);
  assert.equal(allowlistInherited.policy.network, "allowlist");
  assert.deepEqual(allowlistInherited.policy.destinationIds, ["api-a"]);
  assert.deepEqual(allowlistInherited.policy.serviceIds, ["preview"]);
  assert.equal(allowlistInherited.limitingLayer, "platform");

  // platform.network = "allowlist" without explicit destinationIds/serviceIds never invents grants.
  const noInventedGrants = resolveIsolationPolicy({
    platform: { required: true, network: "allowlist" },
    restrictions: [
      {
        layer: "project",
        restriction: { destinationIds: ["api-a"], serviceIds: ["preview"] },
      },
    ],
    assignedGrants: { destinationIds: ["api-a"], serviceIds: ["preview"] },
    demand: { workspace: "worktree" },
  });
  assert.ok(noInventedGrants.allowed);
  assert.equal(noInventedGrants.policy.network, "allowlist");
  assert.deepEqual(noInventedGrants.policy.destinationIds, []);
  assert.deepEqual(noInventedGrants.policy.serviceIds, []);

  assert.deepEqual(
    resolveIsolationPolicy({
      platform: { required: true, network: "allowlist" },
      restrictions: [
        { layer: "project", restriction: { destinationIds: ["api-a"] } },
      ],
      assignedGrants: { destinationIds: ["api-a"] },
      demand: {
        workspace: "worktree",
        requiredGrants: { destinationIds: ["api-a"] },
      },
    }),
    {
      allowed: false,
      required: true,
      reason: "access_exceeds_ceiling",
      field: "destinationIds",
      limitingLayer: "platform",
    },
  );
});

test("network narrowing, refusal limitingLayer attribution, and empty destination/service intersections", () => {
  // Lower layer narrows platform.network = "public" to "none", causing refusal attributed to "project".
  assert.deepEqual(
    resolveIsolationPolicy({
      platform: { required: true, network: "public" },
      restrictions: [
        {
          layer: "runner",
          restriction: { network: "allowlist", destinationIds: ["api-a"] },
        },
        { layer: "project", restriction: { network: "none" } },
      ],
      assignedGrants: { destinationIds: ["api-a"] },
      demand: { workspace: "worktree", network: "allowlist" },
    }),
    {
      allowed: false,
      required: true,
      reason: "access_exceeds_ceiling",
      field: "network",
      limitingLayer: "project",
    },
  );

  // Lower layer cannot widen above platform.network = "none"; refusal attributes to "platform".
  assert.deepEqual(
    resolveIsolationPolicy({
      platform: { network: "none" },
      restrictions: [{ layer: "project", restriction: { network: "allowlist" } }],
      assignedGrants: {},
      demand: { workspace: "worktree", network: "allowlist" },
    }),
    {
      allowed: false,
      required: false,
      reason: "access_exceeds_ceiling",
      field: "network",
      limitingLayer: "platform",
    },
  );

  // Demand exceeding inherited platform.network = "allowlist" attributes refusal to "platform".
  assert.deepEqual(
    resolveIsolationPolicy({
      platform: { network: "allowlist", destinationIds: ["api-a"] },
      restrictions: [],
      assignedGrants: { destinationIds: ["api-a"] },
      demand: { workspace: "worktree", network: "public" },
    }),
    {
      allowed: false,
      required: false,
      reason: "access_exceeds_ceiling",
      field: "network",
      limitingLayer: "platform",
    },
  );

  // Workload demand narrowing inherited platform.network = "public" attributes limitingLayer to "workload".
  const workloadNarrowed = resolveIsolationPolicy({
    platform: { required: true, network: "public" },
    restrictions: [],
    assignedGrants: {},
    demand: { workspace: "none", network: "none" },
  });
  assert.ok(workloadNarrowed.allowed);
  assert.equal(workloadNarrowed.policy.network, "none");
  assert.equal(workloadNarrowed.limitingLayer, "workload");

  // Explicit empty destinationIds / serviceIds in lower layer empties the intersection.
  const emptied = resolveIsolationPolicy({
    platform: {
      network: "allowlist",
      destinationIds: ["api-a"],
      serviceIds: ["preview"],
    },
    restrictions: [
      {
        layer: "project",
        restriction: { destinationIds: [], serviceIds: ["preview"] },
      },
    ],
    assignedGrants: { destinationIds: ["api-a"], serviceIds: ["preview"] },
    demand: { workspace: "worktree" },
  });
  assert.ok(emptied.allowed);
  assert.deepEqual(emptied.policy.destinationIds, []);
  assert.deepEqual(emptied.policy.serviceIds, ["preview"]);

  assert.deepEqual(
    resolveIsolationPolicy({
      platform: {
        network: "allowlist",
        destinationIds: ["api-a"],
        serviceIds: ["preview"],
      },
      restrictions: [{ layer: "runner", restriction: { serviceIds: [] } }],
      assignedGrants: { destinationIds: ["api-a"], serviceIds: ["preview"] },
      demand: {
        workspace: "worktree",
        requiredGrants: { serviceIds: ["preview"] },
      },
    }),
    {
      allowed: false,
      required: false,
      reason: "access_exceeds_ceiling",
      field: "serviceIds",
      limitingLayer: "runner",
    },
  );
});
