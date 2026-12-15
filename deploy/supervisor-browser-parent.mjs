import { execFile, spawn } from "node:child_process";
import { lstat, readlink, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { createSupervisorBrowserHandoff } from "../runtime/supervisor-browser-handoff.mjs";
import { showHostBrowserAuthorization, showHostBrowserProgress } from "../runtime/supervisor-console.mjs";

const exec = promisify(execFile);
const frameLimit = 4096;
const ref = /^[A-Za-z0-9_-]{43}$/u;
const connectorReasons = new Set([
  "invitation_expired", "invitation_cancelled", "instance_mismatch", "invitation_invalid", "invitation_already_used",
  "enrollment_identity_conflict", "credential_revoked", "enrollment_pending_redemption", "workload_store_conflict",
  "Expected a versioned MAIster invitation", "TLS certificate validation failed", "different origin or workload store",
  "temporarily unavailable", "supervisor start was superseded by a service stop",
  "Personal registration is disabled on this instance", "This Web version does not support browser authorization",
]);

export function safeDesktopConnectorRefusal(line) {
  const prefix = "Connector refused: ";
  if (!line.startsWith(prefix)) return null;
  const reason = line.slice(prefix.length);
  if (!connectorReasons.has(reason)) return null;
  if (reason === "Personal registration is disabled on this instance" || reason === "This Web version does not support browser authorization")
    return `${reason}. Use an issued invitation with --invitation or --invitation-stdin.`;
  return line;
}

export function browserControlFrames(input,output) {
  const iterator=input[Symbol.asyncIterator]();
  let buffered=Buffer.alloc(0);
  return {
    async read() {
      for (;;) {
        const newline=buffered.indexOf(10);
        if (newline>=0) {
          if (newline>frameLimit) throw new Error("The browser control frame was too large");
          const line=buffered.subarray(0,newline);
          buffered=buffered.subarray(newline+1);
          try {
            return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(line));
          } catch {
            throw new Error("The browser control frame was malformed");
          }
        }
        if (buffered.length>frameLimit) throw new Error("The browser control frame was too large");
        const chunk=await iterator.next();
        if (chunk.done) throw new Error("The browser control channel closed");
        buffered=Buffer.concat([buffered,Buffer.from(chunk.value)]);
      }
    },
    async write(frame) {
      const encoded=Buffer.from(JSON.stringify(frame)+"\n");
      if (encoded.length>frameLimit) throw new Error("The browser control frame was too large");
      await new Promise((resolve,reject)=>output.write(encoded,(error)=>error?reject(error):resolve()));
    },
  };
}

export async function trustedPosixBrowserPeerHelper(installation) {
  const uid = process.getuid?.();
  if (!["darwin","linux"].includes(process.platform) || uid===0 || uid!==process.geteuid?.() || !process.stdin.isTTY || !process.stderr.isTTY ||
      process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) return null;
  if (process.platform==="darwin") {
    const console = await optionalDesktopPath(stat, "/dev/console");
    if (console?.uid!==uid) return null;
  } else {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
    if (!isPublicDesktopExecutable(await optionalDesktopPath(lstat, "/usr/bin/xdg-open"))) return null;
    if (process.env.WAYLAND_DISPLAY) {
      if (!process.env.XDG_RUNTIME_DIR) return null;
      const runtime=await optionalDesktopPath(lstat, process.env.XDG_RUNTIME_DIR);
      if (!runtime?.isDirectory() || runtime.uid!==uid || (runtime.mode&0o077)!==0) return null;
    }
  }
  const root = resolve(installation);
  if (!await hasProtectedParents(root)) return null;
  const activePath = join(root, "current");
  const active = await optionalDesktopPath(lstat, activePath);
  if (!active?.isSymbolicLink() || active.uid!==0) return null;
  const version = await optionalDesktopPath(readlink, activePath);
  if (!version || dirname(version) !== join(root, "releases") || !/^[a-f0-9-]{36}$/u.test(basename(version))) return null;
  const runtime = join(version, "runtime");
  if (!await hasProtectedParents(runtime)) return null;
  const helper = join(runtime, "maister-browser-peer");
  return isPublicDesktopExecutable(await optionalDesktopPath(lstat, helper)) ? helper : null;
}

async function optionalDesktopPath(read, path) {
  try { return await read(path); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(error?.code)) return null;
    throw error;
  }
}

async function hasProtectedParents(directory) {
  for (let path = directory; ; path = dirname(path)) {
    const info = await optionalDesktopPath(lstat, path);
    if (!info?.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) return false;
    if (path === dirname(path)) return true;
  }
}

function isPublicDesktopExecutable(info) {
  return Boolean(info?.isFile() && info.uid === 0 && (info.mode & 0o6022) === 0 && (info.mode & 0o005) === 0o005);
}

/**
 * @param {string} helper
 * @param {import("node:net").Socket} socket
 * @returns {Promise<boolean>}
 */
export function verifyPosixBrowserPeer(helper, socket) {
  // The first macOS launch and process-table scan can exceed the Linux budget.
  const timeout = process.platform === "darwin" ? 3_000 : 700;
  return new Promise((resolve) => {
    const verifier = spawn(helper, [], { stdio: ["ignore", "ignore", "ignore", socket], timeout });
    verifier.once("error", () => resolve(false));
    verifier.once("exit", (code) => resolve(code === 0));
  });
}

export async function startFromPosixDesktop({launcher,args,origin,helper}) {
  const child=spawn("/usr/bin/sudo",["--",launcher,"start",...args,"--desktop-control"],{
    stdio:["pipe","pipe","inherit"],
  });
  return runDesktopPresentation(child, {
    origin,
    verifyPeer: (socket) => verifyPosixBrowserPeer(helper, socket),
    openBrowser: (url) => exec(process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open", [url], { timeout: 5_000 }),
  });
}

export async function startFromWindowsDesktop(origin, helper) {
  const child = spawn(helper, ["desktop-broker", origin], { stdio: ["pipe", "pipe", "inherit"] });
  return runDesktopPresentation(child, {
    origin,
    async verifyPeer(socket) {
      try {
        await exec(helper, ["desktop-peer", String(socket.remotePort), String(socket.localPort)], { timeout: 700, windowsHide: true });
        return true;
      } catch {
        return false;
      }
    },
    openBrowser: (url) => exec(helper, ["desktop-open", url], { timeout: 5_000, windowsHide: true }),
    keepInputUntilExit: true,
  });
}

async function runDesktopPresentation(child, { origin, verifyPeer, openBrowser, keepInputUntilExit = false }) {
  const abort = new AbortController();
  const frames = browserControlFrames(child.stdout, child.stdin);
  let receivedFrame = false;
  let interruption;
  const interrupt = () => {
    if (interruption) return;
    interruption = Object.assign(new Error("Supervisor operation interrupted"), { code: "ABORT_ERR" });
    abort.abort(interruption);
    if (receivedFrame) void frames.write({ kind: "interrupt" }).catch(() => child.stdin.end());
    else child.kill("SIGTERM");
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  child.on("error", () => abort.abort());
  child.stdin.on("error", () => abort.abort());
  const ended = new Promise((resolve) => child.once("close", resolve));
  let desktop;
  try {
    for (;;) {
      const frame=await frames.read();
      receivedFrame = true;
      if (frame.kind==="prepare") {
        desktop?.close();
        // Failure to establish the protected presentation uses the manual path.
        desktop=await createSupervisorBrowserHandoff(origin,verifyPeer,abort.signal)
          .catch(()=>undefined);
        await frames.write({kind:"attachment",attachment:desktop?.attachment??{mode:"manual",previousLaunchGeneration:null}});
      } else if (frame.kind==="present") {
        showHostBrowserAuthorization(frame.presentation,origin);
        let offered=false;
        let bound=false;
        if (desktop && frame.presentation.publicLaunchRef) {
          bound=await desktop.present(frame.presentation.publicLaunchRef,openBrowser,async (candidate)=>{
              offered=true;
              await frames.write({kind:"candidate",candidate});
              const answer=await frames.read();
              if (answer.kind!=="binding" || answer.bound!==true) throw new Error("The connector did not bind the browser");
            }).catch(()=>false);
        }
        if (!offered) await frames.write({kind:"candidate",candidate:null});
        await frames.write({kind:"presentation",bound});
      } else if (frame.kind === "approved" || frame.kind === "registered") {
        showHostBrowserProgress(frame.kind);
      } else if (frame.kind==="complete") {
        if (!keepInputUntilExit) child.stdin.end();
        const exit = await ended;
        if (exit !== 0) throw new Error("The supervisor start process did not complete");
        process.stdout.write(JSON.stringify(frame.result) + "\n");
        return;
      } else if (frame.kind === "failed") {
        const failure = new Error(desktopFailureMessage(frame.message));
        if (frame.code === "ABORT_ERR") Object.assign(failure, { code: "ABORT_ERR" });
        throw failure;
      } else throw new Error("Unexpected desktop control message");
    }
  } catch (error) {
    if (interruption && error?.code !== "ABORT_ERR") throw interruption;
    throw error;
  } finally {
    desktop?.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    child.stdin.end();
    await ended;
  }
}

export function createDesktopControl(input,output,interrupt) {
  const frames=browserControlFrames(input,output);
  const read = interrupt ? interruptibleFrames(frames, interrupt) : () => frames.read();
  return {
    async attachment() {
      await frames.write({kind:"prepare"});
      const response=await read();
      if (response.kind!=="attachment") throw new Error("The desktop returned an invalid attachment");
      return response.attachment;
    },
    async present(presentation,bind) {
      await frames.write({kind:"present",presentation});
      const response=await read();
      if (response.kind!=="candidate") throw new Error("The desktop returned an invalid candidate");
      if (typeof response.candidate==="string" && ref.test(response.candidate)) {
        let bound=false;
        try { await bind(response.candidate); bound=true; }
        catch { bound=false; }
        finally { await frames.write({kind:"binding",bound}); }
      } else if (response.candidate!==null) throw new Error("The desktop returned an invalid candidate");
      const observed=await read();
      if (observed.kind!=="presentation") throw new Error("The desktop did not report a presentation result");
      return observed.bound===true;
    },
    progress: (kind) => frames.write({ kind }),
    complete:(result)=>frames.write({kind:"complete",result}),
    fail: (error) => frames.write({
      kind: "failed",
      message: desktopFailureMessage(error instanceof Error ? error.message : error),
      ...(error?.code === "ABORT_ERR" ? { code: "ABORT_ERR" } : {}),
    }),
    close: () => { if (interrupt) input.destroy(); },
  };
}

function interruptibleFrames(frames, interrupt) {
  let next = Promise.withResolvers();
  let failure;
  const queue = [];
  void (async () => {
    try {
      for (;;) {
        const frame = await frames.read();
        if (frame.kind === "interrupt") {
          interrupt();
          continue;
        }
        if (queue.length >= 2) throw new Error("The desktop sent too many unsolicited control frames");
        queue.push(frame);
        next.resolve();
      }
    } catch (error) {
      failure = error;
      next.resolve();
      interrupt();
    }
  })();
  return async () => {
    await next.promise;
    if (failure && queue.length === 0) throw failure;
    const frame = queue.shift();
    if (queue.length === 0 && !failure) next = Promise.withResolvers();
    return frame;
  };
}

function desktopFailureMessage(message) {
  const fallback = "The supervisor did not start. Check service status for details.";
  if (typeof message !== "string") return fallback;
  const refusal = safeDesktopConnectorRefusal(message);
  if (refusal) return refusal;
  if (/^Browser authorization ended \((authorization_cancelled|authorization_expired|authorization_rejected|personal_registration_disabled)\)\. Run start again when ready\.$/u.test(message)) return message;
  if (/^Web refused the connection \([a-z_]{1,64}\)\. Check maister-supervisor status\.$/u.test(message)) return message;
  if ([
    "An invitation enrollment is pending. Run start with --invitation to resume it.",
    "Personal registration is disabled on this instance. Use an issued invitation with --invitation or --invitation-stdin.",
    "This Web version does not support browser authorization. Use an issued invitation with --invitation or --invitation-stdin.",
    "Browser authorization timed out. Run start again when ready.",
    "Browser authorization is unresolved. Run start again to recover the saved attempt.",
    "Browser authorization was interrupted. The next start will settle the saved attempt.",
    "The other start command ended before browser authorization completed. Run start again to continue.",
    "The browser authorization was superseded by another service transition.",
    "The workload stopped during browser authorization.",
    "Supervisor operation interrupted",
  ].includes(message)) return message;
  return fallback;
}

export function desktopBrowserEnrollment(desktop, manager, origin, signal, operations) {
  let revision;
  let attachment;
  let manualOnly = false;
  return {
    async beginBrowser(instance, startRevision, operationSignal) {
      revision = startRevision;
      if (!manualOnly) attachment ??= await desktop.attachment();
      const stage = await operations.begin(instance, revision, operationSignal, attachment);
      // Polling backoff can outlive the parent loopback listener. Reattach on
      // retry so recovered requests can use a live generation.
      if (stage.state === "retry") attachment = undefined;
      return stage;
    },
    async presentBrowser(presentation) {
      const bound = await desktop.present(presentation, (candidate) =>
        manager.transition(() => operations.bind(origin, revision, signal, candidate)));
      if (bound || !presentation.publicLaunchRef) return;
      manualOnly = true;
      attachment = undefined;
      const manual = await manager.transition(() => operations.begin(origin, revision, signal));
      if (manual.state === "present") {
        await desktop.present(manual, () => Promise.reject(new Error("Manual verification requires no local binding")));
      }
      if (manual.state === "retry" || manual.state === "enrolled" || manual.state === "terminal") return manual;
    },
  };
}
