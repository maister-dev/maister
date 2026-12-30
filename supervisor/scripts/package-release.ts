import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { readSupervisorRelease } from "../src/release-manifest";
import { resolveSupervisorReleaseTag } from "./release-tag";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const { values } = parseArgs({
  options: {
    tag: { type: "string" },
    release: { type: "string" },
    revision: { type: "string" },
    "output-dir": { type: "string" },
    "signing-key-file": { type: "string" },
    "qualification-profile": { type: "string" },
    offline: { type: "boolean", default: false },
  },
});

const output = values["output-dir"];
const signingKeyFile = values["signing-key-file"];
const qualificationProfile = values["qualification-profile"];
const darwinIsolation = qualificationProfile === "darwin-isolation";
if (qualificationProfile !== undefined &&
  (values.tag !== undefined || !["without-checkpoint", "unsupported-wire", "darwin-isolation"].includes(qualificationProfile)))
  throw new Error("Qualification profiles are available only for explicit qualification release and revision builds");
if (darwinIsolation && process.platform !== "darwin")
  throw new Error("The Darwin isolation qualification release must be built on Darwin");
if (!output || !signingKeyFile) {
  throw new Error("Pass --output-dir and --signing-key-file");
}
if (
  values.tag !== undefined &&
  (values.release !== undefined || values.revision !== undefined)
) {
  throw new Error("Use --tag or pair --release with --revision");
}
const { release, revision } =
  values.tag !== undefined
    ? resolveSupervisorReleaseTag(repo, values.tag)
    : { release: values.release, revision: values.revision };
if (!release || !revision) {
  throw new Error(
    "Pass a reviewed --tag for a release or --release and --revision for a qualification build",
  );
}
if (qualificationProfile && !release.includes(`-qualification.${qualificationProfile}.`))
  throw new Error("The signed qualification release must identify its compiled profile");

const root = await mkdtemp(join(tmpdir(), "maister-supervisor-package-"));
const supervisorDir = join(root, "supervisor");
const mcpDir = join(root, "mcp");
const outDir = resolve(output);
let publicationDir: string | undefined;

function pnpm(...args: string[]): void {
  const packageManager = process.env.npm_execpath;
  if (process.platform === "win32" && !packageManager)
    throw new Error("Build the Windows archive through the pnpm package:release command");
  execFileSync(packageManager ? process.execPath : "pnpm", packageManager ? [packageManager, ...args] : args, {
    cwd: repo,
    stdio: ["ignore", "inherit", "inherit"],
  });
}

try {
  const manifest = {
    schemaVersion: 1,
    connectorStateReader: 2,
    release,
    buildId: randomUUID(),
    revision,
    target: `${process.platform}-${process.arch}`,
    backend: { id: "host-process", version: "1" },
  };

  const signingKey = createPrivateKey(await readFile(signingKeyFile));
  if (signingKey.asymmetricKeyType !== "ed25519") {
    throw new Error("The supervisor release signing key must be Ed25519");
  }
  const offline = values.offline ? ["--offline"] : [];
  const deploymentOptions = [
    "--config.inject-workspace-packages=true",
    "deploy",
    "--prod",
    ...offline,
  ];
  pnpm("--filter", "@maister/supervisor", ...deploymentOptions, supervisorDir);
  pnpm("--filter", "@maister/mcp", ...deploymentOptions, mcpDir);
  await writeFile(
    join(supervisorDir, "release-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  readSupervisorRelease(join(supervisorDir, "release-manifest.json"));
  for (const [packageName, deployedDir] of [
    ["supervisor", supervisorDir],
    ["mcp", mcpDir],
  ]) {
    const sourceManifest: { dependencies: Record<string, string> } = JSON.parse(
      await readFile(join(repo, packageName, "package.json"), "utf8"),
    );
    // Dependencies declared only at the workspace root travel in the bundle.
    // Every external import must resolve on the installed package itself.
    const externals = Object.keys(sourceManifest.dependencies).map(
      (name) => `--external:${name}`,
    );
    const profile = packageName === "supervisor" && qualificationProfile && !darwinIsolation
      ? [`--define:__MAISTER_QUALIFICATION_PROFILE__=${JSON.stringify(qualificationProfile)}`] : [];
    pnpm(
      "--filter",
      "@maister/mcp",
      "exec",
      "esbuild",
      join(repo, packageName, "src/main.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      ...profile,
      ...externals,
      `--outfile=${join(deployedDir, packageName === "supervisor" ? "dist/server.js" : "dist/main.js")}`,
    );
    if (packageName === "supervisor") {
      // The installer's cold metadata query must not load the service dependency tree.
      pnpm("--filter", "@maister/mcp", "exec", "esbuild",
        join(repo, "supervisor/scripts/packaged-entry.ts"),
        "--bundle", "--platform=node", "--format=esm",
        `--outfile=${join(deployedDir, "dist/main.js")}`);
      for (const script of [
        "smoke-acp-adapter",
        "smoke-capability-server",
        ...(darwinIsolation ? ["qualify-darwin-isolation"] : []),
      ])
        pnpm("--filter", "@maister/mcp", "exec", "esbuild", join(repo, "supervisor", "scripts", `${script}.ts`),
          "--bundle", "--platform=node", "--format=esm", ...externals,
          `--outfile=${join(deployedDir, "dist", `${script}.mjs`)}`);
    }
  }
  pnpm(
    "--filter",
    "@maister/mcp",
    "exec",
    "esbuild",
    join(repo, "supervisor/src/session-process-gate.mjs"),
    "--bundle",
    "--platform=node",
    "--format=esm",
    `--outfile=${join(supervisorDir, "dist/session-process-gate.mjs")}`,
  );
  await mkdir(join(root, "runtime"));
  if (process.platform === "linux") {
    const nativeDir = join(supervisorDir, "native");

    await mkdir(nativeDir, { recursive: true });
    for (const file of [
      "maister-conversation-proxy.cjs",
      "maister-conversation-launcher.py",
      "maister-conversation-adapter.cjs",
      "maister_linux_scope.py",
      "maister_linux_workspace.py",
    ]) {
      const target = join(nativeDir, file);

      await copyFile(join(repo, "supervisor/native", file), target);
      await chmod(target, 0o644);
    }
    const verifier = join(nativeDir, "maister-linux-egress-peer");

    execFileSync("cc", [
      "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-static",
      join(repo, "supervisor/native/maister-linux-egress-peer.c"), "-o", verifier,
    ], { stdio: "inherit" });
    await chmod(verifier, 0o755);
  }
  if (darwinIsolation) {
    const mcpStdio = join(supervisorDir, "dist/protected-mcp-stdio.cjs");
    await copyFile(join(repo, "supervisor/src/protected-mcp-stdio.cjs"), mcpStdio);
    await chmod(mcpStdio, 0o644);

    for (const [source, name, flags] of [
      ["supervisor/native/maister-seatbelt-exec.c", "maister-seatbelt-exec", []],
      [
        "supervisor/native/maister-darwin-egress-peer.c",
        "maister-darwin-egress-peer",
        ["-Wno-unused-function", "-lbsm"],
      ],
      ["supervisor/test/isolation/darwin-package-probe.c", "maister-darwin-package-probe", []],
    ] as const) {
      const binary = join(root, "runtime", name);
      execFileSync("/usr/bin/clang", [
        "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", ...flags,
        join(repo, source), "-o", binary,
      ], { stdio: "inherit" });
      await chmod(binary, 0o755);
    }
  }
  if (process.platform === "win32") {
    if (process.arch !== "x64" && process.arch !== "arm64")
      throw new Error("Native Windows Supervisor supports x64 and arm64");
    execFileSync("go", ["build", "-mod=readonly", "-trimpath", "-buildvcs=false",
      "-o", join(root, "runtime", "maister-supervisor-native.exe"), "."], {
      cwd: join(repo, "deploy", "windows"), stdio: "inherit",
      env: { ...process.env, GOOS: "windows", GOARCH: process.arch === "x64" ? "amd64" : "arm64", CGO_ENABLED: "0" },
    });
  } else execFileSync(
    "cc",
    [
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-O2",
      ...(process.platform === "linux" ? ["-static"] : []),
      "-o",
      join(root, "runtime/maister-workload-bootstrap"),
      join(repo, "deploy/maister-workload-bootstrap.c"),
    ],
    { stdio: "inherit" },
  );
  if (process.platform === "darwin" || process.platform === "linux") {
    const peer = join(root, "runtime/maister-browser-peer");

    execFileSync(
      process.platform === "darwin" ? "/usr/bin/clang" : "cc",
      [
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        ...(process.platform === "linux" ? ["-static"] : []),
        join(repo, "deploy", `maister-browser-peer-${process.platform}.c`),
        "-o",
        peer,
      ],
      { stdio: "inherit" },
    );
    await chmod(peer, 0o755);

    const confinedRead = join(root, "runtime/maister-confined-read");

    execFileSync(
      process.platform === "darwin" ? "/usr/bin/clang" : "cc",
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        ...(process.platform === "linux" ? ["-static"] : []),
        join(repo, "deploy", "maister-confined-read.c"),
        "-o",
        confinedRead,
      ],
      { stdio: "inherit" },
    );
    await chmod(confinedRead, 0o755);
  }
  await copyFile(
    join(repo, "runtime/native-path-guard.mjs"),
    join(root, "runtime/native-path-guard.mjs"),
  );
  await copyFile(
    join(repo, "runtime/supervisor-release-verification.mjs"),
    join(root, "runtime/supervisor-release-verification.mjs"),
  );
  for (const file of ["enrollment-invitation.mjs", "supervisor-console.mjs", "supervisor-start-controller.mjs", "supervisor-browser-handoff.mjs"]) {
    await copyFile(join(repo, "runtime", file), join(root, "runtime", file));
  }
  await mkdir(join(root, "deploy"));
  for (const file of [
    "maister-supervisor.mjs",
    "maister-supervisor-darwin.mjs",
    "supervisor-install-lock.mjs",
    "supervisor-browser-parent.mjs",
    ...(process.platform === "win32" ? ["maister-supervisor-win32.mjs"] :
      process.platform === "darwin" ? ["maister-supervisor-workload-darwin.sh"] : [
      "maister-supervisor-workload.service",
      "maister-supervisor-workload.socket",
      "maister-supervisor-connector.service",
    ]),
  ]) {
    await copyFile(join(repo, "deploy", file), join(root, "deploy", file));
  }

  // Verify both the public entry point and the full service import before signing.
  for (const entry of ["main.js", "server.js"]) {
    const observed = execFileSync(
      process.execPath,
      [join(supervisorDir, "dist", entry), "--release-info"],
      { cwd: root, encoding: "utf8", timeout: 10_000 },
    );
    if (JSON.parse(observed).buildId !== manifest.buildId)
      throw new Error(`The staged supervisor ${entry} reported a different build`);
  }

  const artifact = `maister-supervisor-${manifest.release}-${manifest.target}-${manifest.buildId}.tar.gz`;
  const archive = join(root, artifact);
  execFileSync(
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar",
    [
      "-czf",
      archive,
      "-C",
      root,
      "supervisor/package.json",
      "supervisor/release-manifest.json",
      "supervisor/dist",
      ...(process.platform === "linux" ? ["supervisor/native"] : []),
      "supervisor/node_modules",
      "mcp/package.json",
      "mcp/dist",
      "mcp/node_modules",
      "runtime",
      "deploy",
    ],
    {
      stdio: "inherit",
    },
  );
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const checksum = Buffer.from(`${hash.digest("hex")}  ${artifact}\n`, "utf8");
  await mkdir(outDir, { recursive: true });
  publicationDir = await mkdtemp(join(outDir, ".candidate-"));
  await copyFile(archive, join(publicationDir, artifact));
  await writeFile(join(publicationDir, `${artifact}.sha256`), checksum, {
    flag: "wx",
  });
  await writeFile(
    join(publicationDir, `${artifact}.sha256.sig`),
    sign(null, checksum, signingKey),
    { flag: "wx" },
  );
  const directory = join(outDir, manifest.buildId);
  await rename(publicationDir, directory);
  publicationDir = undefined;
  process.stdout.write(
    `${JSON.stringify({ artifact, directory, ...manifest })}\n`,
  );
} finally {
  if (publicationDir)
    await rm(publicationDir, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
}
