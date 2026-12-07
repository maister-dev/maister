// DIAG-02 / DIAG-05 / DIAG-07 wiring and DIAG-10 (ADR-224) — supervisor
// `GET /diagnostics` serves the snapshot policy through the real Fastify
// routes. The policy permutations are unit-proven in diagnostics-cache.test.ts;
// this file only proves the route is wired to it. Adapter overrides point at
// shim executables that count every `--version` probe they answer.
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { writeAdapterSmokeCache } from "../adapter-smoke-cache";

import { bootHost, type BootedHost } from "./_fixtures/boot-host";

const PROBED = ["GEMINI", "OPENCODE", "MIMO", "AGY"] as const;

let host: BootedHost;
let shimDir: string;
let counterFile: string;
const previousEnv: Record<string, string | undefined> = {};

async function probeCount(): Promise<number> {
  const text = await readFile(counterFile, "utf8").catch(() => "");

  return text.split("\n").filter(Boolean).length;
}

beforeAll(async () => {
  shimDir = await mkdtemp(join(tmpdir(), "diag-shim-"));
  counterFile = join(shimDir, "probes.log");
  for (const adapter of PROBED) {
    const envName = `MAISTER_ADAPTER_BINARY_${adapter}`;
    const shim = join(shimDir, adapter.toLowerCase());

    previousEnv[envName] = process.env[envName];
    await writeFile(
      shim,
      `#!/bin/sh\necho "${adapter}" >> "${counterFile}"\necho "${adapter.toLowerCase()} 9.9.9"\n`,
      "utf8",
    );
    await chmod(shim, 0o755);
    // Warm each shim once outside the 1 s version-probe budget: on macOS the
    // first execve of a newly written script can exceed 1 s under OS scanning,
    // while subsequent spawns finish in a few milliseconds.
    spawnSync(shim, ["--version"], { stdio: "ignore" });
    process.env[envName] = shim;
  }
});

afterAll(async () => {
  for (const adapter of PROBED) {
    const envName = `MAISTER_ADAPTER_BINARY_${adapter}`;
    const prev = previousEnv[envName];

    if (prev === undefined) delete process.env[envName];
    else process.env[envName] = prev;
  }
  await rm(shimDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await rm(counterFile, { force: true });
  host = await bootHost();
});

afterEach(async () => {
  await host.stop();
});

describe("GET /diagnostics snapshot wiring", () => {
  it("DIAG-02 ten concurrent requests probe each adapter once and return one body", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => fetch(`${host.url}/diagnostics`)),
    );
    const bodies = await Promise.all(responses.map((res) => res.text()));

    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(new Set(bodies).size).toBe(1);
    expect(await probeCount()).toBe(PROBED.length);
    const parsed = JSON.parse(bodies[0]!) as {
      adapters: Array<{ id: string; available: boolean; version: string | null }>;
    };
    expect(parsed.adapters.find((a) => a.id === "agy")).toMatchObject({
      id: "agy",
      available: true,
      version: "agy 9.9.9",
    });
  });

  it("DIAG-05 refresh=1 probes the host again inside the TTL", async () => {
    await fetch(`${host.url}/diagnostics`);
    await fetch(`${host.url}/diagnostics`);
    expect(await probeCount()).toBe(PROBED.length);

    const forced = await fetch(`${host.url}/diagnostics?refresh=1`);

    expect(forced.status).toBe(200);
    expect(await probeCount()).toBe(PROBED.length * 2);
  });

  it("DIAG-07 a smoke-cache rewrite makes the next plain request probe again", async () => {
    await fetch(`${host.url}/diagnostics`);
    await fetch(`${host.url}/diagnostics`);
    expect(await probeCount()).toBe(PROBED.length);

    await writeAdapterSmokeCache(
      join(host.runtimeRoot, "adapter-smoke-cache.json"),
      [{ adapter: "codex", status: "ok", protocolVersion: 1, runnerProfileDigest: "c".repeat(64) }],
    );
    const res = await fetch(`${host.url}/diagnostics`);
    const body = (await res.json()) as {
      adapters: Array<{ id: string; smoke: { status: string; attestedRunnerProfiles?: unknown } }>;
    };

    expect(await probeCount()).toBe(PROBED.length * 2);
    expect(body.adapters.find((a) => a.id === "codex")?.smoke).toMatchObject({
      status: "not_required",
      attestedRunnerProfiles: [{ profileDigest: "c".repeat(64), checkedAt: expect.any(String) }],
    });
  });

  it("DIAG-07 a smoke-cache stat failure other than a missing file is logged at WARN and treated as absent", async () => {
    await host.stop();
    const warnings: Record<string, unknown>[] = [];

    host = await bootHost({
      logger: pino(
        { level: "warn" },
        {
          write(line) {
            warnings.push(JSON.parse(line) as Record<string, unknown>);
          },
        },
      ),
    });
    expect((await fetch(`${host.url}/diagnostics`)).status).toBe(200);

    // A link that points at itself: stat() fails with ELOOP, which is not ENOENT
    // for root and non-root users alike.
    await symlink(
      "adapter-smoke-cache.json",
      join(host.runtimeRoot, "adapter-smoke-cache.json"),
    );

    expect((await fetch(`${host.url}/diagnostics`)).status).toBe(200);
    expect(warnings).toContainEqual(
      expect.objectContaining({ err: expect.stringContaining("ELOOP") }),
    );
  });

  it.each(["refresh=yes", "refresh=1&refresh=1", "refresh="])(
    "DIAG-10 %s answers 409 PRECONDITION and probes nothing",
    async (query) => {
      const res = await fetch(`${host.url}/diagnostics?${query}`);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "diagnostics_query_invalid" },
      });
      expect(await probeCount()).toBe(0);
    },
  );

  it("marks agy unavailable on non-zero --version, allow-lists probe env, redacts/bounds stderr, handles timeout/signal/directory", async () => {
    const failingShim = join(shimDir, "agy-fail");
    const slowShim = join(shimDir, "agy-slow");
    const signalShim = join(shimDir, "agy-signal");
    const prevAgy = process.env.MAISTER_ADAPTER_BINARY_AGY;
    const prevToken = process.env.MAISTER_PROJECT_TOKEN;
    const prevProviderKey = process.env.ANTHROPIC_API_KEY;
    const tokenSentinel = "mai_probe_secret_sentinel_12345678901234567890";
    const providerKeySentinel = "sk-ant-api03-probe-provider-secret";

    await writeFile(
      failingShim,
      [
        "#!/bin/sh",
        'printf "leaked_token=%s provider=%s Authorization: Bearer sk-secret-token-value %s\\n" "${MAISTER_PROJECT_TOKEN:-STRIPPED}" "${ANTHROPIC_API_KEY:-STRIPPED}" "$(head -c 2000 /dev/zero | tr "\\0" "x")" >&2',
        "exit 2",
      ].join("\n"),
      "utf8",
    );
    await writeFile(slowShim, "#!/bin/sh\nsleep 5\n", "utf8");
    await writeFile(signalShim, "#!/bin/sh\nkill -KILL $$\n", "utf8");
    await chmod(failingShim, 0o755);
    await chmod(slowShim, 0o755);
    await chmod(signalShim, 0o755);
    spawnSync(failingShim, ["--version"], { stdio: "ignore" });
    spawnSync(signalShim, ["--version"], { stdio: "ignore" });
    process.env.MAISTER_ADAPTER_BINARY_AGY = failingShim;
    process.env.MAISTER_PROJECT_TOKEN = tokenSentinel;
    process.env.ANTHROPIC_API_KEY = providerKeySentinel;
    try {
      const res = await fetch(`${host.url}/diagnostics?refresh=1`);
      const body = (await res.json()) as {
        adapters: Array<{
          id: string;
          available: boolean;
          version: string | null;
          error: string | null;
        }>;
      };
      const agy = body.adapters.find((a) => a.id === "agy");

      expect(res.status).toBe(200);
      expect(agy).toMatchObject({
        id: "agy",
        available: false,
        version: null,
        error: expect.stringContaining("exited 2"),
      });
      expect(agy?.error).toContain("leaked_token=STRIPPED");
      expect(agy?.error).toContain("provider=STRIPPED");
      expect(agy?.error).not.toContain(tokenSentinel);
      expect(agy?.error).not.toContain(providerKeySentinel);
      expect(agy?.error).not.toContain("sk-secret-token-value");
      expect((agy?.error ?? "").length).toBeLessThanOrEqual(600);

      // Signal-killed version probe reports signal cleanly (never "exited null").
      process.env.MAISTER_ADAPTER_BINARY_AGY = signalShim;
      const sigRes = await fetch(`${host.url}/diagnostics?refresh=1`);
      const sigBody = (await sigRes.json()) as typeof body;
      const sigAgy = sigBody.adapters.find((a) => a.id === "agy");

      expect(sigAgy).toMatchObject({
        id: "agy",
        available: false,
        version: null,
        error: expect.stringContaining("killed by SIGKILL"),
      });

      // Directory override must be rejected as not executable.
      process.env.MAISTER_ADAPTER_BINARY_AGY = shimDir;
      const dirRes = await fetch(`${host.url}/diagnostics?refresh=1`);
      const dirBody = (await dirRes.json()) as typeof body;
      const dirAgy = dirBody.adapters.find((a) => a.id === "agy");

      expect(dirAgy).toMatchObject({
        id: "agy",
        available: false,
        error: expect.stringContaining("not executable"),
      });

      // Hung version probe times out cleanly within ~1 s.
      process.env.MAISTER_ADAPTER_BINARY_AGY = slowShim;
      const slowRes = await fetch(`${host.url}/diagnostics?refresh=1`);
      const slowBody = (await slowRes.json()) as typeof body;
      const slowAgy = slowBody.adapters.find((a) => a.id === "agy");

      expect(slowAgy).toMatchObject({
        id: "agy",
        available: false,
        version: null,
        error: "version probe timed out",
      });
    } finally {
      if (prevAgy === undefined) delete process.env.MAISTER_ADAPTER_BINARY_AGY;
      else process.env.MAISTER_ADAPTER_BINARY_AGY = prevAgy;
      if (prevToken === undefined) delete process.env.MAISTER_PROJECT_TOKEN;
      else process.env.MAISTER_PROJECT_TOKEN = prevToken;
      if (prevProviderKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevProviderKey;
    }
  });
});
