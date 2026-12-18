import { exactRecord, isRuntimeEventWatermark } from "./execution-host-reads.ts";
import { readProjectObject } from "./execution-host-project-operation.ts";

export type RunnerProbeScope = Readonly<{
  hostId: string;
  storeId: string;
  projectId: string;
  grantRevision: string;
  sourceRevision: string;
  runnerId: string;
  runnerRevision: string;
  approvedProfile: string;
}>;
export type EnvironmentProbe = {
  operation: "probeProjectEnvRefs";
  arguments: [
    projectId: string,
    input: RunnerProbeScope & { envRefNames: string[] },
  ];
};
export type ModelProbe = {
  operation: "resolveProjectModels";
  arguments: [actorId: string, input: RunnerProbeScope];
};
export type RunnerProbe = EnvironmentProbe | ModelProbe;
const fields = [
  "hostId",
  "storeId",
  "projectId",
  "grantRevision",
  "sourceRevision",
  "runnerId",
  "runnerRevision",
  "approvedProfile",
];
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(v);
const digest = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
function invalid(): never {
  throw new Error("Invalid scoped project runner probe");
}

export function readRunnerProbe(
  operation: unknown,
  args: unknown,
): RunnerProbe {
  if (!Array.isArray(args) || args.length !== 2 || !id(args[0])) invalid();
  const input = exactRecord(
    args[1],
    operation === "probeProjectEnvRefs" ? [...fields, "envRefNames"] : fields,
  );
  if (
    !input ||
    !id(input.hostId) ||
    !id(input.storeId) ||
    !id(input.projectId) ||
    !isRuntimeEventWatermark(input.grantRevision) ||
    input.grantRevision === "0" ||
    !isRuntimeEventWatermark(input.sourceRevision) ||
    !id(input.runnerId) ||
    !digest(input.runnerRevision) ||
    !digest(input.approvedProfile)
  )
    invalid();
  const scope = {
    hostId: input.hostId,
    storeId: input.storeId,
    projectId: input.projectId,
    grantRevision: input.grantRevision,
    sourceRevision: input.sourceRevision,
    runnerId: input.runnerId,
    runnerRevision: input.runnerRevision,
    approvedProfile: input.approvedProfile,
  };
  if (operation === "resolveProjectModels")
    return { operation, arguments: [args[0], scope] };
  const names = input.envRefNames;
  if (
    operation !== "probeProjectEnvRefs" ||
    args[0] !== scope.projectId ||
    !Array.isArray(names) ||
    !names.length ||
    names.length > 128 ||
    new Set(names).size !== names.length
  )
    invalid();
  const envRefNames = names.map((name: unknown) => {
    if (
      typeof name !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name)
    )
      invalid();
    return name;
  });
  return { operation, arguments: [scope.projectId, { ...scope, envRefNames }] };
}

export function readPresence(request: EnvironmentProbe, result: unknown) {
  const r = exactRecord(result, ["present", "revision"]);
  const { envRefNames, runnerRevision } = request.arguments[1];
  const flags = exactRecord(r?.present, envRefNames);
  if (!flags || r?.revision !== runnerRevision) invalid();
  return envRefNames.map((name) => {
    const present = flags[name];
    if (typeof present !== "boolean") invalid();
    return { name, present };
  });
}

export function readModels(request: ModelProbe, result: unknown) {
  const r = exactRecord(result, ["models", "revision"]);
  if (!r || r.revision !== request.arguments[1].runnerRevision) invalid();
  const object = readProjectObject(r.models);
  if (!object.byteLength || object.byteLength > 1024 * 1024) invalid();
  return object;
}

export function providerEnvironmentNames(provider: object): string[] {
  const ref =
    "apiKeyEnv" in provider
      ? provider.apiKeyEnv
      : "authTokenEnv" in provider
        ? provider.authTokenEnv
        : undefined;
  return typeof ref === "string" && ref ? [ref] : [];
}
