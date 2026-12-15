import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { supervisorArchiveName, verifySupervisorArchive } from "../runtime/supervisor-release-verification.mjs";
import { operatorCommands, promptInvitation, readInvitationStdin, showHostBrowserAuthorization, showHostBrowserProgress } from "../runtime/supervisor-console.mjs";
import { createDesktopControl, desktopBrowserEnrollment, safeDesktopConnectorRefusal, startFromWindowsDesktop } from "./supervisor-browser-parent.mjs";
import { assertConnectorStateReader, withInstallationTransition, withStartCoordinator } from "./supervisor-install-lock.mjs";
import { startSupervisor, stopSupervisor, supervisorWebOrigin } from "../runtime/supervisor-start-controller.mjs";

const helper = fileURLToPath(new URL("../runtime/maister-supervisor-native.exe", import.meta.url));
const workload = "MAIsterWorkload";
const connector = "MAIsterConnector";

function native(args, options = {}) {
  return execFileSync(helper, args, { timeout: 35_000, encoding: "utf8", windowsHide: true, ...options });
}

function control(action, signal, fields) {
  return new Promise((resolve, reject) => {
    const browserAction = action.startsWith("browser-");
    const child = spawn(helper, ["control"], { signal, windowsHide: true, stdio: ["pipe", "pipe", browserAction ? "pipe" : "inherit"] });
    const parts = [];
    let length = 0;
    let diagnostic = "";
    child.stderr?.on("data", (data) => {
      if (diagnostic.length < 1024) diagnostic += data.toString("utf8").slice(0, 1024 - diagnostic.length);
    });
    child.stdout.on("data", (data) => {
      length += data.length;
      if (length > 8192) {
        child.kill();
        reject(new Error("The service control response exceeded its byte limit"));
      } else parts.push(data);
    });
    child.stdin.once("error", reject);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        const refusal = diagnostic.split(/\r?\n/u).map((line) =>
          safeDesktopConnectorRefusal(line.replace(/^MAIster Windows service: /u, ""))).find(Boolean);
        reject(new Error(refusal ?? `Native connector ${action} failed. Check service status.`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));
      } catch {
        reject(new Error("The native connector returned invalid status"));
      }
    });
    child.stdin.end(JSON.stringify({ action, ...fields }));
  });
}

function serviceActive(name) {
  return JSON.parse(native(["status", name])) === true;
}

function connectorStatus(running, signal) {
  // Only the service identity can inspect enrollment state.
  return running ? control("status", signal) : { connection: "disconnected", enrollment: "unknown" };
}

/** @returns {import("../runtime/supervisor-start-controller.mjs").ServiceManager} */
function manager(signal) {
  const { Release } = JSON.parse(native(["paths"]));
  return {
    transition: (operation, operationSignal = signal) => withInstallationTransition(join(Release, "installation-transition.lock"), operation, operationSignal),
    coordinateStart:(operation) => withStartCoordinator(join(Release,"browser-start.lock"),operation),
    async startWorkload() {
      native(["start", workload]);
      native(["start", connector]);
    },
    prepareEnrollment: (origin, signal) => control("prepare-start", signal, { origin }),
    enroll: (origin, invitation, signal) => control("enroll", signal, { origin, invitation }),
    beginBrowser:(origin,revision,signal) => control("browser-begin",signal,{origin,revision}),
    advanceBrowser:(origin,revision,signal) => control("browser-step",signal,{origin,revision}),
    cancelBrowser:(origin,revision,signal) => control("browser-cancel",signal,{origin,revision}),
    async startConnector() {
      await control("finish-stop", signal);
      await control("start-connector", signal);
      native(["enable", workload]);
      native(["enable", connector]);
    },
    status: (signal) => connectorStatus(serviceActive(connector), signal),
    workloadRunning: () => serviceActive(workload),
    async pauseAdmission(signal) {
      if (!serviceActive(connector)) native(["start-drained", connector]);
      await control("pause-for-stop", signal);
    },
    stopEvidence: (signal) => control("stop-evidence", signal),
    async stopServices() {
      native(["disable", connector]);
      native(["disable", workload]);
      if (serviceActive(connector)) {
        await control("stop-connector", signal);
        await control("finish-stop", signal);
      }
      native(["stop", connector]);
      native(["stop", workload]);
    },
  };
}

async function install(args) {
  const { values } = parseArgs({ args, options: {
    "release-dir": { type: "string" }, "verification-key": { type: "string" }, "build-id": { type: "string" }, upgrade: { type: "boolean" },
  } });
  if (!values["release-dir"] || !values["verification-key"])
    throw new Error("Supply --release-dir and the independently trusted --verification-key");
  native(["init"]);
  const { Release } = JSON.parse(native(["paths"]));
  await withInstallationTransition(join(Release, "installation-transition.lock"), async () => {
    const source = resolve(values["release-dir"]);
    const verificationKey = resolve(values["verification-key"]);
    const archives = (await readdir(source)).filter((name) => supervisorArchiveName.test(name));
    if (archives.length !== 1) throw new Error("Supply a single signed Windows supervisor archive");
    const [archiveName] = archives;
    const releases = join(Release, "releases");
    await mkdir(releases, { recursive: true });
    const staged = await mkdtemp(join(releases, ".install-"));
    try {
      const archive = join(staged, archiveName);
      for (const suffix of ["", ".sha256", ".sha256.sig"]) {
        await copyFile(join(source, archiveName + suffix), archive + suffix, constants.COPYFILE_EXCL);
      }
      const digest = await verifySupervisorArchive(archive, verificationKey);
      const contents = join(staged, "contents");
      await mkdir(contents);
      const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      execFileSync(tar, ["-xzf", archive, "-C", contents, "--no-same-owner", "--no-same-permissions"],
        { timeout: 120_000, stdio: "inherit", windowsHide: true });
      const manifest = JSON.parse(await readFile(join(contents, "supervisor", "release-manifest.json"), "utf8"));
      const { target, buildId, release } = manifest;
      if (target !== `win32-${process.arch}` || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(buildId) ||
        archiveName !== `maister-supervisor-${release}-${target}-${buildId}.tar.gz` ||
        (values["build-id"] !== undefined && values["build-id"] !== buildId))
        throw new Error("The signed package does not match this Windows target or approved build");
      const destination = join(releases, buildId);
      let previous;
      try {
        previous = JSON.parse(await readFile(join(Release, "current.json"), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (previous && previous.buildId !== buildId && !values.upgrade)
        throw new Error("Stop the services and repeat install-service with --upgrade");
      if (previous && (serviceActive(connector) || serviceActive(workload)))
        throw new Error("Stop the workload and connector before reinstalling");
      if (previous && previous.buildId !== buildId) assertConnectorStateReader(manifest);
      try {
        const current = await lstat(destination);
        if (!current.isDirectory() || (await readFile(join(destination, "archive.sha256"), "utf8")) !== digest)
          throw new Error("A different release already uses this build ID");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await writeFile(join(contents, "archive.sha256"), digest, { flag: "wx" });
        await copyFile(process.execPath, join(contents, "runtime", "node.exe"), constants.COPYFILE_EXCL);
        await rename(contents, destination);
      }
      const candidateHelper = join(destination, "runtime", "maister-supervisor-native.exe");
      execFileSync(candidateHelper, ["install", destination, join(destination, "runtime", "node.exe")],
        { timeout: 35_000, stdio: "inherit", windowsHide: true });
      execFileSync(candidateHelper, ["activate", buildId],
        { timeout: 35_000, stdio: "inherit", windowsHide: true });
      process.stdout.write(JSON.stringify({ buildId, target, release }) + "\n");
    } finally {
      await rm(staged, { force: true, recursive: true });
    }
  });
}

export async function runWindowsLauncher(command, args) {
  if (command === "install-service") return install(args);
  if (command === "status" && args.length === 0) {
    const services = { workload: serviceActive(workload), connector: serviceActive(connector) };
    const status = await connectorStatus(services.connector);
    process.stdout.write(JSON.stringify({ ...status, services }) + "\n");
    return;
  }
  const abort = new AbortController();
  const onInterrupt = () => abort.abort(Object.assign(new Error("Supervisor operation interrupted"), { code: "ABORT_ERR" }));
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  let desktop;
  try {
    if (command === "start") {
      const desktopControl = args.at(-1) === "--desktop-control";
      const parsedArgs = desktopControl ? args.slice(0, -1) : args;
      const { values } = parseArgs({ args: parsedArgs, options: { web: { type: "string" }, invitation: {type:"boolean"}, "invitation-stdin": { type: "boolean" } } });
      if (!values.web || (values.invitation && values["invitation-stdin"]))
        throw new Error("Usage: maister-supervisor start --web HTTPS_ORIGIN [--invitation | --invitation-stdin]");
      const origin = supervisorWebOrigin(values.web);
      const invitationMode = Boolean(values.invitation || values["invitation-stdin"]);
      if (desktopControl) {
        if (invitationMode || process.stdin.isTTY || process.stdout.isTTY) throw new Error("Invalid Windows supervisor desktop channel");
        desktop = createDesktopControl(process.stdin, process.stdout, onInterrupt);
      } else if (!invitationMode && process.stdin.isTTY && process.stderr.isTTY &&
          JSON.parse(native(["desktop-eligible"])) === true) {
        return await startFromWindowsDesktop(origin, helper);
      }
      const services = manager(abort.signal);
      const browser = desktop && desktopBrowserEnrollment(desktop, services, origin, abort.signal, {
        begin: (instance, revision, signal, presentation) => control("browser-begin", signal, { origin: instance, revision, presentation }),
        bind: (instance, revision, signal, candidate) => control("browser-bind", signal, { origin: instance, revision, candidate }),
      });
      if (browser) services.beginBrowser = browser.beginBrowser;
      services.onBrowserProgress = desktop ? desktop.progress : showHostBrowserProgress;
      const result = await startSupervisor(services, {
        origin, signal: abort.signal,
        invitation: desktop ? async () => { throw new Error("An invitation enrollment is pending. Run start with --invitation to resume it."); }
          : values["invitation-stdin"] ? () => readInvitationStdin(process.stdin, abort.signal) : () => promptInvitation(abort.signal),
        invitationMode,
        ...(browser ? { presentBrowser: browser.presentBrowser } : process.stdin.isTTY && process.stderr.isTTY ? {
          presentBrowser:(presentation) => showHostBrowserAuthorization(presentation,origin),
        } : {}),
      });
      if (desktop) await desktop.complete(result);
      else process.stdout.write(JSON.stringify(result) + "\n");
      return;
    }
    const services = manager(abort.signal);
    if (command === "service" && args.length === 1) {
      if (args[0] === "stop") return stopSupervisor(services, { signal: abort.signal });
      if (args[0] === "start") return services.transition(async () => {
        await services.startWorkload();
        await services.startConnector();
      });
    }
    if (args.length === 0 && operatorCommands.includes(command)) {
      process.stdout.write(JSON.stringify(await services.transition(() => control(command, abort.signal))) + "\n");
      return;
    }
    throw new Error("Use start --web, status, service start|stop, pause, resume, rotate, unpair or install-service on Windows");
  } catch (error) {
    if (desktop) await desktop.fail(error).catch(() => undefined);
    throw error;
  } finally {
    desktop?.close();
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}
