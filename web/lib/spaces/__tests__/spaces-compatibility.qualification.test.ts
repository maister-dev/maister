import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";
import { z } from "zod";

import { startMainPostgresTestDb } from "@/test-support/pg-container";

const exec = promisify(execFile);
const sha = /^[a-f0-9]{40}$/u;
const tagPattern = /^[a-z0-9][a-z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
const outcomeSchema = z.enum(["passed", "guarded_refusal"]);
const receiptSchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  engine: z.string(),
  packageName: z.string(),
  outcome: outcomeSchema,
  refusal: z.string().nullable(),
  nativeInstallId: z.string().nullable(),
});
const minimalEnv = {
  NODE_ENV: "test" as const,
  PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LANG: "en_US.UTF-8",
};

async function git(repo: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args],
    {
      env: minimalEnv,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 90_000,
    },
  );

  return stdout.trim();
}

async function checkedOut(
  repo: string,
  ref: string,
  into: string,
): Promise<void> {
  await git(
    repo,
    "clone",
    "--quiet",
    "--no-checkout",
    "--shared",
    "--",
    repo,
    into,
  );
  await git(into, "checkout", "--quiet", "--detach", ref);
  expect(await git(into, "rev-parse", "HEAD")).toBe(ref);
}

it("QL-CRL-04 executes four native probes using the exact platform revisions and peeled package tags", async () => {
  const {
    MAISTER_SPACE_PLATFORM_BASELINE: baseline,
    MAISTER_SPACE_BASELINE_DEPS: baselineDeps,
    MAISTER_SPACE_CANDIDATE_DEPS: candidateDeps,
    MAISTER_SPACE_EXPECTED_OUTCOMES: rawExpectedOutcomes,
    MAISTER_SPACE_PLATFORM_CANDIDATE: candidate,
    MAISTER_SPACE_PACKAGE_REPO: packageRepo,
    MAISTER_SPACE_QUALIFICATION_REPORT: reportPath,
    MAISTER_SPACE_PACKAGE_BASELINE: oldTag,
    MAISTER_SPACE_PACKAGE_CANDIDATE: newTag,
    MAISTER_SPACE_QUALIFICATION_GENERATION: rawGeneration,
  } = process.env;

  if (
    !baseline ||
    !candidate ||
    baseline === candidate ||
    !sha.test(baseline) ||
    !sha.test(candidate) ||
    !packageRepo ||
    !oldTag ||
    !newTag ||
    oldTag === newTag ||
    !tagPattern.test(oldTag) ||
    !tagPattern.test(newTag)
  )
    throw new Error(
      "Set exact platform SHAs, the local package Git repository, and two explicit package tags",
    );
  const expected = z
    .tuple([outcomeSchema, outcomeSchema, outcomeSchema, outcomeSchema])
    .parse(rawExpectedOutcomes?.split(",").map((outcome) => outcome.trim()));
  const qualificationGeneration = z.coerce
    .number()
    .int()
    .positive()
    .parse(rawGeneration ?? 1);
  const webRoot = process.cwd();
  const platformRepo = resolve(webRoot, "..");

  const probeFilename = fileURLToPath(
    new URL("./spaces-compatibility.probe.ts", import.meta.url),
  );
  const root = await mkdtemp(join(tmpdir(), "maister-space-qualification-"));

  const reportRows: (z.infer<typeof receiptSchema> & {
    platformSha: string;
    tag: string;
    packagePeeledSha: string;
    qualificationGeneration: number;
    executedAt: string;
  })[] = [];

  try {
    const packages = new Map<string, { checkout: string; peeled: string }>();

    for (const [index, tag] of [oldTag, newTag].entries()) {
      expect(await git(packageRepo, "cat-file", "-t", `refs/tags/${tag}`)).toBe(
        "tag",
      );
      const peeled = await git(
        packageRepo,
        "rev-parse",
        "--verify",
        `refs/tags/${tag}^{commit}`,
      );

      expect(peeled).toMatch(sha);
      const checkout = join(root, `package-${index}`);

      await checkedOut(packageRepo, peeled, checkout);
      packages.set(tag, { checkout, peeled });
    }
    expect(packages.get(oldTag)?.peeled).not.toBe(packages.get(newTag)?.peeled);

    for (const [index, platformSha] of [baseline, candidate].entries()) {
      // This lane reuses only frozen dependencies that match the executed checkout.
      const dependencyRoot =
        (index === 0 ? baselineDeps : candidateDeps) ?? platformRepo;
      const installedLock = (
        await readFile(join(dependencyRoot, "pnpm-lock.yaml"), "utf8")
      ).trim();

      expect(
        await git(platformRepo, "show", `${platformSha}:pnpm-lock.yaml`),
      ).toBe(installedLock);
      const platform = join(root, `platform-${index}`);

      await checkedOut(platformRepo, platformSha, platform);
      await symlink(
        join(dependencyRoot, "node_modules"),
        join(platform, "node_modules"),
        "dir",
      );
      await symlink(
        join(dependencyRoot, "web", "node_modules"),
        join(platform, "web", "node_modules"),
        "dir",
      );
      const probe =
        "lib/spaces/__tests__/source-bound-candidate.qualification.test.ts";

      await mkdir(dirname(join(platform, "web", probe)), { recursive: true });
      await copyFile(probeFilename, join(platform, "web", probe));

      for (const [tag, pkg] of packages) {
        const pairRoot = await mkdtemp(join(root, "cell-"));
        const database = await startMainPostgresTestDb({
          databaseName: "space_native_compatibility",
        });

        try {
          await exec(
            process.execPath,
            [
              "node_modules/vitest/vitest.mjs",
              "run",
              "--project",
              "qualification",
              probe,
              "--maxWorkers=1",
            ],
            {
              cwd: join(platform, "web"),
              timeout: 120_000,
              maxBuffer: 2 * 1024 * 1024,
              env: {
                ...minimalEnv,
                MAISTER_SPACE_PROBE_ROOT: pairRoot,
                MAISTER_SPACE_PROBE_SOURCE: pkg.checkout,
                MAISTER_SPACE_PROBE_TAG: tag,
                MAISTER_SPACE_PROBE_DB: database.databaseUrl,
                MAISTER_SCHEDULER_TIMER_ENABLED: "false",
              },
            },
          );
          expect(await git(platform, "rev-parse", "HEAD")).toBe(platformSha);
          expect(await git(pkg.checkout, "rev-parse", "HEAD")).toBe(pkg.peeled);
          const report = receiptSchema.parse(
            JSON.parse(await readFile(join(pairRoot, "witness.json"), "utf8")),
          );

          expect(
            report.outcome,
            `Native probe for ${platformSha} and ${tag}`,
          ).toBe(expected[reportRows.length]);
          if (report.outcome === "passed") {
            expect(report.nativeInstallId).toBeTruthy();
            expect(report.refusal).toBeNull();
          } else {
            expect(report.nativeInstallId).toBeNull();
            expect(report.refusal).toBeTruthy();
          }
          reportRows.push({
            platformSha,
            tag,
            packagePeeledSha: pkg.peeled,
            qualificationGeneration,
            executedAt: new Date().toISOString(),
            ...report,
          });
        } finally {
          await database.stop();
        }
      }
    }
    expect(reportRows).toHaveLength(4);
    if (reportPath)
      await writeFile(reportPath, JSON.stringify(reportRows, null, 2) + "\n", {
        flag: "wx",
      });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
