import type {
  AdapterLaunch,
  Executor,
  RunnerLaunch,
  StartSessionRequest,
} from "./types";

import { getAdapterRuntime } from "./adapter-registry";
import { SupervisorError } from "./types";

const DANGEROUS_SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

type ProvisionedRunnerLaunch = {
  executor: Executor;
  adapterLaunch?: AdapterLaunch;
};

function resolveEnvRef(name: string, context: string): string {
  const value = process.env[name];

  if (!value) {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      `${context} env ref is not set: ${name}`,
    );
  }

  return value;
}

function isDangerousSkipPermissionsArg(arg: string): boolean {
  return (
    arg === DANGEROUS_SKIP_PERMISSIONS_FLAG ||
    arg.startsWith(`${DANGEROUS_SKIP_PERMISSIONS_FLAG}=`)
  );
}

function assertNoUnauthorizedDangerousFlag(
  args: readonly string[] | undefined,
  policy: RunnerLaunch["permissionPolicy"],
  adapter: RunnerLaunch["adapter"],
  runnerId: string,
): void {
  if (!args || policy === "dangerously_skip_permissions") return;
  if (args.some(isDangerousSkipPermissionsArg)) {
    throw new SupervisorError(
      "PRECONDITION",
      `runner ${runnerId} cannot inject ${DANGEROUS_SKIP_PERMISSIONS_FLAG} under ${policy} policy for ${adapter}`,
      {
        details: {
          reason: "dangerous_permissions_incompatible",
          adapter,
        },
      },
    );
  }
}

function dedupeDangerousFlag(
  args: readonly string[] | undefined,
): string[] | undefined {
  if (!args) return undefined;
  const deduped: string[] = [];
  let seenDangerous = false;

  for (const arg of args) {
    if (isDangerousSkipPermissionsArg(arg)) {
      if (seenDangerous) continue;
      seenDangerous = true;
      deduped.push(DANGEROUS_SKIP_PERMISSIONS_FLAG);
      continue;
    }
    deduped.push(arg);
  }

  return deduped;
}

function mergeArgs(
  base: readonly string[] | undefined,
  patch: readonly string[] | undefined,
): string[] | undefined {
  if (!base && !patch) return undefined;

  return dedupeDangerousFlag([...(base ?? []), ...(patch ?? [])]);
}

function mergeAdapterLaunch(
  base: AdapterLaunch | undefined,
  patch: AdapterLaunch | undefined,
): AdapterLaunch | undefined {
  const preArgs = mergeArgs(base?.preArgs, patch?.preArgs);
  const rawPostArgs = mergeArgs(base?.postArgs, patch?.postArgs);
  // Prevent a duplicate --dangerously-skip-permissions split across preArgs and postArgs.
  const hasDangerousInPre =
    preArgs?.some(isDangerousSkipPermissionsArg) ?? false;
  const postArgs = rawPostArgs
    ? rawPostArgs.filter(
        (arg) => !(hasDangerousInPre && isDangerousSkipPermissionsArg(arg)),
      )
    : undefined;
  const merged: AdapterLaunch = {
    ...(base?.env || patch?.env
      ? { env: { ...(base?.env ?? {}), ...(patch?.env ?? {}) } }
      : {}),
    ...(preArgs && preArgs.length > 0 ? { preArgs } : {}),
    ...(postArgs && postArgs.length > 0 ? { postArgs } : {}),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function requireProviderSupported(
  adapter: RunnerLaunch["adapter"],
  providerKind: RunnerLaunch["provider"]["kind"],
  context: string,
): void {
  const runtime = getAdapterRuntime(adapter);

  if (runtime.providerKinds.includes(providerKind)) return;

  throw new SupervisorError(
    "EXECUTOR_UNAVAILABLE",
    `${context} is unsupported by ${adapter} adapter`,
  );
}

function resolveRunnerEnvValue(
  value: string,
  runner: RunnerLaunch,
  targetName: string,
): string {
  if (!value.startsWith("env:")) return value;

  const sourceName = value.slice("env:".length);

  return resolveEnvRef(
    sourceName,
    `runner ${runner.runnerId} env ${targetName}`,
  );
}

function resolveRunnerEnv(runner: RunnerLaunch): Record<string, string> {
  return Object.fromEntries(
    Object.entries(runner.env ?? {}).map(([targetName, value]) => [
      targetName,
      resolveRunnerEnvValue(value, runner, targetName),
    ]),
  );
}

export function provisionRunnerLaunch(
  runner: RunnerLaunch,
  baseAdapterLaunch?: AdapterLaunch,
): ProvisionedRunnerLaunch {
  if (runner.adapter !== runner.capabilityAgent) {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      `runner ${runner.runnerId} adapter/capability mismatch is unsupported`,
    );
  }

  const executor: Executor = {
    agent: runner.adapter,
    model: runner.model,
  };
  let adapterLaunch: AdapterLaunch | undefined;

  const runtime = getAdapterRuntime(runner.adapter);

  if (!runtime.permissionPolicies.includes(runner.permissionPolicy)) {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      `runner ${runner.runnerId} permission policy is unsupported by ${runner.adapter}`,
    );
  }

  assertNoUnauthorizedDangerousFlag(
    baseAdapterLaunch?.preArgs,
    runner.permissionPolicy,
    runner.adapter,
    runner.runnerId,
  );
  assertNoUnauthorizedDangerousFlag(
    baseAdapterLaunch?.postArgs,
    runner.permissionPolicy,
    runner.adapter,
    runner.runnerId,
  );

  if (runner.permissionPolicy === "dangerously_skip_permissions") {
    adapterLaunch = mergeAdapterLaunch(adapterLaunch, {
      preArgs: [DANGEROUS_SKIP_PERMISSIONS_FLAG],
    });
  }

  requireProviderSupported(
    runner.adapter,
    runner.provider.kind,
    `runner ${runner.runnerId} provider ${runner.provider.kind}`,
  );

  switch (runner.provider.kind) {
    case "anthropic":
      break;
    case "anthropic_compatible":
      executor.env = {
        ...(executor.env ?? {}),
        ...(runner.provider.baseUrl
          ? { ANTHROPIC_BASE_URL: runner.provider.baseUrl }
          : {}),
        ...(runner.provider.authTokenEnv
          ? {
              ANTHROPIC_AUTH_TOKEN: resolveEnvRef(
                runner.provider.authTokenEnv,
                `runner ${runner.runnerId} anthropic auth token`,
              ),
            }
          : {}),
      };
      break;
    case "openai":
      break;
    case "openai_compatible":
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        `runner ${runner.runnerId} provider openai_compatible requires Codex profile materialization before spawn`,
      );
    case "google_gemini":
      if (runner.provider.apiKeyEnv) {
        executor.env = {
          ...(executor.env ?? {}),
          GEMINI_API_KEY: resolveEnvRef(
            runner.provider.apiKeyEnv,
            `runner ${runner.runnerId} Gemini API key`,
          ),
        };
      }
      break;
    case "google_vertex":
      if (
        !runner.provider.apiKeyEnv &&
        (!runner.provider.projectId || !runner.provider.location)
      ) {
        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          `runner ${runner.runnerId} provider google_vertex requires either apiKeyEnv or projectId and location`,
        );
      }
      executor.env = {
        ...(executor.env ?? {}),
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        ...(runner.provider.projectId
          ? { GOOGLE_CLOUD_PROJECT: runner.provider.projectId }
          : {}),
        ...(runner.provider.location
          ? { GOOGLE_CLOUD_LOCATION: runner.provider.location }
          : {}),
        ...(runner.provider.apiKeyEnv
          ? {
              GOOGLE_API_KEY: resolveEnvRef(
                runner.provider.apiKeyEnv,
                `runner ${runner.runnerId} Vertex API key`,
              ),
            }
          : {}),
      };
      break;
    case "google_gateway":
      if (!runner.provider.baseUrl || !runner.provider.apiKeyEnv) {
        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          `runner ${runner.runnerId} provider google_gateway requires baseUrl and apiKeyEnv`,
        );
      }
      executor.env = {
        ...(executor.env ?? {}),
        GOOGLE_GEMINI_BASE_URL: runner.provider.baseUrl,
        GEMINI_API_KEY: resolveEnvRef(
          runner.provider.apiKeyEnv,
          `runner ${runner.runnerId} Gemini gateway API key`,
        ),
      };
      break;
    case "agent_native":
      break;
  }

  const runnerEnv = resolveRunnerEnv(runner);

  if (Object.keys(runnerEnv).length > 0) {
    executor.env = {
      ...(executor.env ?? {}),
      ...runnerEnv,
    };
  }

  // Preserve caller preArgs order before runner-injected flags (matching
  // web/lib/acp-runners/spawn-intent.ts) while baseAdapterLaunch env overrides.
  const mergedPreArgs = mergeArgs(
    baseAdapterLaunch?.preArgs,
    adapterLaunch?.preArgs,
  );

  return {
    executor,
    adapterLaunch: mergeAdapterLaunch(
      {
        ...(adapterLaunch?.env ? { env: adapterLaunch.env } : {}),
        ...(adapterLaunch?.postArgs
          ? { postArgs: adapterLaunch.postArgs }
          : {}),
        ...(mergedPreArgs ? { preArgs: mergedPreArgs } : {}),
      },
      baseAdapterLaunch
        ? {
            ...(baseAdapterLaunch.env ? { env: baseAdapterLaunch.env } : {}),
            ...(baseAdapterLaunch.postArgs
              ? { postArgs: baseAdapterLaunch.postArgs }
              : {}),
          }
        : undefined,
    ),
  };
}

export function effectiveStartSessionRequest(
  request: StartSessionRequest,
  options?: {
    readonly readOnlyCheckout?: boolean;
    readonly hasContextMounts?: boolean;
  },
): StartSessionRequest {
  const effective = (() => {
    if (!request.runner) {
      assertNoUnauthorizedDangerousFlag(
        request.adapterLaunch?.preArgs,
        "default",
        request.executor.agent,
        "legacy",
      );
      assertNoUnauthorizedDangerousFlag(
        request.adapterLaunch?.postArgs,
        "default",
        request.executor.agent,
        "legacy",
      );

      return request;
    }

    const provisioned = provisionRunnerLaunch(
      request.runner,
      request.adapterLaunch,
    );

    return {
      ...request,
      executor: provisioned.executor,
      adapterLaunch: provisioned.adapterLaunch,
    };
  })();

  const hasDangerousPermissions =
    effective.runner?.permissionPolicy === "dangerously_skip_permissions" ||
    (effective.adapterLaunch?.preArgs?.some(isDangerousSkipPermissionsArg) ??
      false) ||
    (effective.adapterLaunch?.postArgs?.some(isDangerousSkipPermissionsArg) ??
      false);

  if (hasDangerousPermissions) {
    const adapter = effective.executor.agent;
    const runtime = getAdapterRuntime(adapter);
    const blockedBySessionGate =
      effective.readOnlySession === true ||
      Boolean(effective.enforcementProfile);
    const blockedByUnmaterializedGate =
      runtime.readOnlyMaterializer === "none" &&
      (Boolean(effective.hooksConfig?.pathGuard) ||
        options?.readOnlyCheckout === true ||
        options?.hasContextMounts === true);

    if (blockedBySessionGate || blockedByUnmaterializedGate) {
      throw new SupervisorError(
        "PRECONDITION",
        `dangerously_skip_permissions is incompatible with active read-only or enforcement guards for ${adapter}`,
        {
          details: {
            reason: "dangerous_permissions_incompatible",
            adapter,
          },
        },
      );
    }
  }

  return effective;
}

/** Provision only the launch inputs already approved by the protected session owner. */
export function provisionProtectedCodexRequest(
  request: StartSessionRequest,
  approvedEnvironment: Readonly<Record<string, string>>,
): StartSessionRequest {
  const runner = request.runner;

  if (
    request.executor.agent !== "codex" ||
    (runner &&
      (runner.adapter !== "codex" ||
        runner.capabilityAgent !== "codex" ||
        runner.provider.kind !== "openai" ||
        runner.permissionPolicy !== "default")) ||
    request.adapterLaunch?.preArgs?.length ||
    request.adapterLaunch?.postArgs?.length
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Protected launch requires the reviewed offline Codex adapter",
      { details: { reason: "isolation_unavailable" } },
    );

  for (const layer of [
    request.executor.env,
    runner?.env,
    request.adapterLaunch?.env,
  ]) {
    for (const [name, value] of Object.entries(layer ?? {})) {
      if (
        value.startsWith("env:") ||
        !Object.hasOwn(approvedEnvironment, name) ||
        approvedEnvironment[name] !== value
      )
        throw new SupervisorError(
          "PRECONDITION",
          "The protected launch owner did not approve an adapter variable",
          { details: { reason: "isolation_unavailable", field: name } },
        );
    }
  }

  const effective = effectiveStartSessionRequest(request);

  return {
    ...effective,
    executor: { ...effective.executor, env: { ...approvedEnvironment } },
    adapterLaunch: undefined,
  };
}
