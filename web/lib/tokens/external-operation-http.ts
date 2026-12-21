import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { OperationTuple } from "./external-operation-key";

import { NextResponse } from "next/server";

import {
  lookupExternalOperation,
  resolveExternalOperationScope,
} from "./external-operation";
import { operationTuple } from "./external-operation-key";
import { handleOwnedExt } from "./owned-ext-handler";

import { readBoundedStreamBytes } from "@/lib/auth/http-body";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";

const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };

async function parseLookup(req: Request): Promise<OperationTuple> {
  if (
    req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    throw new MaisterError("CONFIG", "Expected application/json", {
      details: { status: 415 },
    });
  const bytes = await readBoundedStreamBytes(req.body, 8192);

  if (!bytes)
    throw new MaisterError("CONFIG", "Operation selector is too large", {
      details: { status: 413 },
    });
  let input: unknown;

  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError))
      throw error;
    throw new MaisterError("CONFIG", "Invalid JSON selector", {
      details: { status: 400 },
    });
  }
  const parsed = operationTuple.safeParse(input);

  if (!parsed.success)
    throw new MaisterError(
      "CONFIG",
      "Supply kind, version, destination and key",
    );

  return parsed.data;
}

function failure(error: unknown): NextResponse {
  if (!isMaisterError(error)) throw error;
  if (
    error.code === "UNAUTHORIZED" ||
    error.details?.reason === "run_unavailable"
  )
    return NextResponse.json(
      { code: "NOT_FOUND", message: "Operation not found" },
      { status: 404, headers },
    );
  const status =
    error.code === "CONFIG" ? Number(error.details?.status ?? 422) : 409;

  return NextResponse.json(
    { code: error.code, message: error.message },
    { status, headers },
  );
}

export function operationResponse(
  request: Request,
  operationId?: string,
): Promise<NextResponse> {
  let selector: string | OperationTuple | undefined;

  return handleOwnedExt(
    request,
    {
      endpoint:
        operationId === undefined
          ? "POST /api/v1/ext/operations/lookup"
          : "GET /api/v1/ext/operations/[operationId]",
      method: request.method,
      publicCredentials: ["P", "U", "S"],
      scopeLabel: "original-operation-grants",
      resolveScopeLabel: async ({ actor }) => {
        selector = operationId ?? (await parseLookup(request));

        if (
          typeof selector === "string" &&
          (!selector || selector.length > 256)
        )
          throw new MaisterError("CONFIG", "Invalid operation ID");

        return resolveExternalOperationScope(getDb(), actor, selector);
      },
    },
    async ({ actor }) => {
      if (selector === undefined)
        throw new MaisterError("UNAUTHORIZED", "Operation was not authorized");
      const { result } = await getDb().transaction((tx: Db) =>
        lookupExternalOperation(tx, actor, selector!),
      );

      return NextResponse.json(result, { headers });
    },
    failure,
  );
}
