const { createConnection } = require("node:net");
const { isAbsolute } = require("node:path");

const path = process.argv[2];

if (process.argv.length !== 3 || !path || !isAbsolute(path)) {
  process.stderr.write("Invalid protected MCP IPC endpoint\n");
  process.exitCode = 1;
} else {
  const channel = createConnection({ path });
  function finish(error) {
    if (error) process.exitCode = 1;
    process.stdin.pause();
    channel.destroy();
  }

  process.stdin.on("error", finish);
  process.stdout.on("error", finish);
  channel.on("error", finish);
  channel.on("close", () => finish());
  process.stdin.pipe(channel);
  channel.pipe(process.stdout, { end: false });
}
