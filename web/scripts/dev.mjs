import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Next otherwise gives its dev child half of the host's RAM for JavaScript
// alone, leaving Turbopack's native allocations, Postgres and agents unbudgeted.
// Keep operator NODE_OPTIONS (including an explicit heap budget) authoritative.
const nodeOptions = process.env.NODE_OPTIONS ?? "";

if (!/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s|$)/u.test(nodeOptions)) {
  process.env.NODE_OPTIONS = `--max-old-space-size=1024 ${nodeOptions}`.trim();
}

const { values, positionals } = parseArgs({
  options: {
    port: { type: "string", short: "p" },
    hostname: { type: "string", short: "H" },
    turbopack: { type: "boolean" },
    turbo: { type: "boolean" },
    webpack: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
});

if (values.help) {
  process.stdout.write(
    "Usage: pnpm dev [directory] [--port PORT] [--hostname ADDRESS] [--turbopack | --webpack]\n",
  );
} else {
  if (positionals.length > 1)
    throw new Error("Provide at most one Web project directory");
  if (values.webpack && (values.turbo || values.turbopack))
    throw new Error("Choose one development bundler");
  const env = {
    ...process.env,
    NODE_ENV: "development",
    ...(values.port ? { PORT: values.port } : {}),
    ...(values.hostname ? { MAISTER_WEB_BIND_ADDRESS: values.hostname } : {}),
  };
  if (values.webpack) delete env.TURBOPACK;
  else env.TURBOPACK = "1";

  const entry = fileURLToPath(new URL("../server.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: positionals[0] ? resolve(positionals[0]) : process.cwd(),
    env,
    stdio: "inherit",
  });
  const stopOnInterrupt = () => child.kill("SIGINT");
  const stopOnTerminate = () => child.kill("SIGTERM");
  process.once("SIGINT", stopOnInterrupt);
  process.once("SIGTERM", stopOnTerminate);
  try {
    const [status] = await once(child, "exit");
    process.exitCode = status ?? 1;
  } finally {
    process.removeListener("SIGINT", stopOnInterrupt);
    process.removeListener("SIGTERM", stopOnTerminate);
  }
}
