import { execFile, spawn } from "node:child_process";
import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { createSupervisorBrowserHandoff } from "../runtime/supervisor-browser-handoff.mjs";
import { showHostBrowserAuthorization } from "../runtime/supervisor-console.mjs";

const exec = promisify(execFile);
const frameLimit = 4096;
const ref = /^[A-Za-z0-9_-]{43}$/u;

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
  if (!["darwin","linux"].includes(process.platform) || process.getuid?.()===0 || !process.stdin.isTTY || !process.stderr.isTTY ||
      process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) return null;
  if (process.platform==="darwin") {
    const console = await stat("/dev/console");
    if (console.uid!==process.getuid()) return null;
  } else {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
    const opener=await lstat("/usr/bin/xdg-open").catch((error)=>{
      if (error?.code==="ENOENT") return null;
      throw error;
    });
    if (!opener?.isFile() || opener.uid!==0 || (opener.mode&0o022)!==0) return null;
    if (process.env.WAYLAND_DISPLAY) {
      if (!process.env.XDG_RUNTIME_DIR) return null;
      const runtime=await lstat(process.env.XDG_RUNTIME_DIR);
      if (!runtime.isDirectory() || runtime.uid!==process.getuid() || (runtime.mode&0o077)!==0) return null;
    }
  }
  const helper=join(installation,"current/runtime/maister-browser-peer");
  const pathInfo=await lstat(helper).catch((error)=>{
    if (error?.code==="ENOENT") return null;
    throw error;
  });
  return pathInfo?.isFile() && pathInfo.uid===0 && (pathInfo.mode&0o022)===0 ? helper:null;
}

function ownsDesktopPeer(helper,socket) {
  return new Promise((resolve)=>{
    const verifier=spawn(helper,[],{stdio:["ignore","ignore","ignore",socket],timeout:700});
    verifier.once("error",()=>resolve(false));
    verifier.once("exit",(code)=>resolve(code===0));
  });
}

export async function startFromPosixDesktop({launcher,args,origin,helper}) {
  const child=spawn("/usr/bin/sudo",["--",launcher,"start",...args,"--desktop-control"],{
    stdio:["pipe","pipe","inherit"],
  });
  return runDesktopPresentation(child, {
    origin,
    verifyPeer: (socket) => ownsDesktopPeer(helper, socket),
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
    sendInterrupt: true,
  });
}

async function runDesktopPresentation(child, { origin, verifyPeer, openBrowser, sendInterrupt = false }) {
  const abort = new AbortController();
  const frames = browserControlFrames(child.stdout, child.stdin);
  const interrupt = () => {
    abort.abort();
    if (sendInterrupt) void frames.write({ kind: "interrupt" }).catch(() => child.stdin.end());
  };
  process.once("SIGINT", interrupt);
  child.on("error",interrupt);
  child.stdin.on("error", () => abort.abort());
  const ended = new Promise((resolve) => child.once("close", resolve));
  let desktop;
  let completed = false;
  let failed = false;
  try {
    for (;;) {
      const frame=await frames.read();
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
      } else if (frame.kind==="complete") {
        completed = true;
        if (!sendInterrupt) child.stdin.end();
        const exit = await ended;
        if (exit !== 0) throw new Error("The supervisor start process did not complete");
        process.stdout.write(JSON.stringify(frame.result) + "\n");
        return;
      } else if (frame.kind === "failed" && sendInterrupt) {
        failed = true;
        throw new Error(desktopFailureMessage(frame.message));
      } else throw new Error("Unexpected desktop control message");
    }
  } finally {
    desktop?.close();
    process.off("SIGINT",interrupt);
    if (!completed && !failed) child.stdin.end();
    const exit=await ended;
    child.stdin.end();
    if (exit!==0 && !failed) throw new Error("The supervisor start process did not complete");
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
    complete:(result)=>frames.write({kind:"complete",result}),
    fail: (message) => frames.write({ kind: "failed", message: desktopFailureMessage(message) }),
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
    if (failure) throw failure;
    const frame = queue.shift();
    if (queue.length === 0) next = Promise.withResolvers();
    return frame;
  };
}

function desktopFailureMessage(message) {
  const fallback = "The supervisor did not start. Check service status for details.";
  if (typeof message !== "string") return fallback;
  if (/^Browser authorization ended \((authorization_cancelled|authorization_expired|authorization_rejected|personal_registration_disabled)\)\. Run start again when ready\.$/u.test(message)) return message;
  if (/^Web refused the connection \([a-z_]{1,64}\)\. Check maister-supervisor status\.$/u.test(message)) return message;
  if ([
    "An invitation enrollment is pending. Run start with --invitation to resume it.",
    "Personal registration is disabled on this instance. Use an issued invitation with --invitation or --invitation-stdin.",
    "This Web version does not support browser authorization. Use an issued invitation with --invitation or --invitation-stdin.",
    "Browser authorization is unresolved. Run start again to recover the saved attempt.",
    "Browser authorization was interrupted. The next start will settle the saved attempt.",
    "Supervisor operation interrupted",
  ].includes(message)) return message;
  return fallback;
}

export function desktopBrowserEnrollment(desktop, manager, origin, signal, operations) {
  let revision;
  let attachment;
  return {
    async beginBrowser(instance, startRevision, operationSignal) {
      revision = startRevision;
      attachment ??= await desktop.attachment();
      return operations.begin(instance, revision, operationSignal, attachment);
    },
    async presentBrowser(presentation) {
      const bound = await desktop.present(presentation, (candidate) =>
        manager.transition(() => operations.bind(origin, revision, signal, candidate)));
      if (bound || !presentation.publicLaunchRef) return;
      const manual = await manager.transition(() => operations.begin(origin, revision, signal));
      if (manual.state === "present") {
        await desktop.present(manual, () => Promise.reject(new Error("Manual verification requires no local binding")));
      }
      if (manual.state === "terminal") throw new Error(`Browser authorization ended (${manual.reason}).`);
    },
  };
}
