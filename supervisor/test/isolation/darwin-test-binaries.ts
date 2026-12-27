import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const inFlight = new Map<string, Promise<string>>();

export type CompileDarwinBinaryInput = Readonly<{
  source: string | URL;
  additionalSources?: readonly URL[];
  output?: string;
  flags?: readonly string[];
  compiler?: string;
  timeoutMs?: number;
}>;

function cacheRoot(): string {
  return (
    process.env.MAISTER_DARWIN_TEST_BINARY_CACHE_DIR ||
    join(tmpdir(), `maister-darwin-test-binaries-${process.getuid?.() ?? "u"}`)
  );
}

async function ensureCompiled(input: {
  sourcePath: string;
  additionalSources: readonly string[];
  flags: readonly string[];
  compiler: string;
  timeoutMs: number;
}): Promise<string> {
  const sources = [input.sourcePath, ...input.additionalSources];
  const hash = createHash("sha256")
    .update(process.platform)
    .update("\0")
    .update(process.arch)
    .update("\0")
    .update(input.compiler)
    .update("\0")
    .update(input.flags.join("\0"));

  // Hash each translation unit after clang resolves its transitive includes.
  // Linker flags such as -lbsm are unused only during preprocessing.
  for (const source of sources) {
    const { stdout } = await execute(
      input.compiler,
      [...input.flags, "-E", "-P", "-Qunused-arguments", source],
      { timeout: input.timeoutMs, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
    );

    hash.update("\0").update(stdout);
  }
  const digest = hash.digest("hex");

  const existing = inFlight.get(digest);

  if (existing) return existing;

  const promise = (async () => {
    const dir = cacheRoot();
    const cached = join(dir, digest);

    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      const info = await stat(cached);

      if (info.isFile() && info.size > 0) return cached;
    } catch {
      // Cache miss; compile below.
    }

    const temporary = `${cached}.${process.pid}.${randomUUID()}.tmp`;

    try {
      await execute(
        input.compiler,
        [...input.flags, ...sources, "-o", temporary],
        { timeout: input.timeoutMs },
      );
      await chmod(temporary, 0o755);
      await rename(temporary, cached);

      return cached;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  })();

  inFlight.set(digest, promise);
  try {
    return await promise;
  } catch (error) {
    inFlight.delete(digest);
    throw error;
  }
}

export async function compileDarwinBinary(
  input: CompileDarwinBinaryInput,
): Promise<string> {
  const sourcePath =
    input.source instanceof URL ? fileURLToPath(input.source) : input.source;
  const compiler = input.compiler ?? "/usr/bin/clang";
  const flags = input.flags ?? ["-Wall", "-Wextra", "-Werror"];
  const timeoutMs = input.timeoutMs ?? 20_000;
  const cached = await ensureCompiled({
    sourcePath,
    additionalSources: (input.additionalSources ?? []).map((url) => fileURLToPath(url)),
    flags,
    compiler,
    timeoutMs,
  });

  if (!input.output) return cached;

  await mkdir(dirname(input.output), { recursive: true, mode: 0o700 });
  await copyFile(cached, input.output);
  await chmod(input.output, 0o755);

  return input.output;
}

export function compileColdDarwinGate(output: string): Promise<string> {
  return compileDarwinBinary({
    source: new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
    additionalSources: [new URL("../fixtures/darwin-cold-gate.c", import.meta.url)],
    output,
  });
}
