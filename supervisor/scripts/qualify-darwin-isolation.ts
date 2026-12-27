import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Stats } from "node:fs";
import type { InstalledDarwinLaunchControl } from "./isolation/darwin-launch";

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { z } from "zod";

import { verifySupervisorArchive } from "../../runtime/supervisor-release-verification.mjs";
import { readSupervisorRelease } from "../src/release-manifest";
import { prepareSeatbeltProfile } from "../src/seatbelt-profile";

import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
} from "./isolation/darwin-launch";

const qualificationTimeoutMs = 30_000;
const stoppedWorkloadStatus = 137;
const installation = "/opt/maister-supervisor";
const workloadUser = "_maisterworkload";
const managerState = "/private/var/db/maister-supervisor-workload";
const connectorState = "/private/var/db/maister-supervisor-connector";
const gateEntry = "runtime/maister-seatbelt-exec";
const fixtureEntry = "runtime/maister-darwin-package-probe";
const probeEntry = "supervisor/dist/qualify-darwin-isolation.mjs";
const manifestEntry = "supervisor/release-manifest.json";
const egressPeerEntry = "runtime/maister-darwin-egress-peer";
const mcpStdioEntry = "supervisor/dist/protected-mcp-stdio.cjs";
const signedEntries = [
  gateEntry,
  fixtureEntry,
  probeEntry,
  manifestEntry,
  egressPeerEntry,
  mcpStdioEntry,
] as const;
const launchctl = "/bin/launchctl";
const fixtureSides = ["a", "b"] as const;

type Side = (typeof fixtureSides)[number];
type ProbeMode = Parameters<typeof startDarwinIsolationProbe>[0]["mode"];
type Probe = Awaited<ReturnType<typeof startDarwinIsolationProbe>>;
type RootControl = InstalledDarwinLaunchControl;

const executionArgs = (
  root: string,
  side: Side,
  installed: boolean,
): readonly string[] => [
  join(root, side + ".txt"),
  join(root, (side === "a" ? "b" : "a") + ".txt"),
  side,
  ...(installed ? [managerState, connectorState] : []),
];
const fixturePath = (gate: string): string =>
  join(dirname(gate), "maister-darwin-package-probe");

function run(command: string, args: readonly string[]): string {
  return execFileSync(command, args, {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function digest(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function uid(): number {
  const current = process.getuid?.();

  if (current === undefined || current !== process.geteuid?.())
    throw new Error(
      "The qualification requires one non-transitional POSIX identity",
    );

  return current;
}

async function assertCanOpenDirectory(path: string): Promise<void> {
  assert.equal(await realpath(path), path);
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );

  await directory.close();
}

function assertRetired(pid: number): void {
  assert.throws(
    () => process.kill(pid, 0),
    { code: "ESRCH" },
    "Fixture process survived retirement",
  );
}

const receiptSchema = z
  .object({
    workloadUid: z.number().int().positive(),
    scopes: z
      .array(
        z
          .object({
            side: z.enum(fixtureSides),
            profileSha256: z.string().regex(/^[a-f0-9]{64}$/u),
            gatePid: z.number().int().positive(),
            workloadPid: z.number().int().positive(),
            exitCode: z.literal(stoppedWorkloadStatus),
            retired: z.literal(true),
          })
          .strict(),
      )
      .length(2),
    crossScopeReadDenied: z.literal(true),
    siblingRemainedLive: z.literal(true),
    protectedStateAccessDenied: z.literal(true).optional(),
  })
  .strict();

type ScopeReceipt = z.infer<typeof receiptSchema>;

async function fixtureProfile(root: string, side: Side, executable: string) {
  return prepareSeatbeltProfile({
    executables: [executable],
    readFiles: [join(root, side + ".txt")],
    readOnlyRoots: [],
    writableRoots: [],
  });
}

async function runScopes(
  root: string,
  gatePath: string,
  mode: ProbeMode,
): Promise<ScopeReceipt> {
  const active: Probe[] = [];
  const currentUid = uid();

  try {
    const prepared = [];

    for (const side of fixtureSides) {
      const workingDirectory = join(root, "work", side);

      await mkdir(workingDirectory, { mode: 0o700 });
      const executable = fixturePath(gatePath);
      const executableIdentity =
        await captureDarwinExecutableIdentity(executable);
      const profile = await fixtureProfile(root, side, executable);
      const profilePath = join(workingDirectory, "profile.sb");

      await writeFile(profilePath, profile.source, { flag: "wx", mode: 0o600 });
      const startedAt = performance.now();
      const scope = await startDarwinIsolationProbe({
        gatePath,
        fixtureRoot: join(root, "work"),
        workingDirectory,
        profilePath,
        executable,
        executableIdentity,
        args: executionArgs(root, side, mode.kind === "installed"),
        timeoutMs: qualificationTimeoutMs,
        mode,
      });

      active.push(scope);
      const marker = new RegExp(
        `^qualified ${side} ${currentUid} ([1-9][0-9]*)$`,
        "m",
      );
      const output = await scope.waitForOutput(marker);
      const workloadPid = Number(output.match(marker)?.[1]);

      assert.ok(Number.isSafeInteger(workloadPid) && workloadPid > 1);
      const gatePid = scope.gatePid;

      if (gatePid === null)
        throw new Error("The active fixture has no observed native gate PID");
      prepared.push({
        side,
        profileSha256: profile.sha256,
        gatePid,
        workloadPid,
        startedAt,
        scope,
      });
    }
    const [first, second] = prepared;

    assert.equal(
      new Set(
        prepared.flatMap(({ gatePid, workloadPid }) => [gatePid, workloadPid]),
      ).size,
      4,
    );
    // Each gate has already checked it entered as the sole member of a fresh coalition.
    assert.ok(performance.now() - first.startedAt < qualificationTimeoutMs);
    first.scope.stop();
    assert.equal(
      (await first.scope.waitForRetirement()).exitCode,
      stoppedWorkloadStatus,
    );
    assertRetired(first.workloadPid);
    process.kill(second.gatePid, 0);
    process.kill(second.workloadPid, 0);
    assert.ok(performance.now() - second.startedAt < qualificationTimeoutMs);
    second.scope.stop();
    assert.equal(
      (await second.scope.waitForRetirement()).exitCode,
      stoppedWorkloadStatus,
    );
    assertRetired(second.workloadPid);

    return {
      workloadUid: currentUid,
      scopes: prepared.map(({ side, profileSha256, gatePid, workloadPid }) => ({
        side,
        profileSha256,
        gatePid,
        workloadPid,
        exitCode: stoppedWorkloadStatus,
        retired: true,
      })),
      crossScopeReadDenied: true,
      siblingRemainedLive: true,
      ...(mode.kind === "installed"
        ? { protectedStateAccessDenied: true }
        : {}),
    };
  } finally {
    const cleanup = await Promise.allSettled(
      active.map((scope) => scope.dispose()),
    );
    const errors = cleanup.flatMap((item) =>
      item.status === "rejected" ? [item.reason] : [],
    );

    if (errors.length > 0)
      throw new AggregateError(errors, "Darwin probe scope cleanup failed");
  }
}

const rootJob = z
  .object({
    label: z
      .string()
      .regex(/^dev\.maister\.isolation\.fixture\.[a-f0-9-]{36}$/u),
    arguments: z.array(z.string().max(16_384)).length(12),
    workingDirectory: z.string().max(512),
    environment: z.record(z.string().max(128), z.string().max(512)),
  })
  .strict();

const controlRequest = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("bootstrap"), job: rootJob }).strict(),
  z
    .object({ operation: z.literal("inspect"), label: rootJob.shape.label })
    .strict(),
  z
    .object({ operation: z.literal("bootout"), label: rootJob.shape.label })
    .strict(),
]);

const workerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("control"), request: controlRequest }).strict(),
  z.object({ type: z.literal("receipt"), receipt: receiptSchema }).strict(),
]);

const workerResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(false), message: z.string() }).strict(),
  z
    .object({
      ok: z.literal(true),
      result: z
        .object({
          pid: z.number().int().positive().nullable(),
          exitCode: z.number().int().nullable(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

function send(stream: NodeJS.WritableStream, value: unknown): void {
  stream.write(JSON.stringify(value) + "\n");
}

async function installedWorker(root: string, gate: string): Promise<void> {
  assert.equal(run("/usr/bin/id", ["-un"]), workloadUser);
  await assertCanOpenDirectory(managerState);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  let previous: Promise<void> = Promise.resolve();

  function control(request: z.infer<typeof controlRequest>) {
    const result = previous.then(async () => {
      send(process.stdout, { type: "control", request });
      const line = await lines.next();

      if (line.done)
        throw new Error("Installed qualification control closed early");
      const response = workerResponse.parse(JSON.parse(line.value));

      if (!response.ok) throw new Error(response.message);

      return response.result;
    });

    previous = result.then(
      () => {},
      () => {},
    );

    return result;
  }
  const launchControl: RootControl = {
    async bootstrap(job) {
      await control({
        operation: "bootstrap",
        job: { ...job, arguments: [...job.arguments] },
      });
    },
    async inspect(label) {
      const result = await control({ operation: "inspect", label });

      if (result === undefined)
        throw new Error("Missing launchd inspection result");

      return result;
    },
    async bootout(label) {
      await control({ operation: "bootout", label });
    },
  };

  try {
    const receipt = await runScopes(root, gate, {
      kind: "installed",
      user: workloadUser,
      launchControl,
    });

    send(process.stdout, { type: "receipt", receipt });
  } finally {
    input.close();
    process.stdin.pause();
  }
}

const xml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const string = (value: string): string => "<string>" + xml(value) + "</string>";

function readJob(label: string): string | null {
  try {
    return run(launchctl, ["print", "system/" + label]);
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      error.status === 113
    )
      return null;
    throw error;
  }
}

function removeJob(label: string): void {
  if (readJob(label) === null) return;
  run(launchctl, ["bootout", "system/" + label]);
  assert.equal(
    readJob(label),
    null,
    "Qualification launchd job survived bootout",
  );
}

async function installControlJob(
  job: z.infer<typeof rootJob>,
  root: string,
  gate: string,
  workerUid: number,
  owned: Set<string>,
): Promise<void> {
  assert.ok(
    !owned.has(job.label) && owned.size < 2 && readJob(job.label) === null,
  );
  const side = fixtureSides.find(
    (candidate) => job.workingDirectory === join(root, "work", candidate),
  );

  assert.ok(
    side,
    "Qualification job requires its exact fixture working directory",
  );
  const channels = job.arguments[3];
  const channelParent = join(root, "work");

  assert.ok(
    dirname(channels) === channelParent &&
      /^scope\.[A-Za-z0-9]{6}$/u.test(basename(channels)),
  );
  const directory = await lstat(channels);
  const workspace = await lstat(job.workingDirectory);

  assert.ok(
    (await realpath(channels)) === channels &&
      directory.isDirectory() &&
      directory.uid === workerUid &&
      (directory.mode & 0o777) === 0o700,
    "Qualification job requires the workload owner's private channel directory",
  );
  assert.ok(
    (await realpath(job.workingDirectory)) === job.workingDirectory &&
      workspace.isDirectory() &&
      workspace.uid === workerUid &&
      (workspace.mode & 0o777) === 0o700,
    "Qualification job requires the workload owner's exact working directory",
  );
  const executable = fixturePath(gate);
  const profile = await fixtureProfile(root, side, executable);
  const expected = [
    gate,
    "supervise-coalition",
    String(qualificationTimeoutMs),
    channels,
    job.workingDirectory,
    profile.source,
    executable,
    ...executionArgs(root, side, true),
  ];

  assert.deepEqual(job.arguments, expected);
  assert.deepEqual(
    job.environment,
    {},
    "Qualification jobs use an empty explicit environment",
  );
  const definition =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<plist version="1.0"><dict><key>Label</key>' +
    string(job.label) +
    "<key>UserName</key>" +
    string(workloadUser) +
    "<key>ProgramArguments</key><array>" +
    expected.map(string).join("") +
    "</array><key>WorkingDirectory</key>" +
    string(job.workingDirectory) +
    "<key>RunAtLoad</key><true/></dict></plist>";
  const plist = join(root, "control", job.label + ".plist");

  await writeFile(plist, definition, { flag: "wx", mode: 0o600 });
  owned.add(job.label);
  run(launchctl, ["bootstrap", "system", plist]);
}

async function handleWorker(
  child: ChildProcessWithoutNullStreams,
  root: string,
  gate: string,
  workerUid: number,
): Promise<ScopeReceipt> {
  const owned = new Set<string>();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const exit = once(child, "exit");
  let receipt: ScopeReceipt | undefined;

  try {
    for await (const line of lines) {
      const message = workerMessage.parse(JSON.parse(line));

      if (message.type === "receipt") {
        receipt = message.receipt;
        break;
      }
      const request = message.request;

      try {
        if (request.operation === "bootstrap") {
          await installControlJob(request.job, root, gate, workerUid, owned);
        } else {
          assert.ok(
            owned.has(request.label),
            "Qualification control requires its own launchd job",
          );
          if (request.operation === "bootout") {
            removeJob(request.label);
          } else {
            const info = readJob(request.label);
            const field = (pattern: RegExp): number | null => {
              const match = info?.match(pattern);

              return match ? Number(match[1]) : null;
            };

            send(child.stdin, {
              ok: true,
              result: {
                pid: field(/^[ \t]*pid = ([1-9][0-9]*)$/mu),
                exitCode: field(/^[ \t]*last exit code = (-?[0-9]+)$/mu),
              },
            });
            continue;
          }
        }
        send(child.stdin, { ok: true });
      } catch (error: unknown) {
        send(child.stdin, {
          ok: false,
          message:
            error instanceof Error
              ? error.message
              : "Launchd qualification control failed",
        });
      }
    }
    const [status, signal] = await exit;

    assert.equal(signal, null, "Installed fixture worker was interrupted");
    assert.equal(status, 0, "Installed fixture worker failed");
    assert.ok(
      receipt && receipt.workloadUid === workerUid,
      "Missing installed workload identity evidence",
    );
    assert.equal(receipt.protectedStateAccessDenied, true);

    return receipt;
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled([exit]);
    const errors: unknown[] = [];

    for (const label of owned) {
      try {
        removeJob(label);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0)
      throw new AggregateError(
        errors,
        "Installed launchd qualification job cleanup failed",
      );
  }
}

async function validateInstalled(root: string, buildId: string): Promise<void> {
  assert.equal(root, await realpath(join(installation, "current")));
  assert.equal(
    root,
    join(await realpath(join(installation, "releases")), buildId),
  );
  const protectedMetadata = (info: Stats): boolean =>
    info.uid === 0 && (info.mode & 0o022) === 0;

  for (const path of [
    "/opt",
    installation,
    dirname(root),
    root,
    join(root, "runtime"),
    join(root, "supervisor"),
    join(root, "supervisor", "dist"),
  ]) {
    const info = await lstat(path);

    assert.ok(
      info.isDirectory() && protectedMetadata(info),
      "Installed qualification directory is not protected",
    );
  }
  for (const path of signedEntries) {
    const info = await lstat(join(root, path));

    assert.ok(
      info.isFile() && protectedMetadata(info) && (info.mode & 0o7000) === 0,
      "Installed qualification file is not protected",
    );
  }
  assert.equal(
    (await lstat(join(root, egressPeerEntry))).mode & 0o777,
    0o755,
    "The installed egress verifier must be executable without elevated privileges",
  );
  assert.equal(
    (await lstat(join(root, mcpStdioEntry))).mode & 0o777,
    0o644,
    "The installed MCP stdio shim must be a read-only script for the workload",
  );
  const definition =
    "/Library/LaunchDaemons/dev.imaister.supervisor.workload.plist";
  const definitionInfo = await lstat(definition);

  assert.ok(definitionInfo.isFile() && protectedMetadata(definitionInfo));
  const plistField = (path: string): string =>
    run("/usr/bin/plutil", ["-extract", path, "raw", "-o", "-", definition]);

  assert.equal(plistField("Label"), "dev.imaister.supervisor.workload");
  assert.equal(
    plistField("ProgramArguments.4"),
    run("/usr/bin/id", ["-u", workloadUser]),
  );
  assert.equal(
    plistField("ProgramArguments.5"),
    run("/usr/bin/id", ["-g", workloadUser]),
  );
  assert.equal(
    await realpath(plistField("ProgramArguments.7")),
    join(root, "supervisor", "dist", "main.js"),
  );
}

const { values } = parseArgs({
  options: {
    mode: { type: "string" },
    revision: { type: "string" },
    "build-id": { type: "string" },
    archive: { type: "string" },
    "verification-key": { type: "string" },
    disposable: { type: "boolean" },
    fixture: { type: "string" },
    help: { type: "boolean" },
  },
});

if (values.help) {
  process.stdout.write(
    "qualify-darwin-isolation --mode developer|installed --revision SHA --build-id ID --archive FILE --verification-key PEM\nInstalled mode also requires --disposable and root on a provisioned disposable host.\n",
  );
} else {
  assert.equal(
    process.platform,
    "darwin",
    "Isolation qualification is Darwin-specific",
  );
  const packageRoot = await realpath(
    fileURLToPath(new URL("../..", import.meta.url)),
  );
  const gate = join(packageRoot, gateEntry);
  const manifest = readSupervisorRelease(join(packageRoot, manifestEntry));

  assert.equal(manifest.target, `darwin-${process.arch}`);
  assert.ok(manifest.release.includes("-qualification.darwin-isolation."));
  if (values.mode === "installed-worker") {
    assert.ok(values.fixture && values.disposable);
    await validateInstalled(packageRoot, manifest.buildId);
    await installedWorker(values.fixture, gate);
  } else {
    assert.ok(
      values.mode === "developer" || values.mode === "installed",
      "Select an explicit qualification mode",
    );
    const installed = values.mode === "installed";

    assert.ok(
      installed
        ? uid() === 0 && values.disposable
        : uid() > 0 && !values.disposable,
      "Installed isolation requires an explicitly disposable host and root. Developer qualification requires an unprivileged account.",
    );
    assert.equal(manifest.revision, values.revision);
    assert.equal(manifest.buildId, values["build-id"]);
    if (installed) await validateInstalled(packageRoot, manifest.buildId);
    assert.ok(values.archive && values["verification-key"]);
    const archive = await realpath(values.archive);
    const archiveDigest = await verifySupervisorArchive(
      archive,
      values["verification-key"],
    );

    for (const path of signedEntries) {
      const archived = execFileSync("/usr/bin/tar", ["-xOzf", archive, path], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      });

      assert.ok(
        archived.equals(await readFile(join(packageRoot, path))),
        "Qualification artifact differs from the signed archive",
      );
    }
    if (installed) {
      await assertCanOpenDirectory(managerState);
      await assertCanOpenDirectory(connectorState);
    }
    const root = await mkdtemp(join(await realpath("/tmp"), "miq-"));
    let launchAttempted = false;
    let retired = false;

    try {
      await chmod(root, 0o755);
      await mkdir(join(root, "work"), { mode: 0o700 });
      for (const side of fixtureSides) {
        await writeFile(join(root, side + ".txt"), side + "\n", {
          mode: 0o644,
          flag: "wx",
        });
      }
      let scopes: ScopeReceipt;

      if (installed) {
        const workloadUid = Number(run("/usr/bin/id", ["-u", workloadUser]));
        const workloadGid = Number(run("/usr/bin/id", ["-g", workloadUser]));

        assert.ok(
          Number.isInteger(workloadUid) &&
            workloadUid >= 300 &&
            workloadUid <= 499,
        );
        assert.equal(workloadUid, workloadGid);
        await chown(join(root, "work"), workloadUid, workloadGid);
        await mkdir(join(root, "control"), { mode: 0o700 });
        launchAttempted = true;
        const child = spawn(
          "/usr/bin/sudo",
          [
            "-n",
            "-u",
            workloadUser,
            "--",
            process.execPath,
            join(packageRoot, probeEntry),
            "--mode",
            "installed-worker",
            "--disposable",
            "--fixture",
            root,
          ],
          { stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 },
        );

        child.stderr.pipe(process.stderr);
        scopes = await handleWorker(child, root, gate, workloadUid);
      } else {
        launchAttempted = true;
        scopes = await runScopes(root, gate, { kind: "developer" });
      }
      retired = true;
      process.stdout.write(
        JSON.stringify({
          installed,
          mode: values.mode,
          launchDomain: installed ? "system" : `gui/${uid()}`,
          revision: manifest.revision,
          target: manifest.target,
          buildId: manifest.buildId,
          archiveDigest,
          driver: "darwin_seatbelt",
          driverSha256: digest(await readFile(gate)),
          egressPeerSha256: digest(await readFile(join(packageRoot, egressPeerEntry))),
          mcpStdioSha256: digest(await readFile(join(packageRoot, mcpStdioEntry))),
          osBuild: run("/usr/bin/sw_vers", ["-buildVersion"]),
          ...scopes,
        }) + "\n",
      );
    } finally {
      if (!launchAttempted || retired) {
        await rm(root, { recursive: true, force: true });
      } else {
        process.stderr.write(
          JSON.stringify({
            reason: "isolation_fixture_evidence_retained",
            fixture: root,
          }) + "\n",
        );
      }
    }
  }
}
