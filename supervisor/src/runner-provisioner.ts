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

function mergePreArgs(
  base: readonly string[] | undefined,
  patch: readonly string[] | undefined,
): string[] | undefined {
  if (!base && !patch) return undefined;
  const merged = [...(base ?? [])];

  for (const arg of patch ?? []) {
    if (arg === DANGEROUS_SKIP_PERMISSIONS_FLAG && merged.includes(arg)) {
      continue;
    }
    merged.push(arg);
  }

  return merged;
}

function mergeAdapterLaunch(
  base: AdapterLaunch | undefined,
  patch: AdapterLaunch | undefined,
): AdapterLaunch | undefined {
  const preArgs = mergePreArgs(base?.preArgs, patch?.preArgs);
  const merged: AdapterLaunch = {
    ...(base?.env || patch?.env
      ? { env: { ...(base?.env ?? {}), ...(patch?.env ?? {}) } }
      : {}),
    ...(preArgs ? { preArgs } : {}),
    ...(base?.postArgs || patch?.postArgs
      ? { postArgs: [...(base?.postArgs ?? []), ...(patch?.postArgs ?? [])] }
      : {}),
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

  return {
    executor,
    adapterLaunch: mergeAdapterLaunch(adapterLaunch, baseAdapterLaunch),
  };
}

export function effectiveStartSessionRequest(
  request: StartSessionRequest,
): StartSessionRequest {
  if (!request.runner) return request;

  const provisioned = provisionRunnerLaunch(
    request.runner,
    request.adapterLaunch,
  );

  return {
    ...request,
    executor: provisioned.executor,
    adapterLaunch: provisioned.adapterLaunch,
  };
}
