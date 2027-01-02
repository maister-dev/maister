import type { AuthContext } from "./auth";
import type { DispatchError } from "./routing/dispatch-policy";
import type { HttpMethod } from "./routing/types";
import type { ToolSuccess } from "./rest";

import { z } from "zod";

import { resolveAuthHeader } from "./auth";
import { InvalidPathSegmentError } from "./path-segment";
import { callExt, readToolResponse, uncertainResponse } from "./rest";
import { resolveRouting, routeInstallationPage } from "./routing";
import {
  buildDispatchHeaders,
  validateDispatchArguments,
} from "./routing/dispatch-policy";
import { coerceNumericArgs } from "./routing/types";
import { questionOrigin, toolSpecForToolset } from "./specs";

export type { ToolSpec } from "./specs/types";
export {
  isToolInToolset,
  TOOL_SPECS,
  toolNamesForToolset,
  toolSpecForToolset,
} from "./specs";

type DispatchResult = ToolSuccess | DispatchError;

export async function dispatchTool(opts: {
  name: string;
  args: Record<string, unknown>;
  ctx: AuthContext;
  baseUrl: string;
  signal?: AbortSignal;
  onResponse?: (status: number, operationId?: string, memoryReceipt?: string) => void;
  toolset?: string;
  askHumanOrigin?: string;
  askHumanVersion?: string;
  nativeAskOwner?: string;
}): Promise<DispatchResult> {
  const { name, ctx, baseUrl, signal } = opts;

  const authHeader = resolveAuthHeader(ctx);

  if (!authHeader) {
    return {
      isError: true,
      status: 401,
      code: "UNAUTHENTICATED",
      message: "Missing bearer token",
    };
  }
  const origin = questionOrigin(opts.toolset, opts.askHumanOrigin);

  if (name === "ask_human" && origin === null) {
    return {
      isError: true,
      status: 403,
      code: "UNAUTHORIZED",
      message: "Invalid question origin for this toolset",
    };
  }

  // Coerce stringified numeric arguments BEFORE modular Zod validation so
  // LLMs emitting `"25"` for integer limits work uniformly across modular tools
  // (launch-admission and knowledge tools validate raw `opts.args` directly).
  const args = coerceNumericArgs(
    toolSpecForToolset(
      name,
      opts.toolset,
      opts.askHumanOrigin,
      opts.askHumanVersion,
      opts.nativeAskOwner,
    )?.inputSchema,
    opts.args,
  );

  const plan = validateDispatchArguments({
    name,
    rawArgs: opts.args,
    args,
    toolset: opts.toolset,
    nativeAskOwner: opts.nativeAskOwner,
  });

  if ("isError" in plan) return plan;

  const {
    normalizedArgs,
    contextKey,
    confirmation,
    installationPageData,
    repositoryRoute,
  } = plan;
  const scopedQuestion = name === "ask_human" && origin !== "task" && origin;
  let method: HttpMethod;
  let path: string;
  let body: unknown;

  try {
    const routed = scopedQuestion
      ? {
          method: "POST" as const,
          path: `/api/v1/ext/${origin}/human-asks`,
          body: normalizedArgs,
        }
      : confirmation
        ? {
            method: "POST" as const,
            path: "/api/v1/ext/librarian/cards",
            body: confirmation,
          }
        : installationPageData
          ? routeInstallationPage(name, installationPageData)
          : (repositoryRoute ?? resolveRouting(name, normalizedArgs));

    method = routed.method;
    path = routed.path;
    body = routed.body;
  } catch (err) {
    if (err instanceof InvalidPathSegmentError || err instanceof z.ZodError) {
      return {
        isError: true,
        status: 422,
        code: "CONFIG",
        message: "Invalid tool arguments",
      };
    }
    throw err;
  }

  const headers = buildDispatchHeaders({
    name,
    toolset: opts.toolset,
    normalizedArgs,
    contextKey,
    body,
  });
  const memoryRead = name === "memory_search" ||
    (name === "memory" && normalizedArgs.command === "view");

  if (memoryRead) headers["X-Maister-Memory-Receipt"] = "v1";

  if (
    contextKey !== undefined &&
    (typeof contextKey !== "string" ||
      contextKey.length > 256 ||
      !/^[ -~]+$/.test(contextKey) ||
      contextKey.trim().length === 0)
  ) {
    return {
      isError: true,
      status: 422,
      code: "CONFIG",
      message: "Invalid operationKey header value",
    };
  }

  let res: Response;

  try {
    res = await callExt({
      baseUrl,
      authHeader,
      method,
      path,
      body,
      headers,
      signal,
    });
  } catch {
    return uncertainResponse(0, method);
  }
  const id = res.headers.get("X-Maister-Operation-Id");
  const receipt = memoryRead && res.ok ? res.headers.get("X-Maister-Memory-Receipt") : null;

  opts.onResponse?.(
    res.status,
    id && z.uuid().safeParse(id).success ? id : undefined,
    receipt && receipt.length <= 2048 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(receipt)
      ? receipt : undefined,
  );

  return readToolResponse(res, name, method);
}
