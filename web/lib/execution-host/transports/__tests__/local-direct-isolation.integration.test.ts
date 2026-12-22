import type { CreateSessionPayload } from "../../contracts";

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";

import { expect, it, vi } from "vitest";
import { parse } from "yaml";

import { EXECUTION_HOST_KEY_HEADER } from "../../../../../runtime/execution-host-address";
import { readWssCommand } from "../../../../../runtime/execution-host-control";
import { asAssignmentId, asCommandId } from "../../types";
import { createLocalDirectTransport } from "../local-direct";

const examples = parse(
  readFileSync(
    new URL(
      "../../../../../docs/api/execution-isolation.schema.yaml",
      import.meta.url,
    ),
    "utf8",
  ),
)["x-examples"];
const frame = readWssCommand(examples.protectedCreate.wssCommand);

if (frame.payload.operation !== "createSession")
  throw new Error("Expected a protected session create contract example");

const [wire] = frame.payload.arguments;
const envelope = {
  ...wire,
  command: { ...wire.command, id: asCommandId(wire.command.id) },
  fence: {
    ...wire.fence,
    assignmentId: asAssignmentId(wire.fence.assignmentId),
  },
  // readWssCommand validates create payloads but exposes the generic wire record.
  payload: wire.payload as unknown as CreateSessionPayload,
};
const protectedReply: unknown = examples.protectedCreate.response.body;

it.each(["local", "addressed"] as const)(
  "IT-EDGE-ISO-16 carries the protected payload and reply over %s direct HTTP",
  async (mode) => {
    const requests: {
      method?: string;
      path?: string;
      hostKey?: string;
      body?: unknown;
    }[] = [];
    const server = createServer(async (request, response) => {
      const raw = await buffer(request);
      const header = request.headers[EXECUTION_HOST_KEY_HEADER];

      requests.push({
        method: request.method,
        path: request.url,
        hostKey: typeof header === "string" ? header : undefined,
        body: raw.length ? JSON.parse(raw.toString()) : undefined,
      });
      if (request.method === "GET") {
        response
          .writeHead(200, {
            "content-type": "application/json",
            "x-maister-session-ownership-version": "1",
          })
          .end("[]");
      } else {
        response
          .writeHead(201, { "content-type": "application/json" })
          .end(JSON.stringify(protectedReply));
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      const address = server.address();

      if (!address || typeof address === "string")
        throw new Error("Missing HTTP fixture port");

      const url = `http://127.0.0.1:${address.port}`;
      const hostKey = mode === "addressed" ? envelope.fence.hostKey : undefined;

      if (mode === "local") vi.stubEnv("MAISTER_SUPERVISOR_URL", url);
      const transport = createLocalDirectTransport(
        hostKey ? { endpoint: { url, hostKey } } : {},
      );

      await expect(transport.createSession(envelope)).resolves.toEqual(
        protectedReply,
      );
      expect(requests).toEqual([
        {
          method: "GET",
          path: `/sessions?runId=${envelope.fence.runId}`,
          hostKey,
          body: undefined,
        },
        { method: "POST", path: "/sessions", hostKey, body: envelope },
      ]);
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
