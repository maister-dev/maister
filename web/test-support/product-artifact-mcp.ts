import { execFile } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import { promisify } from "node:util";

import { POST } from "@/app/api/v1/ext/runs/[runId]/product-artifacts/route";

const execute = promisify(execFile);

const callTool = `
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const client = new Client({ name: "product-artifact-fixture", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/main.js", "--stdio"],
  env: {
    MAISTER_API_BASE_URL: process.env.MAISTER_PRODUCT_FIXTURE_ORIGIN,
    MAISTER_PROJECT_TOKEN: process.env.MAISTER_PRODUCT_FIXTURE_TOKEN,
    MAISTER_MCP_TOOLSET: "product-artifact",
  },
});
try {
  await client.connect(transport);
  const result = await client.callTool({
    name: "product_artifact_publish",
    arguments: JSON.parse(process.argv[1]),
  });
  if (result.isError) throw new Error(result.content[0]?.text);
  process.stdout.write(result.content[0].text);
} finally {
  await transport.close();
}
`;

// Forward the built facade's HTTP request to the native authenticated handler.
async function servePublication(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const runId = /^\/api\/v1\/ext\/runs\/([^/]+)\/product-artifacts$/.exec(
    request.url ?? "",
  )?.[1];

  if (!runId || request.method !== "POST") {
    response.writeHead(404).end();

    return;
  }
  const chunks: Buffer[] = [];

  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const output = await POST(
    new Request(`http://127.0.0.1${request.url}`, {
      method: request.method,
      headers: {
        Authorization: request.headers.authorization ?? "",
        "Content-Type": request.headers["content-type"] ?? "application/json",
      },
      body: Buffer.concat(chunks).toString("utf8"),
    }),
    { params: Promise.resolve({ runId }) },
  );

  response.writeHead(output.status, Object.fromEntries(output.headers));
  response.end(await output.text());
}

export async function publishViaProductMcp(
  token: string,
  input: {
    runId: string;
    intentKey: string;
    title: string;
    html: string;
    resultId?: string;
    expectedRevisionId?: string;
  },
): Promise<unknown> {
  const server = createServer((request, response) => {
    void servePublication(request, response).catch((failure: unknown) => {
      response.destroy(
        failure instanceof Error ? failure : new Error(String(failure)),
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();

    if (!address || typeof address === "string")
      throw new Error("Publication fixture requires a TCP address");
    const { stdout } = await execute(
      process.execPath,
      ["--input-type=module", "--eval", callTool, "--", JSON.stringify(input)],
      {
        cwd: path.resolve("../mcp"),
        timeout: 15_000,
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          MAISTER_PRODUCT_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}`,
          MAISTER_PRODUCT_FIXTURE_TOKEN: token,
        },
      },
    );

    return JSON.parse(stdout) as unknown;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
