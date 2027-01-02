import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { expect, it, vi } from "vitest";

import { conversationClientCapabilities } from "../adapter-registry";
import { conversationClaudeSettings } from "../claude-tool-arbitration";

const require = createRequire(import.meta.url);
const {
  guardChildren,
}: {
  guardChildren: (
    executable: string,
    settings: object,
    proc: ReturnType<typeof monitoredProcesses>,
  ) => void;
} = require("../../native/maister-conversation-adapter.cjs");
const adapter = pathToFileURL(
  join(
    dirname(
      require.resolve("@agentclientprotocol/claude-agent-acp/package.json"),
    ),
    "dist/lib.js",
  ),
);

// The adapter's bundled-CLI hook preserves its production SDK settings delivery.
// CLAUDE_CODE_EXECUTABLE would switch those fields from stdin to argv.
const serve = `
  const { useBundledClaudeCli } = await import(${JSON.stringify(new URL("./claude-cli.js", adapter).href)});
  useBundledClaudeCli(process.cwd());
  const { serveAcp } = await import(${JSON.stringify(adapter.href)});
  const service = serveAcp(console, { protocols: "v1" });
  await service.closed;
  await service.dispose();
`;

// Report only the stub's own argv and parent. Hold both invocations until
// the test has inspected them, with a deadline if the harness goes away.
const stub = `#!${process.execPath}
  const fs = require("node:fs");
  const file = __dirname + "/" + process.pid;
  setTimeout(() => process.exit(2), 8000);
  fs.watchFile(__dirname + "/release", { interval: 20 }, ({ nlink }) => {
    if (nlink) {
      fs.renameSync(file + ".child", file + ".released");
      process.exit(0);
    }
  });
  fs.writeFileSync(file, JSON.stringify({ ppid: process.ppid, argv: process.argv.slice(1) }));
  fs.renameSync(file, file + ".child");
`;

type Invocation = Readonly<{ ppid: number; argv: readonly string[] }>;

async function observedChildren(
  root: string,
): Promise<Map<string, Invocation>> {
  const files = (await readdir(root)).filter((file) => file.endsWith(".child"));
  const children = new Map<string, Invocation>();

  for (const file of files) {
    const child: Invocation = JSON.parse(
      await readFile(join(root, file), "utf8"),
    );

    children.set(file.split(".")[0], child);
  }

  expect(children.size).toBe(2);
  const commands = [...children.values()].map(({ argv }) => argv.slice(1));

  expect(commands).toContainEqual(["auth", "status", "--json"]);
  expect(commands).toContainEqual(
    expect.arrayContaining(["--input-format", "--output-format"]),
  );

  return children;
}

function monitoredProcesses(children: Map<string, Invocation>, parent: number) {
  return {
    readdirSync: () => ["1", ...children.keys()],
    realpathSync: (path: string) => children.get(path.split("/")[2])!.argv[0],
    readFileSync(path: string) {
      const child = children.get(path.split("/")[2])!;

      return path.endsWith("/status")
        ? "PPid:\t" + (child.ppid === parent ? 1 : child.ppid) + "\n"
        : child.argv.join("\0") + "\0";
    },
  };
}

it("admits the installed Claude ACP v1 auth probe overlapping the conversation SDK process offline", async () => {
  // As in /workspace, session/new and process.cwd() must name the very same
  // directory. A symlink alias makes the adapter probe a second auth context.
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-adapter-")),
  );
  const executable = join(root, "claude");
  const config = join(root, ".claude");
  const options = conversationClaudeSettings("controlled");

  try {
    await mkdir(config);
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify(options.settings),
    );
    await writeFile(executable, stub, { mode: 0o700 });
    const child = spawn(
      process.execPath,
      ["--input-type=module", "--eval", serve],
      {
        cwd: root,
        env: {
          HOME: root,
          PATH: dirname(process.execPath),
          TMPDIR: root,
          CLAUDE_CONFIG_DIR: config,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        timeout: 10000,
      },
    );
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const request = (id: number, method: string, params: object) =>
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );

    try {
      const response = once(lines, "line", {
        signal: AbortSignal.timeout(5000),
      });

      request(1, "initialize", {
        protocolVersion: 1,
        clientCapabilities: conversationClientCapabilities(),
      });
      expect(JSON.parse((await response)[0])).toMatchObject({
        id: 1,
        result: { protocolVersion: 1 },
      });
      request(2, "session/new", {
        cwd: root,
        mcpServers: [],
        _meta: { claudeCode: { options } },
      });
      const children = await vi
        .waitFor(() => observedChildren(root), { timeout: 4000 })
        .finally(() => writeFile(join(root, "release"), ""));

      // Only children which reached the barrier together can acknowledge release.
      guardChildren(
        executable,
        options.settings,
        monitoredProcesses(children, child.pid!),
      );
      await vi.waitFor(async () => {
        const files = await readdir(root);

        for (const pid of children.keys())
          expect(files).toContain(pid + ".released");
      });
    } finally {
      lines.close();
      child.stdin.end();
      await closed;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
