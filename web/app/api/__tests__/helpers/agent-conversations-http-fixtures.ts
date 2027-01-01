import type { Pool } from "pg";

import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { expect } from "vitest";

import { retryDigest } from "@/lib/agents/retry-digest";
import { raceBehindLock } from "@/test-support/fault-barriers";
import { expectWebApiContract } from "@/test-support/web-api-contract";

export const CONVERSATION_HTTP_ORIGIN = "http://localhost:3100";

export async function raceConfirmBehindLock(
  pool: Pool,
  turnId: string,
  key: string,
  submit: () => Promise<Response>,
): Promise<[Response, Response]> {
  const operationKey = retryDigest([
    "maister.project-agent-conversation.change.v1",
    turnId,
    key,
  ]);
  const settled = await raceBehindLock(
    pool,
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [operationKey],
    [submit, submit],
  );
  const responses = settled.map((result) => {
    if (result.status !== "fulfilled") throw result.reason;

    return result.value;
  });

  return [responses[0]!, responses[1]!];
}

export async function createConversationSessionCookie(
  secret: string,
  id: string,
): Promise<string> {
  const salt = "authjs.session-token";
  const value = await encode({
    secret,
    salt,
    token: { id, authProvider: "credentials" },
  });

  return `${salt}=${value}`;
}

export function createConversationRequest(
  path: string,
  init: ConstructorParameters<typeof NextRequest>[1],
): NextRequest {
  return new NextRequest(new URL(path, CONVERSATION_HTTP_ORIGIN), init);
}

export async function expectConversationJson(
  response: Response,
  status: number,
  contract: string,
): Promise<unknown> {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie, Authorization");
  const body: unknown = await response.json();

  expectWebApiContract(contract, body);

  return body;
}

export async function expectConversationRefusal(
  response: Response,
  status: number,
  code: string,
  reason: string,
): Promise<void> {
  const body = await expectConversationJson(
    response,
    status,
    "ProjectAgentConversationErrorBody",
  );

  expect(body).toEqual({
    code,
    message: expect.any(String),
    details: { reason },
  });
  expect(JSON.stringify(body)).not.toContain("PRIVATE");
}

export async function readHiddenConversationResponse(
  response: Response,
): Promise<{ headers: [string, string][]; bytes: string }> {
  const bytes = await response.clone().text();

  await expectConversationJson(
    response,
    404,
    "ProjectAgentConversationNotFoundBody",
  );

  return { headers: [...response.headers.entries()], bytes };
}
