import type { OfflineIsolationDriver } from "../../../supervisor/src/offline-session-launch";
import type { NativeProjectMcp } from "./host-contract.d.mts";

import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import pino from "pino";

import { safeErrorCauseChain } from "../../../runtime/safe-error-cause";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { createNativeDeveloperFacadeStarter } from "../../../supervisor/scripts/isolation/darwin-mcp-launch";
import {
  captureDarwinExecutableIdentity,
  prepareDarwinProtectedSessionProfile,
  startOwnedDarwinSessionProbe,
  type DarwinExecutableIdentity,
} from "../../../supervisor/scripts/isolation/darwin-launch";
import { captureDarwinMcpShim } from "../../../supervisor/src/darwin-owned-mcp";
import type { HostState } from "../../../supervisor/src/host-state";
import { assertCanonicalDirectoryNoFollow } from "../../../supervisor/src/workspace-file-root";
import { compileDarwinBinary } from "../../../supervisor/test/isolation/darwin-test-binaries";
import { NATIVE_TRANSITION_MS } from "./native-timing.mts";

const logger = pino({ name: "darwin-project-mcp" });
const GATE_STAGE_PATTERN = /Seatbelt execution refused at (exec(?: errno [0-9]+)?|profile|process boundary|application evidence|exec marker|scope kill|worker retirement|coalition acknowledgement|scope retirement|coalition retirement|scope event|retirement evidence|workspace command retirement|worker session protection|owned workspace(?: changed)?|scope registration channel|scope environment authorization|reviewed workspace)\n/u;

// The scoped shim shares stderr with the ACP probe. Report only fixed markers
// and known startup failures, never the diagnostic bytes or protocol traffic.
function observeProbe(stderr: NodeJS.ReadableStream): void {
  let stage = "gate_released";
  let failure: string | undefined;
  let gateStage: string | undefined;
  let tail = "";

  stderr.on("data", (chunk: Buffer) => {
    const text = tail + chunk.toString("utf8");

    for (const match of text.matchAll(/native-mcp-stage=(boot|initialize|session_new|shim_start|tools_list|tools_call|edited)\n/gu))
      stage = match[1];
    if (!gateStage) {
      const refusal = GATE_STAGE_PATTERN.exec(text);

      if (refusal) gateStage = refusal[1];
    }
    if (!failure) {
      if (text.includes("LowLevelAlloc arithmetic overflow")) failure = "page_size";
      else if (text.includes("rosetta error")) failure = "rosetta";
      else if (text.includes("dyld[")) failure = "loader";
      else if (text.includes("native-mcp-probe-failed")) failure = "protocol";
      else if (text.includes("Seatbelt execution refused")) failure = "gate";
    }
    tail = text.slice(-128);
  });
  stderr.once("close", () => {
    logger.info({ stage, failure, gateStage }, "Native project MCP probe closed");
  });
}

export async function prepareProjectMcpHost(input: Readonly<{
  root: string;
  state: HostState;
  gate: DarwinExecutableIdentity;
  config: NativeProjectMcp;
  offlineEdit: string;
}>): Promise<Pick<OfflineIsolationDriver, "mcp" | "start">> {
  const { root, state, gate, config, offlineEdit } = input;
  const socketRoot = join(root, "mcp");
  const paths = {
    shim: join(root, "project-mcp-shim.cjs"),
    entry: join(root, "project-mcp-facade.mjs"),
    profile: join(root, "project-mcp-facade.sb"),
    verifier: join(root, "project-mcp-verifier"),
  };
  const origin = new URL(config.webOrigin);
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    `(allow network-outbound (remote tcp "localhost:${origin.port}"))`,
  ].join("\n");
  const profileSha256 = createHash("sha256").update(profile).digest("hex");

  const facadeBundle = new URL("../../../mcp/dist/main.js", import.meta.url);
  const facadeEntry = [
    'import { setDefaultCACertificates } from "node:tls";',
    `setDefaultCACertificates([${JSON.stringify(config.certificate)}]);`,
    `await import(${JSON.stringify(facadeBundle.href)});`,
  ].join("\n");

  await Promise.all([
    mkdir(socketRoot, { mode: 0o700 }),
    copyFile(new URL("../../../supervisor/src/protected-mcp-stdio.cjs", import.meta.url), paths.shim),
    writeFile(paths.entry, facadeEntry, { flag: "wx", mode: 0o600 }),
    writeFile(paths.profile, profile, { flag: "wx", mode: 0o600 }),
    compileDarwinBinary({
      source: new URL("../../../supervisor/native/maister-darwin-egress-peer.c", import.meta.url),
      output: paths.verifier,
      flags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-lbsm"],
    }),
  ]);
  const [node, shim, verifier, entry, privateRoot, worker] = await Promise.all([
    captureDarwinExecutableIdentity(process.execPath),
    captureDarwinMcpShim(paths.shim),
    captureDarwinExecutableIdentity(paths.verifier),
    captureDarwinMcpShim(paths.entry),
    assertCanonicalDirectoryNoFollow(socketRoot),
    readFile(new URL("./mcp-acp-probe.cjs", import.meta.url), "utf8"),
  ]);
  const applied = state.applyProjectBinding({
    kind: "install",
    projectId: config.projectId,
    repositoryId: config.projectId,
    revision: "1",
    sourceRevision: "0",
    ref: "refs/heads/main",
    locator: config.gitLocator,
    digest: workspaceEvidenceDigest([config.projectId, "project-mcp-fixture"]),
  });
  if (applied !== "applied") throw new Error("Project MCP fixture binding was not accepted");

  return {
    mcp: {
      webOrigin: origin.origin,
      privateRoot, node, shim, verifier,
      installedFacade: { command: node.path, entry: entry.path },
      startFacade: (parent) => createNativeDeveloperFacadeStarter({
        parent, gate, node, entry, verifier,
        fixtureRoot: root,
        profilePath: paths.profile,
        profileSha256,
      }),
    },
    async start({ owner, intent, launch, signal, mcp }) {
      let stage = "prepare_profile";

      try {
        if (!mcp) throw new Error("Expected registered project MCP scope service");
        const workingDirectory = owner.workspace.realPath;
        const protectedEnvironment = { intent, launch, mcp: mcp.service };
        const profile = await prepareDarwinProtectedSessionProfile(node.path, workingDirectory, protectedEnvironment);
        const profilePath = join(root, `${owner.reservation.executionId}.sb`);
        await writeFile(profilePath, profile.source, { flag: "wx", mode: 0o600 });
        const workerEval = `process.argv[process.argv.length-1]=Buffer.from(process.argv[process.argv.length-1],"base64").toString("utf8");eval(Buffer.from(${JSON.stringify(Buffer.from(worker, "utf8").toString("base64"))},"base64").toString("utf8"))`;

        stage = "start_gate";
        const transport = await startOwnedDarwinSessionProbe({
          gatePath: gate.path, gateIdentity: gate, gatePeerVerifier: verifier,
          executable: node.path, executableIdentity: node,
          fixtureRoot: root, workingDirectory, profilePath, profileSha256: profile.sha256,
          args: [
            "--input-type=commonjs", "--eval", workerEval,
            config.projectId, origin.port, join(root, `owned.${owner.reservation.executionId}`, "ctrl"),
            Buffer.from(offlineEdit, "utf8").toString("base64"),
          ],
          mode: { kind: "developer" },
          timeoutMs: NATIVE_TRANSITION_MS,
          owner, signal, protectedEnvironment,
          scopeServices: [mcp.service],
        });

        observeProbe(transport.stderr);
        return transport;
      } catch (error) {
        logger.error({ stage, causeChain: safeErrorCauseChain(error) }, "Native project MCP probe launch failed");
        throw error;
      }
    },
  };
}
