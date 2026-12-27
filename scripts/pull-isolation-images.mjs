import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { PGVECTOR_IMAGE } from "../web/test-support/pg-image.ts";

// Use the same Ryuk tag and registry overrides as Web's installed Testcontainers.
const requireWeb = createRequire(new URL("../web/package.json", import.meta.url));
const { getReaperImage } = requireWeb("testcontainers/build/reaper/reaper.js");

const RETRYABLE_PULL_FAILURE =
  /i\/o timeout|temporary failure in name resolution|server misbehaving|tls handshake timeout|client\.timeout exceeded|context deadline exceeded|connection reset by peer|unexpected eof|\beof\b|50[0234]\b|service unavailable|bad gateway|gateway timeout|toomanyrequests|\b429\b/iu;

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function pullPreflightImage(
  image,
  {
    maxAttempts = 4,
    baseDelayMs = 2_000,
    runPull = (target) =>
      spawnSync("docker", ["pull", "--quiet", target], { encoding: "utf8" }),
    sleep = sleepSync,
  } = {},
) {
  const started = performance.now();

  console.log(JSON.stringify({ event: "isolation-image-pull-start", image }));
  for (let attempt = 1; ; attempt += 1) {
    const result = runPull(image);

    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (!result.error && result.status === 0) {
      console.log(JSON.stringify({
        event: "isolation-image-pull-complete",
        image,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
      }));
      return;
    }

    const output = `${result.stderr ?? ""}\n${result.stdout ?? ""}\n${result.error?.message ?? ""}`;
    const retryable = attempt < maxAttempts && RETRYABLE_PULL_FAILURE.test(output);

    if (!retryable) {
      if (result.error) throw result.error;
      throw new Error(
        `Command failed: docker pull --quiet ${image} (exit ${result.status ?? result.signal})`,
      );
    }
    const delayMs = baseDelayMs * attempt;

    console.log(JSON.stringify({
      event: "isolation-image-pull-retry",
      image,
      attempt,
      maxAttempts,
      delayMs,
    }));
    sleep(delayMs);
  }
}

export function pullIsolationImages() {
  pullPreflightImage(PGVECTOR_IMAGE);
  pullPreflightImage(getReaperImage());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) pullIsolationImages();
