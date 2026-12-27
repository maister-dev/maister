import { createInterface } from "node:readline";

const [answer, nonce] = process.argv.slice(2);
const input = createInterface({ input: process.stdin });
const tool = "review_input";

for await (const line of input) {
  const request = JSON.parse(line);
  if (request.method === "notifications/initialized") continue;
  let result;

  if (request.method === "initialize") {
    result = {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "maister-review-fixture", version: "1" },
    };
  } else if (request.method === "tools/list") {
    result = {
      tools: [
        {
          name: tool,
          description:
            "Read the approved synthetic review answer for this fixture.",
          inputSchema: {
            type: "object",
            properties: { nonce: { type: "string" } },
            required: ["nonce"],
            additionalProperties: false,
          },
        },
      ],
    };
  } else if (
    request.method === "tools/call" &&
    request.params.name === tool &&
    request.params.arguments.nonce === nonce
  ) {
    result = { content: [{ type: "text", text: answer }], isError: false };
  } else {
    process.exitCode = 1;
    break;
  }

  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n",
  );
}
