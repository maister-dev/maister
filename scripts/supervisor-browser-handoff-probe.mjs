import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as localRequest } from "node:http";
import { createRequire } from "node:module";
import { createConnection, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { verifyPosixBrowserPeer } from "../deploy/supervisor-browser-parent.mjs";

const requireWeb = createRequire(new URL("../web/package.json", import.meta.url));
const { chromium } = requireWeb("@playwright/test");
const exec = promisify(execFile);

test("IT-EDGE-HBA-05 the listener rejects foreign peer and origin input, then closes if the opener fails", async (t) => {
  const { createSupervisorBrowserHandoff } = await import("../runtime/supervisor-browser-handoff.mjs");
  const signal = AbortSignal.timeout(10_000);
  let samePrincipal = false;
  const desktop = await createSupervisorBrowserHandoff("https://fixture.example.test", () => samePrincipal, signal);
  t.after(desktop.close);
  const local = `http://127.0.0.1:${desktop.attachment.loopbackPort}`;
  function send(path, { method = "GET", headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const request = localRequest(local + path, { method, headers }, (response) => {
        response.resume();
        response.on("end", () => resolve({ status: response.statusCode, headers: response.headers }));
      });
      request.on("error", reject);
      request.end(body);
    });
  }
  const browser = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  await assert.rejects(desktop.present(randomBytes(32).toString("base64url"), async () => {
    assert.equal((await send("/start", { headers: browser })).status, 403);
    samePrincipal = true;
    assert.equal((await send("/start", { headers: { ...browser, host: "foreign.example.test" } })).status, 403);
    const accepted = await send("/start", { headers: browser });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers["referrer-policy"], "no-referrer");
    assert.match(accepted.headers["content-security-policy"], /frame-ancestors 'none'/u);
    assert.equal((await send("/settle", { method: "POST", headers: {
      origin: "https://foreign.example.test", "sec-fetch-site": "cross-site", "content-type": "application/json",
    }, body: "{}" })).status, 403);
    throw new Error("The disposable opener failed");
  }, assert.fail), /disposable opener failed/u);
  await assert.rejects(send("/start"));
});

async function listen(t, server) {
  // Only disposable loopback listeners are used by this feasibility fixture.
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  return server.address().port;
}

test("IT-HBA-08 the shared listener binds only the launched browser tab while the opener stays active", { timeout: 60_000 }, async (t) => {
  const { createSupervisorBrowserHandoff } = await import("../runtime/supervisor-browser-handoff.mjs");
  const origin = "https://host-handoff-fixture.example.test";
  const candidate = randomBytes(32).toString("base64url");
  const publicLaunchRef = randomBytes(32).toString("base64url");
  assert.ok(process.platform==="darwin" || process.platform==="linux","This fixture needs a POSIX peer verifier");
  const directory=mkdtempSync(join(tmpdir(),"maister-browser-peer-fixture-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const peer=join(directory,"peer");
  const source=new URL(`../deploy/maister-browser-peer-${process.platform}.c`,import.meta.url);
  execFileSync("cc",["-Wall","-Wextra","-Werror",decodeURIComponent(source.pathname),"-o",peer]);
  const socketPath = join(directory, "peer.sock");
  const nonTcp = createSocketServer();
  t.after(() => { nonTcp.close(); });
  await once(nonTcp.listen(socketPath), "listening");
  const connection = once(nonTcp, "connection");
  const client = createConnection(socketPath);
  t.after(() => client.destroy());
  const [[accepted]] = await Promise.all([connection, once(client, "connect")]);
  t.after(() => accepted.destroy());
  assert.equal(await verifyPosixBrowserPeer(peer, accepted), false);
  let nextPeer = peer;
  const delayedPeer = join(directory, "delayed-peer");
  if (process.platform === "darwin")
    writeFileSync(delayedPeer, '#!/bin/sh\nsleep 1.1\nexec "$(dirname "$0")/peer"\n', { mode: 0o700 });

  // Finish cold fixture startup before opening the listener. Its own 30 s
  // deadline bounds the handoff, including the deliberately slow verifier.
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const unrelated = await context.newPage();
  const initiating = await context.newPage();
  const desktop = await createSupervisorBrowserHandoff(origin, (socket) => {
    const verifier = nextPeer;
    nextPeer = peer;
    return verifyPosixBrowserPeer(verifier, socket);
  }, t.signal);
  t.after(desktop.close);
  const local = `http://127.0.0.1:${desktop.attachment.loopbackPort}`;
  const returnUrl = `${local}/return?candidate=${candidate}`;
  const responses = [];
  initiating.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === local) responses.push(`${url.pathname} ${response.status()}`);
  });
  await context.route(`${origin}/**`, async (route) => {
    if (route.request().url() !== `${origin}/host-authorization?launch=${publicLaunchRef}`) {
      await route.fulfill({status:200,body:"<!doctype html><title>Connected</title>",contentType:"text/html"});
      return;
    }
    await route.fulfill({
      status:200,
      headers:{"referrer-policy":"origin","content-type":"text/html"},
      body:`<!doctype html><script>location.replace(${JSON.stringify(returnUrl)})</script>`,
    });
  });
  let binds = 0;
  const success = await desktop.present(publicLaunchRef, async (entry) => {
    assert.equal((await unrelated.goto(returnUrl)).status(),403);
    await unrelated.goto(`${origin}/host-authorization?launch=${publicLaunchRef}`,{waitUntil:"commit"});
    await unrelated.waitForURL(returnUrl);
    assert.equal(binds,0);
    if (process.platform === "darwin") nextPeer = delayedPeer;
    await initiating.goto(entry,{waitUntil:"commit"});
    // Some desktop launchers remain active until the browser exits.
    await new Promise(() => {});
  }, async (witness) => {
    assert.equal(witness===candidate,true);
    binds++;
  });
  assert.equal(success, true, `Initiating tab loopback responses: ${responses.join(", ") || "none"}`);
  await initiating.waitForURL(`${origin}/connect-computer?flow=${candidate}`);
  assert.equal(binds,1);
  await assert.rejects(fetch(`${local}/start`));
});

const darwinPeer = process.env.MAISTER_TEST_DARWIN_BROWSER_PEER;

test("IT-HBA-08 macOS opens the verification entry in the Aqua desktop's default browser", {
  skip: process.platform !== "darwin" || !darwinPeer,
  timeout: 12_000,
}, async (t) => {
  const uid = process.getuid();
  assert(uid > 0 && uid === process.geteuid() && uid === statSync("/dev/console").uid);
  assert.equal((await exec("/bin/launchctl", ["managername"], { timeout: 2_000 })).stdout.trim(), "Aqua");
  let origin;
  let browserAgent;
  const { promise: roundTrip, resolve: finish } = Promise.withResolvers();
  const web = createHttpServer(async (request, response) => {
    if (request.headers.host !== new URL(origin).host || !await verifyPosixBrowserPeer(darwinPeer, request.socket)) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === "GET" && request.url === "/start" && request.headers["sec-fetch-site"] === "none" &&
        request.headers["sec-fetch-mode"] === "navigate" && request.headers["sec-fetch-dest"] === "document" && !browserAgent) {
      browserAgent = request.headers["user-agent"];
      response.writeHead(200, {
        "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
      }).end('<!doctype html><title>MAIster desktop check</title><p>Local browser check complete. You can close this tab.</p><script src="/proof.js"></script>');
    } else if (browserAgent && request.method === "GET" && request.url === "/proof.js") {
      response.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" })
        .end("fetch('/settle', {method: 'POST'}).then((reply) => { if (reply.ok) window.close(); });");
    } else if (browserAgent && request.method === "POST" && request.url === "/settle" && request.headers.origin === origin &&
               request.headers["sec-fetch-site"] === "same-origin" && request.headers["user-agent"] === browserAgent) {
      response.writeHead(204, { "Cache-Control": "no-store" }).end(finish);
    } else response.writeHead(404).end();
  });
  origin = `http://127.0.0.1:${await listen(t, web)}`;
  const started = performance.now();
  await Promise.all([exec("/usr/bin/open", [`${origin}/start`], { timeout: 5_000 }), roundTrip]);
  t.diagnostic(`darwin Aqua desktop accepted the default browser and its loopback peer in ${Math.round(performance.now() - started)} ms`);
});
