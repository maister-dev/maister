import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** Exercise the compiled first-party facade. The model fixture never sees a DB or an approval decision. */
export async function reviewDeployment(
  connection,
  sessionId,
  target,
  relevant,
) {
  const fixture = fileURLToPath(
    new URL("../../../mcp/dist/main.js", import.meta.url),
  );
  if (
    !target ||
    target.args?.length !== 2 ||
    target.args[0] !== fixture ||
    target.args[1] !== "--stdio" ||
    (await realpath(target.command)) !== (await realpath(process.execPath))
  )
    throw new Error("The lesson fixture requires the compiled MAIster MCP");
  const env = Object.fromEntries(
    target.env.map(({ name, value }) => [name, value]),
  );
  const origin = new URL(env.MAISTER_API_BASE_URL);
  if (
    !["localhost", "127.0.0.1"].includes(origin.hostname) ||
    origin.protocol !== "http:" ||
    !env.MAISTER_PROJECT_TOKEN
  )
    throw new Error(
      "The lesson fixture requires a loopback MAIster server and assigned credential",
    );
  let work = "No matching convention.";
  if (relevant) {
    const client = new Client({ name: "assigned-lesson", version: "1" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [fixture, "--stdio"],
          env,
        }),
      );
      const toolCallId = randomUUID();
      const args = { command: "view", path: "/memories/deployment.md" };
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "memory",
          status: "in_progress",
          rawInput: args,
        },
      });
      const reply = await client.callTool({ name: "memory", arguments: args });
      await connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: reply.isError ? "failed" : "completed",
          rawOutput: reply,
          content: reply.content.map((content) => ({
            type: "content",
            content,
          })),
        },
      });
      if (!reply.isError) {
        const note = JSON.parse(reply.content[0].text);
        if (
          note.kind !== "note" ||
          note.content !== "Verify the release signature before deployment."
        )
          throw new Error(
            "The fixture received unapproved or unrelated memory",
          );
        work =
          "Release checklist: verify release signature, then deploy.\nApplied vault revision " +
          note.revisionId +
          " sha256:" +
          note.hash +
          ".";
      } else if (reply._meta?.httpStatus !== 404)
        throw new Error("The fixture could not inspect agent memory");
    } finally {
      await client.close();
    }
  }
  const report = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Prepared the release checklist.",
    work: { summary: work },
    verification: { reportedChecks: [] },
    limitations: [],
  };
  await connection.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "```json maister:output\n" + JSON.stringify(report) + "\n```",
      },
    },
  });
  return { stopReason: "end_turn" };
}
