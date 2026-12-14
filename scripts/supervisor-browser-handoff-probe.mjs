import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer, request as localRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const requireWeb = createRequire(new URL("../web/package.json", import.meta.url));
const { chromium } = requireWeb("@playwright/test");
const exec = promisify(execFile);

function acceptedPeerIsOwnedByDesktop(helper, socket) {
  return new Promise((resolve) => {
    const verifier = spawn(helper, [], { stdio: ["ignore", "ignore", "ignore", socket], timeout: 1_000 });
    verifier.once("error", () => resolve(false));
    verifier.once("exit", (status) => resolve(status === 0));
  });
}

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

test("IT-HBA-08 Darwin loopback identifies a separate client process and its principal", {
  skip: process.platform !== "darwin",
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), "maister-host-browser-peer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, "darwin-peer-probe");
  const source = new URL("./supervisor-browser-peer-darwin-probe.c", import.meta.url);
  execFileSync("/usr/bin/clang", ["-Wall", "-Wextra", "-Werror", decodeURIComponent(source.pathname), "-o", executable]);
  const result = execFileSync(executable, { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.trim(), "matching_tcp_principal=1 matching_tcp_peer=1 wrong_tcp_peer=0");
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

function page(response, script, referrerPolicy = "no-referrer") {
  const cspNonce = randomBytes(18).toString("base64url");
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${cspNonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "Referrer-Policy": referrerPolicy,
  });
  response.end(`<!doctype html><title>MAIster handoff fixture</title><script nonce="${cspNonce}">${script}</script>`);
}

test("IT-EDGE-HBA-05 disposable Chromium requires Web provenance and tab continuity on loopback return", async (t) => {
  const tls = mkdtempSync(join(tmpdir(), "maister-host-browser-probe-"));
  t.after(() => rmSync(tls, { recursive: true, force: true }));
  const cert = join(tls, "cert.pem");
  const key = join(tls, "key.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });

  const tabNonce = randomBytes(32).toString("base64url");
  const publicCandidate = randomBytes(32).toString("base64url");
  let webOrigin;
  let loopbackOrigin;
  let bound = false;

  const local = createHttpServer(async (request, response) => {
    const returnPath = `/return?candidate=${publicCandidate}`;
    if (request.method === "GET" && request.url === "/start" && request.headers["sec-fetch-site"] === "none") {
      page(response, `sessionStorage.setItem("handoff", ${JSON.stringify(tabNonce)});
        location.replace(${JSON.stringify(webOrigin)});`);
    } else if (request.method === "GET" && request.url === returnPath && request.headers.referer === `${webOrigin}/`) {
      page(response, `const nonce = sessionStorage.getItem("handoff");
        sessionStorage.removeItem("handoff");
        if (nonce !== null) {
          fetch("/settle", {method: "POST", headers: {"Content-Type":"application/json"},
            body: JSON.stringify({nonce})}).then((result) => {
            if (result.ok) location.replace(${JSON.stringify(`${webOrigin}/connected`)});
          });
        }`);
    } else if (request.method === "POST" && request.url === "/settle" &&
        request.headers.origin === loopbackOrigin && request.headers["sec-fetch-site"] === "same-origin") {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 128) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      let nonce;
      try {
        ({ nonce } = JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (nonce !== tabNonce || bound) {
        response.writeHead(403).end();
      } else {
        bound = true;
        response.writeHead(204).end();
      }
    } else {
      response.writeHead(403).end();
    }
  });
  const web = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    if (request.url === "/") {
      page(response, `location.replace(${JSON.stringify(`${loopbackOrigin}/return?candidate=${publicCandidate}`)});`, "origin");
    } else {
      response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("connected");
    }
  });
  loopbackOrigin = `http://127.0.0.1:${await listen(t, local)}`;
  webOrigin = `https://127.0.0.1:${await listen(t, web)}`;

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const unrelated = await context.newPage();
  const directReply = await unrelated.goto(`${loopbackOrigin}/return?candidate=${publicCandidate}`);
  assert.equal(directReply.status(), 403);
  await unrelated.goto(webOrigin, { waitUntil: "commit" });
  await unrelated.waitForURL(`${loopbackOrigin}/return?candidate=${publicCandidate}`);
  assert.equal(bound, false);

  const launched = await context.newPage();
  const sawSecretInUrl = [];
  launched.on("request", (request) => {
    if (request.url().includes(tabNonce)) sawSecretInUrl.push(true);
  });
  await launched.goto(`${loopbackOrigin}/start`, { waitUntil: "commit" });
  await launched.waitForURL(`${webOrigin}/connected`, { timeout: 5_000 });
  assert.equal(bound, true);
  assert.deepEqual(sawSecretInUrl, []);
});

test("IT-HBA-08 the shared listener binds only the launched browser tab and retires the socket", async (t) => {
  const { createSupervisorBrowserHandoff } = await import("../runtime/supervisor-browser-handoff.mjs");
  const origin = "https://host-handoff-fixture.example.test";
  const candidate = randomBytes(32).toString("base64url");
  const publicLaunchRef = randomBytes(32).toString("base64url");
  const signal = AbortSignal.timeout(15_000);
  assert.ok(process.platform==="darwin" || process.platform==="linux","This fixture needs a POSIX peer verifier");
  const directory=mkdtempSync(join(tmpdir(),"maister-browser-peer-fixture-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const peer=join(directory,"peer");
  const source=new URL(`../deploy/maister-browser-peer-${process.platform}.c`,import.meta.url);
  execFileSync("cc",["-Wall","-Wextra","-Werror",decodeURIComponent(source.pathname),"-o",peer]);
  const desktop = await createSupervisorBrowserHandoff(origin, (socket) => acceptedPeerIsOwnedByDesktop(peer, socket), signal);
  t.after(desktop.close);
  const local = `http://127.0.0.1:${desktop.attachment.loopbackPort}`;
  const returnUrl = `${local}/return?candidate=${candidate}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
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
  const unrelated = await context.newPage();
  const initiating = await context.newPage();
  let binds = 0;
  const success = await desktop.present(publicLaunchRef, async (entry) => {
    assert.equal((await unrelated.goto(returnUrl)).status(),403);
    await unrelated.goto(`${origin}/host-authorization?launch=${publicLaunchRef}`,{waitUntil:"commit"});
    await unrelated.waitForURL(returnUrl);
    assert.equal(binds,0);
    await initiating.goto(entry,{waitUntil:"commit"});
  }, async (witness) => {
    assert.equal(witness===candidate,true);
    binds++;
  });
  assert.equal(success,true);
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
    if (request.headers.host !== new URL(origin).host || !await acceptedPeerIsOwnedByDesktop(darwinPeer, request.socket)) {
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
