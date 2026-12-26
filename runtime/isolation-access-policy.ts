import { z } from "zod";

import { canonicalCommandJson } from "./command-json.ts";
import { workspaceEvidenceDigest } from "./workspace-prepare.ts";

// Logical Flow session names and generated admission slots. Native owner validation is stricter.
export const ISOLATION_ADMISSION_SLOT =
  /^([A-Za-z0-9._-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,255})$/u;

const MAX_POLICY_BYTES = 16_384;
const WORKSPACE_ORDER = { none: 0, repo_read: 1, worktree: 2 } as const;
const NETWORK_ORDER = { none: 0, allowlist: 1, public: 2 } as const;
const GRANT_FIELDS = [
  "destinationIds",
  "serviceIds",
  "toolIds",
  "mcpIds",
  "readOnlyRootIds",
  "writableRootIds",
] as const;
const HARD_LIMITS = ["cpuMillicores", "memoryBytes", "processes"] as const;
const DEFAULT_LIMITS = {
  timeoutMs: 3_600_000,
  memoryBytes: 1_073_741_824,
  processes: 128,
  cpuMillicores: 1_000,
} as const;

const workspace = z.enum(["none", "repo_read", "worktree"]);
const network = z.enum(["none", "allowlist", "public"]);
const limitSchema = z.strictObject({
  timeoutMs: z.number().int().min(1).max(86_400_000),
  memoryBytes: z.number().int().min(1).max(68_719_476_736),
  processes: z.number().int().min(1).max(4_096),
  cpuMillicores: z.number().int().min(1).max(64_000),
});
const grantId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function isSorted(values: readonly string[]): boolean {
  return values.every(
    (value, index) => index === 0 || values[index - 1] < value,
  );
}

const grantIds = z.array(grantId).max(32).refine(isUnique).readonly();
const hardLimits = z
  .array(z.enum(HARD_LIMITS))
  .max(3)
  .refine(isUnique)
  .readonly();
export const isolationProfileShape = { workspace, network, hardLimits } as const;
const grantShape = {
  destinationIds: grantIds,
  serviceIds: grantIds,
  toolIds: grantIds,
  mcpIds: grantIds,
  readOnlyRootIds: grantIds,
  writableRootIds: grantIds,
};

function networkIsConsistent(policy: {
  readonly network?: IsolationNetwork;
  readonly destinationIds?: readonly string[];
  readonly serviceIds?: readonly string[];
}): boolean {
  if (policy.network === "none") {
    return !policy.destinationIds?.length && !policy.serviceIds?.length;
  }

  return policy.network !== "public" || !policy.destinationIds?.length;
}

const restrictionSchema = z
  .strictObject({
    ...z.strictObject(grantShape).partial().shape,
    required: z.literal(true).optional(),
    workspace: workspace.optional(),
    network: network.optional(),
    limits: limitSchema
      .partial()
      .refine((limits) => Object.keys(limits).length > 0)
      .readonly()
      .optional(),
    hardLimits: hardLimits.optional(),
  })
  .refine((value) => Object.keys(value).length > 0)
  .refine(networkIsConsistent, { path: ["network"] })
  .readonly();

const effectivePolicySchema = z
  .strictObject({
    ...grantShape,
    version: z.literal(1),
    ...isolationProfileShape,
    limits: limitSchema.readonly(),
  })
  .refine(networkIsConsistent, { path: ["network"] })
  .refine((value) => GRANT_FIELDS.every((field) => isSorted(value[field])))
  .refine((value) => isSorted(value.hardLimits), { path: ["hardLimits"] })
  .readonly();

export type IsolationWorkspace = z.infer<typeof workspace>;
export type IsolationNetwork = z.infer<typeof network>;
export type IsolationPolicyRestriction = z.infer<typeof restrictionSchema>;
export type EffectiveIsolationPolicy = z.infer<typeof effectivePolicySchema>;
export type IsolationGrantField = (typeof GRANT_FIELDS)[number];
export type IsolationHardLimit = (typeof HARD_LIMITS)[number];
export type IsolationGrants = Readonly<
  Partial<Record<IsolationGrantField, readonly string[]>>
>;
export type IsolationPolicyLayer =
  | "platform"
  | "runner"
  | "project"
  | "company"
  | "personal"
  | "workload"
  | "workspace";

export class IsolationPolicyError extends Error {
  override name = "IsolationPolicyError";
}

function parsePolicy<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const path = result.error.issues[0].path;
    throw new IsolationPolicyError(
      path.length === 0
        ? "Invalid isolation policy shape"
        : `Invalid isolation policy field: ${path.join(".")}`,
    );
  }
  if (
    new TextEncoder().encode(canonicalCommandJson(result.data)).byteLength >
    MAX_POLICY_BYTES
  ) {
    throw new IsolationPolicyError(
      `Isolation policy exceeds ${MAX_POLICY_BYTES} canonical bytes`,
    );
  }

  return result.data;
}

export function parseIsolationRestriction(
  value: unknown,
): IsolationPolicyRestriction {
  return parsePolicy(restrictionSchema, value);
}

export function parseEffectiveIsolationPolicy(
  value: unknown,
): EffectiveIsolationPolicy {
  return parsePolicy(effectivePolicySchema, value);
}

export function isolationPolicyDigest(
  policy: EffectiveIsolationPolicy,
): string {
  return workspaceEvidenceDigest(policy);
}

export type IsolationRestrictionLayer = Readonly<{
  layer: Exclude<IsolationPolicyLayer, "platform">;
  restriction: IsolationPolicyRestriction | null;
}>;

export type IsolationPolicyDemand = Readonly<{
  workspace: IsolationWorkspace;
  required?: true;
  /** Exact workload mode when declared. Omission uses the authorized settings mode. */
  network?: IsolationNetwork;
  requiredGrants?: IsolationGrants;
  hardLimits?: readonly IsolationHardLimit[];
}>;

export type IsolationPolicyInput = Readonly<{
  platform: IsolationPolicyRestriction | null;
  restrictions: readonly IsolationRestrictionLayer[];
  /** Only grants authorized for this workload and assigned owner. */
  assignedGrants: IsolationGrants;
  demand: IsolationPolicyDemand;
}>;

type IsolationRefusal = Readonly<{
  allowed: false;
  required: boolean;
  reason: "access_exceeds_ceiling";
  field: "workspace" | "network" | IsolationGrantField;
  limitingLayer: IsolationPolicyLayer;
}>;

export type IsolationPolicyDecision =
  | IsolationRefusal
  | Readonly<{
      allowed: true;
      required: boolean;
      policy: EffectiveIsolationPolicy;
      policyDigest: string;
      limitingLayer: IsolationPolicyLayer | null;
    }>;

function resolveMode<V extends IsolationWorkspace | IsolationNetwork>(
  start: V,
  order: Readonly<Record<V, number>>,
  restrictions: readonly IsolationRestrictionLayer[],
  select: (restriction: IsolationPolicyRestriction | null) => V | undefined,
): Readonly<{ value: V; layer: IsolationPolicyLayer }> {
  return restrictions.reduce<
    Readonly<{ value: V; layer: IsolationPolicyLayer }>
  >(
    (prior, { layer, restriction }) => {
      const value = select(restriction);
      return value !== undefined && order[value] <= order[prior.value]
        ? { value, layer }
        : prior;
    },
    { value: start, layer: "platform" },
  );
}

function resolveGrants(
  field: IsolationGrantField,
  input: IsolationPolicyInput,
  mode: IsolationNetwork,
  networkLayer: IsolationPolicyLayer,
): Readonly<{ allowed: string[]; limitingLayer?: IsolationPolicyLayer }> {
  const required = input.demand.requiredGrants?.[field] ?? [];
  if (
    (field === "destinationIds" && mode !== "allowlist") ||
    (field === "serviceIds" && mode === "none")
  ) {
    return {
      allowed: [],
      limitingLayer: required.length > 0 ? networkLayer : undefined,
    };
  }
  const configured = input.restrictions.flatMap(({ restriction, layer }) => {
    const ids = restriction?.[field];
    return ids === undefined ? [] : [{ ids, layer }];
  });
  const publicCeiling =
    field === "destinationIds" && input.platform?.network === "public";
  const approved = input.assignedGrants[field] ?? [];
  const ceiling =
    publicCeiling && configured.length > 0
      ? []
      : [{ ids: input.platform?.[field] ?? [], layer: "platform" as const }];
  const approvalLayers = [
    ...ceiling,
    ...configured,
    { ids: approved, layer: "workload" as const },
  ];
  const limitingLayer = approvalLayers.find(({ ids }) =>
    required.some((ref) => !ids.includes(ref)),
  )?.layer;

  return {
    allowed: [...new Set(approvalLayers[0].ids)]
      .filter((ref) => approvalLayers.every(({ ids }) => ids.includes(ref)))
      .sort(),
    limitingLayer,
  };
}

/** Resolve once from server-owned settings, workload demand and assigned grants. */
export function resolveIsolationPolicy(
  input: IsolationPolicyInput,
): IsolationPolicyDecision {
  const { platform, restrictions, demand } = input;
  const requirement = [...restrictions]
    .reverse()
    .find(({ restriction }) => restriction?.required);
  const requirementLayer =
    requirement?.layer ??
    (platform?.required ? "platform" : demand.required ? "workload" : null);
  const required = requirementLayer !== null;
  const deny = (
    field: IsolationRefusal["field"],
    limitingLayer: IsolationPolicyLayer,
  ): IsolationRefusal => ({
    allowed: false,
    required,
    reason: "access_exceeds_ceiling",
    field,
    limitingLayer,
  });
  const workspaceCeiling = resolveMode(
    platform?.workspace ?? "worktree",
    WORKSPACE_ORDER,
    restrictions,
    (restriction) => restriction?.workspace,
  );
  if (
    WORKSPACE_ORDER[demand.workspace] > WORKSPACE_ORDER[workspaceCeiling.value]
  ) {
    return deny("workspace", workspaceCeiling.layer);
  }
  const networkCeiling = resolveMode(
    platform?.network ?? "none",
    NETWORK_ORDER,
    restrictions,
    (restriction) => restriction?.network,
  );
  const networkConfigured =
    platform?.network !== undefined ||
    restrictions.some(({ restriction }) => restriction?.network !== undefined);
  const authorizedNetwork = networkCeiling.value;
  if (
    demand.network !== undefined &&
    NETWORK_ORDER[demand.network] > NETWORK_ORDER[authorizedNetwork]
  ) {
    return deny("network", networkCeiling.layer);
  }
  const selectedNetwork = demand.network ?? authorizedNetwork;
  const networkLayer =
    selectedNetwork === authorizedNetwork ? networkCeiling.layer : "workload";
  const grant = (field: IsolationGrantField) =>
    resolveGrants(field, input, selectedNetwork, networkLayer);
  const grants = {
    destinationIds: grant("destinationIds"),
    serviceIds: grant("serviceIds"),
    toolIds: grant("toolIds"),
    mcpIds: grant("mcpIds"),
    readOnlyRootIds: grant("readOnlyRootIds"),
    writableRootIds: grant("writableRootIds"),
  };
  for (const field of GRANT_FIELDS) {
    const layer = grants[field].limitingLayer;
    if (layer !== undefined) return deny(field, layer);
  }

  const bounds = restrictions.flatMap(({ restriction }) =>
    restriction?.limits ? [restriction.limits] : [],
  );
  const tightest = (field: keyof typeof DEFAULT_LIMITS): number =>
    Math.min(
      platform?.limits?.[field] ?? DEFAULT_LIMITS[field],
      ...bounds.flatMap((limits) =>
        limits[field] === undefined ? [] : [limits[field]],
      ),
    );
  const policy = parseEffectiveIsolationPolicy({
    version: 1,
    workspace: demand.workspace,
    network: selectedNetwork,
    limits: {
      timeoutMs: tightest("timeoutMs"),
      memoryBytes: tightest("memoryBytes"),
      processes: tightest("processes"),
      cpuMillicores: tightest("cpuMillicores"),
    },
    hardLimits: [
      ...new Set([
        ...(platform?.hardLimits ?? []),
        ...restrictions.flatMap(
          ({ restriction }) => restriction?.hardLimits ?? [],
        ),
        ...(demand.hardLimits ?? []),
      ]),
    ].sort(),
    destinationIds: grants.destinationIds.allowed,
    serviceIds: grants.serviceIds.allowed,
    toolIds: grants.toolIds.allowed,
    mcpIds: grants.mcpIds.allowed,
    readOnlyRootIds: grants.readOnlyRootIds.allowed,
    writableRootIds: grants.writableRootIds.allowed,
  });

  return {
    allowed: true,
    required,
    policy,
    policyDigest: isolationPolicyDigest(policy),
    limitingLayer: networkConfigured
      ? networkLayer
      : workspaceCeiling.value !== "worktree"
        ? workspaceCeiling.layer
        : requirementLayer,
  };
}
