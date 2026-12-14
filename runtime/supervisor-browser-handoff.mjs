import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import { supervisorWebOrigin } from "./supervisor-start-controller.mjs";

const reference = /^[A-Za-z0-9_-]{43}$/u;
const loopbackAddress = "127.0.0.1";

/**
 * This listener belongs to the unelevated desktop parent. A platform verifier
 * must positively identify the peer of the accepted socket before any document is sent.
 */
export async function createSupervisorBrowserHandoff(input, verifyPeer, signal) {
  const origin = supervisorWebOrigin(input);
  if (typeof verifyPeer !== "function") throw new Error("A desktop peer verifier is required");
  signal.throwIfAborted();
  const launchGeneration = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const arrival = Promise.withResolvers();
  let ref;
  let bind;
  let timer;
  let settled = false;
  let presented = false;
  let closed = false;
  let replyFlushed = false;
  let localOrigin;

  const server = createServer({ headersTimeout:3_000, requestTimeout:5_000, maxHeaderSize:4096 },(request,response) => {
    void route(request,response).catch(() => {
      if (!response.headersSent) response.writeHead(403,{"Cache-Control":"no-store"}).end();
      else response.destroy();
    });
  });
  server.maxConnections = 16;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort",close);
    arrival.resolve(false);
    server.close();
    if (replyFlushed) {
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 750).unref();
    } else server.closeAllConnections();
  }

  function html(response, script) {
    const nonceForScript = randomBytes(18).toString("base64url");
    response.writeHead(200,{
      "Content-Type":"text/html; charset=utf-8",
      "Cache-Control":"no-store",
      "Referrer-Policy":"no-referrer",
      "X-Content-Type-Options":"nosniff",
      "Content-Security-Policy":`default-src 'none'; script-src 'nonce-${nonceForScript}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    });
    response.end(`<!doctype html><title>MAIster</title><script nonce="${nonceForScript}">${script}</script>`);
  }

  async function route(request,response) {
    const localHost = new URL(localOrigin).host;
    if (!ref || closed || settled || request.headers.host !== localHost ||
        request.socket.localAddress !== loopbackAddress || request.socket.remoteAddress !== loopbackAddress ||
        !await verifyPeer(request.socket) || closed || settled) throw new Error("Desktop peer unavailable");
    const document = request.headers["sec-fetch-mode"] === "navigate" && request.headers["sec-fetch-dest"] === "document";
    const prefetch = request.headers["sec-purpose"] || request.headers.purpose;
    if (request.method === "GET" && request.url === "/start" && document && !prefetch &&
        request.headers["sec-fetch-site"] === "none" && !presented) {
      presented = true;
      const bootstrap = `${origin}/host-authorization?launch=${ref}`;
      html(response,`sessionStorage.setItem("maister-host-handoff",${JSON.stringify(nonce)});
        location.replace(${JSON.stringify(bootstrap)});`);
      return;
    }
    const candidate = /^\/return\?candidate=([A-Za-z0-9_-]{43})$/u.exec(request.url??"")?.[1];
    if (request.method === "GET" && candidate && document && !prefetch && presented &&
        request.headers.referer === `${origin}/`) {
      html(response,`const value=sessionStorage.getItem("maister-host-handoff");
        sessionStorage.removeItem("maister-host-handoff");
        if(value) fetch("/settle",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({nonce:value,candidate:${JSON.stringify(candidate)}})}).then((result)=>{
          if(result.ok) location.replace(${JSON.stringify(`${origin}/connect-computer?flow=${candidate}`)});
        });`);
      return;
    }
    if (request.method !== "POST" || request.url !== "/settle" || !presented ||
        request.headers.origin !== localOrigin || request.headers["sec-fetch-site"] !== "same-origin" ||
        request.headers["content-type"] !== "application/json") throw new Error("Invalid handoff request");
    const parts = [];
    let bytes = 0;
    for await (const part of request) {
      bytes += part.length;
      if (bytes > 160) throw new Error("Desktop handoff exceeded its byte limit");
      parts.push(part);
    }
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (settled || Object.keys(body).length !== 2 || typeof body.nonce !== "string" || !reference.test(body.nonce) ||
        !timingSafeEqual(Buffer.from(body.nonce), Buffer.from(nonce)) || typeof body.candidate !== "string" ||
        !reference.test(body.candidate) || !bind) throw new Error("Desktop handoff proof is invalid");
    settled = true;
    let status;
    try {
      await bind(body.candidate);
      status = 204;
    } catch {
      status = 409;
    }
    response.writeHead(status, { "Cache-Control": "no-store", Connection: "close" }).end(() => {
      replyFlushed = true;
      arrival.resolve(status === 204);
      close();
    });
  }

  await new Promise((resolve,reject) => {
    server.once("error",reject);
    server.listen({port:0,host:loopbackAddress,exclusive:true}, () => {
      server.off("error", reject);
      server.on("error", close);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string" || address.port < 1024) {
    close();
    throw new Error("The desktop loopback endpoint is unavailable");
  }
  signal.addEventListener("abort",close,{once:true});
  timer = setTimeout(close,30_000);
  localOrigin = `http://${loopbackAddress}:${address.port}`;
  if (signal.aborted) {
    close();
    signal.throwIfAborted();
  }
  return {
    attachment:{mode:"loopback",loopbackPort:address.port,launchGeneration,previousLaunchGeneration:null},
    async present(publicLaunchRef,openBrowser,bindCandidate) {
      if (signal.aborted || !server.listening || ref || !reference.test(publicLaunchRef)) return false;
      ref = publicLaunchRef;
      bind = bindCandidate;
      try {
        const launch = Promise.resolve().then(() => openBrowser(`${localOrigin}/start`));
        return await Promise.race([arrival.promise, launch.then(() => arrival.promise)]);
      } finally {
        close();
      }
    },
    close,
  };
}
