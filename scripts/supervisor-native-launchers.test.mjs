import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { darwinLaunchdDefinitions, ensureDarwinIdentity } from "../deploy/maister-supervisor-darwin.mjs";
import { browserControlFrames, createDesktopControl, desktopBrowserEnrollment, safeDesktopConnectorRefusal } from "../deploy/supervisor-browser-parent.mjs";
import { assertConnectorStateReader } from "../deploy/supervisor-install-lock.mjs";
import { startSupervisor } from "../runtime/supervisor-start-controller.mjs";

test("IT-EDGE-HBA-05 root and SSH never reconstruct an operator desktop from SUDO_USER", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, () => {
  const source = new URL("../deploy/supervisor-browser-parent.mjs", import.meta.url).href;
  const code = `
    import { trustedPosixBrowserPeerHelper } from ${JSON.stringify(source)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stderr, "isTTY", { value: true });
    process.env.SUDO_USER = "fixture-desktop";
    process.getuid = () => 0;
    process.geteuid = () => process.getuid();
    if (await trustedPosixBrowserPeerHelper("/missing-fixture") !== null) throw new Error("root opened a browser");
    process.getuid = () => 42;
    process.env.SSH_CONNECTION = "fixture";
    if (await trustedPosixBrowserPeerHelper("/missing-fixture") !== null) throw new Error("SSH opened a browser");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 5000 });
});

test("IT-HBA-08 desktop controller receives Ctrl-C while awaiting the local browser", async () => {
  const inbound = new PassThrough();
  const outbound = new PassThrough();
  const operator = browserControlFrames(outbound, inbound);
  const interrupted = Promise.withResolvers();
  const desktop = createDesktopControl(inbound, outbound, interrupted.resolve);
  try {
    const received = desktop.attachment();
    assert.deepEqual(await operator.read(), { kind: "prepare" });
    const attachment = { mode: "manual", previousLaunchGeneration: null };
    await operator.write({ kind: "interrupt" });
    await interrupted.promise;
    await operator.write({ kind: "attachment", attachment });
    assert.deepEqual(await received, attachment);
    await desktop.fail("invalid fixture control frame contained material");
    assert.deepEqual(await operator.read(), {
      kind: "failed", message: "The supervisor did not start. Check service status for details.",
    });
    const message = "Browser authorization was interrupted. The next start will settle the saved attempt.";
    await desktop.fail(Object.assign(new Error(message), { code: "ABORT_ERR" }));
    assert.deepEqual(await operator.read(), { kind: "failed", message, code: "ABORT_ERR" });
  } finally {
    desktop.close();
    outbound.destroy();
  }
});

test("IT-HBA-08 refreshes a stale attachment and replays an uncertain manual fallback before polling", async () => {
  const origin = "https://maister.example.test";
  const signal = AbortSignal.timeout(2_000);
  let attachments = 0;
  let enrolled = false;
  let connected = false;
  const presented = [];
  const presentation = {
    state: "present", pollIntervalSeconds: 0, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const desktop = {
    async attachment() { return ++attachments; },
    async present(stage) { presented.push(stage.publicLaunchRef); return false; },
  };
  const manager = {
    transition: (effect) => effect(),
    async startWorkload() {},
    workloadRunning: () => true,
    prepareEnrollment: async () => ({ enrollment: enrolled ? "enrolled" : "unenrolled" }),
    async startConnector() { connected = true; },
    async advanceBrowser() {
      assert.deepEqual(presented, ["automatic", null]);
      enrolled = true;
      return { state: "enrolled" };
    },
    cancelBrowser: assert.fail,
    status: async () => ({ connection: connected ? "connected" : "disconnected", instance: origin }),
  };
  const requests = [];
  const browser = desktopBrowserEnrollment(desktop, manager, origin, signal, {
    bind: assert.fail,
    async begin(_origin, _revision, _signal, attachment) {
      requests.push(attachment);
      if (requests.length === 2) return { ...presentation, publicLaunchRef: "automatic" };
      if (requests.length === 4) return { ...presentation, publicLaunchRef: null };
      return { state: "retry", pollIntervalSeconds: 0 };
    },
  });
  const result = await startSupervisor({ ...manager, beginBrowser: browser.beginBrowser }, {
    origin, signal, invitation: assert.fail, presentBrowser: browser.presentBrowser,
  });
  assert.equal(result.connection, "connected");
  assert.deepEqual(requests, [1, 2, undefined, undefined]);
});

test("the Windows desktop forwards known connector refusals without forwarding private stderr", async () => {
  const known = "Connector refused: TLS certificate validation failed";
  assert.equal(safeDesktopConnectorRefusal(known), known);
  assert.equal(safeDesktopConnectorRefusal(known + " private-fixture-sentinel"), null);
  const inbound = new PassThrough();
  const outbound = new PassThrough();
  const operator = browserControlFrames(outbound, inbound);
  const controller = createDesktopControl(inbound, outbound);
  try {
    await controller.fail(new Error(known));
    assert.deepEqual(await operator.read(), { kind: "failed", message: known });
  } finally {
    inbound.destroy();
    outbound.destroy();
  }
});

test("IT-ONB-05 launchd and systemd service definitions retain distinct owners and private endpoints", () => {
  const services = darwinLaunchdDefinitions("/opt/maister-supervisor/current", "/opt/node/bin/node",
    { uid: 311, gid: 311 }, { uid: 312, gid: 312 });
  const connector = services["dev.imaister.supervisor.connector"];
  const workload = services["dev.imaister.supervisor.workload"];
  for (const body of [workload, connector]) assert.match(body, /<key>Umask<\/key><integer>63<\/integer>/u);
  assert.match(connector, /--env-file=\/opt\/maister-supervisor\/connector-tls.env/u);
  assert.doesNotMatch(workload, /connector-tls.env/u);
  assert.match(connector, /<key>UserName<\/key><string>_maisterconnector<\/string>/u);
  assert.match(connector, /<key>KeepAlive<\/key><dict><key>Crashed<\/key><true\/><\/dict>/u);
  assert.match(workload, /<key>PATH<\/key><string>\/opt\/node\/bin:\/opt\/maister-supervisor\/current\/supervisor\/node_modules\/\.bin:/u);
  assert.doesNotMatch(connector, /node_modules/u);
  assert.doesNotMatch(workload, /MAISTER_CONNECTOR_STATE_DIRECTORY/u);
  assert.match(workload, /workload.sock<\/string><string>312<\/string><string>311<\/string><string>311<\/string>/u);
  if (process.platform === "darwin") {
    for (const body of Object.values(services))
      execFileSync("/usr/bin/plutil", ["-lint", "--", "-"], { input: body });
  }
  const read = (file) => readFileSync(new URL(`../deploy/${file}`, import.meta.url), "utf8");
  assert.match(read("maister-supervisor-connector.service"), /^RestartPreventExitStatus=78$/mu);
  assert.match(read("maister-supervisor-workload.service"), /^Environment=PATH=@MAISTER_NODE_BIN@:\/opt\/maister-supervisor\/current\/supervisor\/node_modules\/\.bin:/mu);
  const unit = read("maister-supervisor-workload.service");
  assert.match(unit, /^ProtectSystem=strict$/mu);
  assert.match(unit, /^PrivateTmp=true$/mu);
  const socket = read("maister-supervisor-workload.socket");
  assert.match(socket, /^SocketMode=0600$/mu);
  assert.match(socket, /^SocketUser=maister-connector$/mu);
});

test("IT-ONB-05 only installer-owned partial directory records can be resumed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "maister-accounts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = new Map();
  let interrupt = true;
  function directory(operation, path, key, value) {
    if (operation === "-list") return [...records].filter(([name]) => name.startsWith(path + "/"))
      .map(([name, fields]) => [name.split("/").at(-1), fields[key]].join(" ")).join("\n");
    const fields = records.get(path) ?? {};
    if (operation === "-read") return Object.entries(fields).filter(([field]) => !key || key === field)
      .map(([field, data]) => field + ": " + data).join("\n");
    assert.equal(operation, "-create");
    assert.equal(fields[key], undefined);
    records.set(path, { ...fields, [key]: value });
    if (interrupt) throw new Error("interrupted");
  }
  const install = () => ensureDarwinIdentity("_service", "/var/db/service", root, root, directory);
  for (let i = 0; i < 4; i++) await assert.rejects(install(), /interrupted/u);
  const user = records.get("/Users/_service");
  assert.equal(user.UniqueID, "300");
  records.set("/Users/_service", { ...user, UserShell: "/bin/sh" });
  await assert.rejects(install(), /UserShell/u);
  records.set("/Users/_service", user);
  records.set("/Groups/other", { PrimaryGroupID: "300" });
  await assert.rejects(install(), /shares an ID/u);
  records.delete("/Groups/other");
  for (let i = 0; i < 5; i++) await assert.rejects(install(), /interrupted/u);
  interrupt = false;
  assert.equal(await install(), 300);
  assert.equal(await install(), 300);
  records.delete("/Users/_service");
  await assert.rejects(install(), /incomplete/u);
});

test("IT-EDGE-HBA-07 replacement requires explicit support for protected browser records", () => {
  assert.throws(() => assertConnectorStateReader({ schemaVersion: 1 }), /cannot read browser enrollment/);
  assert.throws(() => assertConnectorStateReader({ connectorStateReader: 1 }), /cannot read browser enrollment/);
  assert.doesNotThrow(() => assertConnectorStateReader({ connectorStateReader: 2 }));
});

test("IT-SID-01 deployment launchers forward MAISTER_STRUCTURED_ASK_FILE_RUNNERS strictly to workload", () => {
  const withRunners = darwinLaunchdDefinitions(
    "/opt/maister-supervisor/current",
    "/opt/node/bin/node",
    { uid: 311, gid: 311 },
    { uid: 312, gid: 312 },
    { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-6,codex:gpt-5.4" },
  );
  assert.match(
    withRunners["dev.imaister.supervisor.workload"],
    /<key>MAISTER_STRUCTURED_ASK_FILE_RUNNERS<\/key><string>claude:claude-sonnet-4-6,codex:gpt-5\.4<\/string>/u,
  );
  assert.doesNotMatch(
    withRunners["dev.imaister.supervisor.connector"],
    /MAISTER_STRUCTURED_ASK_FILE_RUNNERS/u,
  );

  // Clearing removes it from workload plist; re-setting restores it.
  const cleared = darwinLaunchdDefinitions(
    "/opt/maister-supervisor/current",
    "/opt/node/bin/node",
    { uid: 311, gid: 311 },
    { uid: 312, gid: 312 },
    { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "" },
  );
  assert.doesNotMatch(
    cleared["dev.imaister.supervisor.workload"],
    /MAISTER_STRUCTURED_ASK_FILE_RUNNERS/u,
  );
  const reset = darwinLaunchdDefinitions(
    "/opt/maister-supervisor/current",
    "/opt/node/bin/node",
    { uid: 311, gid: 311 },
    { uid: 312, gid: 312 },
    { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "gemini:gemini-2.5-pro" },
  );
  assert.match(
    reset["dev.imaister.supervisor.workload"],
    /<key>MAISTER_STRUCTURED_ASK_FILE_RUNNERS<\/key><string>gemini:gemini-2\.5-pro<\/string>/u,
  );
  if (process.platform === "darwin") {
    for (const body of Object.values(withRunners)) {
      execFileSync("/usr/bin/plutil", ["-lint", "--", "-"], { input: body });
    }
  }

  const read = (file) => readFileSync(new URL(`../deploy/${file}`, import.meta.url), "utf8");
  const compose = read("compose.enrolled-supervisor.yml");
  const [workloadSection, connectorSection] = compose.split(/\n\s*connector:/u);
  assert.match(workloadSection, /MAISTER_STRUCTURED_ASK_FILE_RUNNERS:/u);
  assert.doesNotMatch(connectorSection, /MAISTER_STRUCTURED_ASK_FILE_RUNNERS/u);
  assert.match(read("maister-supervisor-workload.service"), /^EnvironmentFile=-\/etc\/maister-supervisor\/workload\.env$/mu);
  assert.doesNotMatch(read("maister-supervisor-connector.service"), /workload\.env|MAISTER_STRUCTURED_ASK_FILE_RUNNERS/u);
});
