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
  const abort=new AbortController();
  const interrupt=()=>abort.abort();
  process.once("SIGINT",interrupt);
  const child=spawn("/usr/bin/sudo",["--",launcher,"start",...args,"--desktop-control"],{
    stdio:["pipe","pipe","inherit"],
  });
  child.on("error",interrupt);
  child.stdin.on("error",interrupt);
  const ended=new Promise((resolve)=>child.once("close",(code)=>resolve(code)));
  const frames=browserControlFrames(child.stdout,child.stdin);
  let desktop;
  try {
    for (;;) {
      const frame=await frames.read();
      if (frame.kind==="prepare") {
        desktop?.close();
        // Failure to establish the protected presentation uses the manual path.
        desktop=await createSupervisorBrowserHandoff(origin,(socket)=>ownsDesktopPeer(helper,socket),abort.signal)
          .catch(()=>undefined);
        await frames.write({kind:"attachment",attachment:desktop?.attachment??{mode:"manual",previousLaunchGeneration:null}});
      } else if (frame.kind==="present") {
        showHostBrowserAuthorization(frame.presentation,origin);
        let offered=false;
        let bound=false;
        if (desktop && frame.presentation.publicLaunchRef) {
          bound=await desktop.present(frame.presentation.publicLaunchRef,
            (url)=>exec(process.platform==="darwin"?"/usr/bin/open":"/usr/bin/xdg-open",[url],{timeout:5_000}),async (candidate)=>{
              offered=true;
              await frames.write({kind:"candidate",candidate});
              const answer=await frames.read();
              if (answer.kind!=="binding" || answer.bound!==true) throw new Error("The connector did not bind the browser");
            }).catch(()=>false);
        }
        if (!offered) await frames.write({kind:"candidate",candidate:null});
        await frames.write({kind:"presentation",bound});
      } else if (frame.kind==="complete") {
        process.stdout.write(JSON.stringify(frame.result)+"\n");
        return;
      } else throw new Error("Unexpected desktop control message");
    }
  } finally {
    desktop?.close();
    process.off("SIGINT",interrupt);
    child.stdin.end();
    const exit=await ended;
    if (exit!==0) throw new Error("The supervisor start process did not complete");
  }
}

export function createDesktopControl(input,output) {
  const frames=browserControlFrames(input,output);
  return {
    async attachment() {
      await frames.write({kind:"prepare"});
      const response=await frames.read();
      if (response.kind!=="attachment") throw new Error("The desktop returned an invalid attachment");
      return response.attachment;
    },
    async present(presentation,bind) {
      await frames.write({kind:"present",presentation});
      const response=await frames.read();
      if (response.kind!=="candidate") throw new Error("The desktop returned an invalid candidate");
      if (typeof response.candidate==="string" && ref.test(response.candidate)) {
        let bound=false;
        try { await bind(response.candidate); bound=true; }
        catch { bound=false; }
        finally { await frames.write({kind:"binding",bound}); }
      } else if (response.candidate!==null) throw new Error("The desktop returned an invalid candidate");
      const observed=await frames.read();
      if (observed.kind!=="presentation") throw new Error("The desktop did not report a presentation result");
      return observed.bound===true;
    },
    complete:(result)=>frames.write({kind:"complete",result}),
  };
}
