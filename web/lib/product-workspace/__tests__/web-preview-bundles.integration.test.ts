import type { Db } from "@/lib/execution-host/db";
import type { Page } from "@playwright/test";

import { execFile as run } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";

import { chromium } from "@playwright/test";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { expect, it, onTestFinished, vi } from "vitest";

import { GET as readPreviewContent } from "@/app/api/preview-content/[sessionId]/[...parts]/route";
import { POST as exchangePreviewSession } from "@/app/api/runs/[runId]/web-previews/[bundleId]/route";
import { GET as readPreviewCatalog } from "@/app/api/runs/[runId]/web-previews/route";
import { projectMembers, users, webPreviewSessions } from "@/lib/db/schema";
import { bindMediaPublicationSeal, reserveMediaPublication } from "@/lib/execution-host/media-publication-evidence";
import { publishRuntimeObject } from "@/lib/execution-host/runtime-objects";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { startPreviewTlsIngress } from "@/test-support/preview-tls-ingress";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import { publishWebPreviewBundle, readStaticWebPreview, webPreviewDeclaration } from "../web-preview-bundles";
import { createWebPreviewSession, revokeWebPreviewSession } from "../web-preview-sessions";

const exec = promisify(run);
const require = createRequire(import.meta.url);
let fixtureDb: Db;
let fixtureReviewerId: string;
vi.mock("@/lib/db/client", () => ({ getDb: () => fixtureDb }));
vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: fixtureReviewerId }),
}));

it("E2E-PVE-01 E2E-PVE-02 E2E-PVE-03 opens sealed static evidence and a real Playwright report in isolated browser sessions", async () => {
  const root = await mkdtempReal("r3-preview-report-");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const database = await startMainPostgresTestDb({ databaseName: "r3_web_preview_bundles" });
  onTestFinished(() => database.stop());
  fixtureDb = database.db as unknown as Db;
  const testFolder = join(root, "tests");
  const reportFolder = join(root, "report");
  const playwrightModule = require.resolve("@playwright/test");
  await mkdir(testFolder);
  await writeFile(join(testFolder, "checkout.spec.cjs"), `
    const {test}=require(${JSON.stringify(playwrightModule)});
    test("opens the reviewed checkout", async ({}, info) => {
      await info.attach("Review evidence", {body: Buffer.from("Authorized report member"), contentType: "text/plain"});
    });`);
  const config = join(root, "playwright.config.cjs");
  await writeFile(config, `module.exports = { testDir: ${JSON.stringify(testFolder)},
    outputDir: ${JSON.stringify(join(root, "results"))}, workers: 1,
    reporter: [["html", { outputFolder: ${JSON.stringify(reportFolder)}, open: "never" }]] };`);
  await exec(process.execPath, [require.resolve("@playwright/test/cli"), "test", "--config", config], { timeout: 30_000 });
  const report = await readFile(join(reportFolder, "index.html"), "utf8");
  await writeFile(join(reportFolder, "index.html"), report.replace("</head>",
    '<link rel="stylesheet" href="./qualification.css"><script defer src="./qualification.js"></script></head>'));
  await writeFile(join(reportFolder, "qualification.css"), "html { --fixture-member-loaded: yes; }");
  await writeFile(join(reportFolder, "qualification.js"), `
    document.documentElement.dataset.member = "loaded";
    try { localStorage.setItem("preview-test", "separate"); document.documentElement.dataset.storage = "available"; }
    catch { document.documentElement.dataset.storage = "isolated"; }
    fetch("http://127.0.0.1:" + location.port + "/unexpected").then(
      () => { document.documentElement.dataset.network = "open"; },
      () => { document.documentElement.dataset.network = "blocked"; });
  `);

  const project = await seedProjectRow(database.db);
  const runId = await seedRun(database.db, { projectId: project.id, runKind: "flow", status: "Review" });
  const reviewerId = randomUUID();
  fixtureReviewerId = reviewerId;
  const otherId = randomUUID();
  await fixtureDb.insert(users).values([
    { id: reviewerId, email: "report-reviewer@example.test", accountStatus: "active" },
    { id: otherId, email: "outside-reviewer@example.test", accountStatus: "active" },
  ]);
  const membershipId = randomUUID();
  await fixtureDb.insert(projectMembers).values({ id: membershipId, projectId: project.id, userId: reviewerId, role: "member" });
  const { hosts } = await fakeExecutionHosts(fixtureDb, { runId });
  const publisher = await hosts.forRun(runId, { reason: "launch" });

  async function seal(path: string, bytes: Buffer, mediaType = "application/octet-stream") {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const publication = await reserveMediaPublication(fixtureDb, {
      runId, producerScope: "playwright", intentKey: path, requestDigest: sha256,
      source: { kind: "named_output", attemptId: randomUUID(), outputName: path, displayName: path },
    });
    await publishRuntimeObject({ client: publisher, objectId: publication.reservedObjectId, kind: "generated_artifact",
      mimeType: mediaType, logicalName: path.split("/").at(-1)!, retentionClass: "run", bytes });
    await fixtureDb.transaction((tx) => bindMediaPublicationSeal(tx, publication, {
      generation: 1, sha256, sizeBytes: BigInt(bytes.length), verifiedMediaType: mediaType,
    }));
    return { path, attachmentId: publication.id };
  }
  const members = [];
  for (const path of await readdir(reportFolder, { recursive: true })) {
    if (!/\.(?:html|txt|css|js)$/u.test(path)) continue;
    members.push(await seal(path, await readFile(join(reportFolder, path))));
  }
  const declaration = webPreviewDeclaration.parse({
    intentKey: "playwright-report", label: "Checkout report", profile: "interactive", entryPath: "index.html", members,
  });
  const { bundle } = await publishWebPreviewBundle(fixtureDb, runId, declaration, {
    userId: reviewerId, authorize: authorizeRunMediaReader(runId, reviewerId),
  });
  const staticMembers = await Promise.all([
    seal("static/index.html", Buffer.from('<style>h2 { color: rgb(12, 34, 56) }</style><h2>Review summary</h2><img src="diagram.png" alt="Retained image"><img src="https://outside.example/hidden.png" alt="Untrusted resource">')),
    seal("static/diagram.png", await sharp({
      create: { width: 4, height: 3, channels: 3, background: "#283c52" },
    }).png().toBuffer(), "image/png"),
  ]);
  const { bundle: staticBundle } = await publishWebPreviewBundle(fixtureDb, runId, webPreviewDeclaration.parse({
    intentKey: "static-retained", label: "Static report", profile: "static", entryPath: "static/index.html", members: staticMembers,
  }), { userId: reviewerId, authorize: authorizeRunMediaReader(runId, reviewerId) });
  await rm(reportFolder, { recursive: true, force: true });
  let unwantedRequests = 0;
  const serveGateway = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    try {
      const protocol = incoming.headers["x-forwarded-proto"] === "https" ? "https" : "http";
      const url = new URL(incoming.url ?? "/", `${protocol}://${incoming.headers.host}`);
      if (url.pathname === "/unexpected") unwantedRequests++;
      if (url.pathname === "/embed") {
        outgoing.writeHead(200, { "Content-Type": "text/html" });
        outgoing.end("<!doctype html><title>MAIster fixture</title>");
        return;
      }
      const [, , , sessionId, ...parts] = url.pathname.split("/");
      const response = await readPreviewContent(new Request(url, {
        headers: { host: incoming.headers.host ?? "", ...(incoming.headers.cookie && { cookie: incoming.headers.cookie }) },
      }), { params: Promise.resolve({ sessionId, parts }) });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      outgoing.writeHead(500);
      outgoing.end();
    }
  };
  let gateway = createServer(serveGateway);
  const closeGateway = async () => {
    gateway.closeAllConnections();
    await new Promise<void>((resolve, reject) => gateway.close((error) => error ? reject(error) : resolve()));
  };
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  onTestFinished(() => { if (gateway.listening) return closeGateway(); });
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("Preview test listener did not bind");
  const tls = process.env.MAISTER_R3_PREVIEW_TLS === "1"
    ? await startPreviewTlsIngress(root, address.port)
    : undefined;
  if (tls) onTestFinished(tls.stop);
  vi.stubEnv("MAISTER_PREVIEW_ORIGIN_BASE", tls?.previewOriginBase ?? `http://localhost:${address.port}`);
  vi.stubEnv("MAISTER_PREVIEW_LOCAL_HTTP", tls ? undefined : "1");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const appOrigin = tls?.appOrigin ?? `http://127.0.0.1:${address.port}`;
  const catalog = () => readPreviewCatalog(new Request(`${appOrigin}/api/runs/${runId}/web-previews`), {
    params: Promise.resolve({ runId }),
  });
  expect(await (await catalog()).json()).toMatchObject({ interactiveAvailable: true });
  vi.stubEnv("MAISTER_PREVIEW_ORIGIN_BASE", "https://previews.example.com");
  expect(await (await catalog()).json()).toMatchObject({
    interactiveAvailable: false,
    items: expect.arrayContaining([expect.objectContaining({ id: staticBundle.id, profile: "static" })]),
  });
  const disabled = await exchangePreviewSession(new Request(`${appOrigin}/api/runs/${runId}/web-previews/${bundle.id}`, {
    method: "POST",
    headers: { origin: appOrigin },
  }), { params: Promise.resolve({ runId, bundleId: bundle.id }) });
  expect(disabled.status).toBe(412);
  expect(await disabled.json()).toMatchObject({ details: { reason: "preview_origin_unavailable" } });
  vi.stubEnv("MAISTER_PREVIEW_ORIGIN_BASE", tls?.previewOriginBase ?? `http://localhost:${address.port}`);
  const open = (userId: string) => createWebPreviewSession(fixtureDb, { runId, bundleId: bundle.id,
    reviewerId: userId, appOrigin });
  await expect(open(otherId)).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  const first = await open(reviewerId);
  const second = await open(reviewerId);
  expect(new URL(first.url).origin).not.toBe(new URL(second.url).origin);
  const browser = await chromium.launch({ args: tls?.chromiumArgs });
  onTestFinished(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  async function requestStatus(browserPage: Page, url: string): Promise<number> {
    if (!tls) return (await browserPage.request.get(url, { timeout: 5000 })).status();
    const cookies = await browserPage.context().cookies(url);
    return tls.status(url, cookies.map(({ name, value }) => `${name}=${value}`).join("; "));
  }
  const staticPayload = await readStaticWebPreview(runId, staticBundle.id, reviewerId, AbortSignal.timeout(5000));
  await page.setContent(await staticPayload.text());
  await expect.poll(() => page.getByRole("img", { name: "Retained image" })
    .evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(4);
  expect(await page.getByRole("heading", { name: "Review summary" }).getAttribute("data-product-preview-target")).toBe("1");
  expect(await page.getByRole("img", { name: "Untrusted resource" }).count()).toBe(0);
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  expect((await page.goto(first.url))?.ok()).toBe(true);
  await expect.poll(() => page.getByText("opens the reviewed checkout", { exact: true }).count(),
    { message: browserErrors.join(" | "), timeout: 5000 }).toBe(1);
  await expect.poll(() => page.locator("html").getAttribute("data-storage")).toBe("available");
  expect(await page.locator("html").getAttribute("data-member")).toBe("loaded");
  await expect.poll(() => page.locator("html").getAttribute("data-network")).toBe("blocked");
  expect(unwantedRequests).toBe(0);
  expect(await page.locator("html").evaluate((node) => getComputedStyle(node).getPropertyValue("--fixture-member-loaded").trim())).toBe("yes");
  expect(await requestStatus(page, first.url)).toBe(404);
  const activeReadUrl = page.url();
  if (tls) {
    expect(await requestStatus(page, activeReadUrl)).toBe(200);
    expect(await tls.status(new URL("/embed", first.url).href)).toBe(404);
    const wrongCertificateName = new URL(activeReadUrl);
    wrongCertificateName.hostname = `wrong.${wrongCertificateName.hostname}`;
    await expect(tls.status(wrongCertificateName.href)).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    const cookies = await context.cookies(first.url);
    expect(cookies).toEqual(expect.arrayContaining([expect.objectContaining({
      name: "__Host-maister-preview", domain: new URL(first.url).hostname, secure: true, httpOnly: true,
    })]));
    const suffix = new URL(tls.previewOriginBase).hostname;
    expect(await page.evaluate((domain) => {
      document.cookie = `preview-shared=attempt; Domain=${domain}; Secure`;
      return document.cookie.includes("preview-shared=");
    }, suffix)).toBe(false);
  }
  const wrongOrigin = new URL(activeReadUrl);
  wrongOrigin.host = new URL(second.url).host;
  expect(await requestStatus(page, wrongOrigin.toString())).toBe(404);
  expect(await requestStatus(page, new URL("missing.js", activeReadUrl).toString())).toBe(404);
  await page.evaluate(() => { localStorage.setItem("first-preview-only", "draft"); });
  const secondPage = await page.context().newPage();
  expect((await secondPage.goto(second.url))?.ok()).toBe(true);
  expect(await secondPage.evaluate(() => localStorage.getItem("first-preview-only"))).toBeNull();
  const embedded = await open(reviewerId);
  const productPage = await context.newPage();
  await productPage.goto(`${appOrigin}/embed`);
  await productPage.evaluate((source) => {
    const frame = document.createElement("iframe");
    frame.sandbox.add("allow-scripts", "allow-same-origin", "allow-downloads");
    frame.src = source;
    document.body.append(frame);
  }, embedded.url);
  await expect.poll(() => productPage.frameLocator("iframe").locator("html").getAttribute("data-member")).toBe("loaded");
  expect(await page.evaluate(async () => {
    try {
      await navigator.serviceWorker.register(new URL("qualification.js", location.href));
      return "enabled";
    } catch { return "blocked"; }
  })).toBe("blocked");
  await revokeWebPreviewSession(fixtureDb, { runId, bundleId: bundle.id, reviewerId, sessionId: first.id });
  expect(await requestStatus(page, activeReadUrl)).toBe(404);
  await closeGateway();
  if (tls) expect(await requestStatus(secondPage, secondPage.url())).toBe(502);
  else await expect(requestStatus(secondPage, secondPage.url())).rejects.toThrow();
  gateway = createServer(serveGateway);
  gateway.listen(address.port, "127.0.0.1");
  await once(gateway, "listening");
  expect(await requestStatus(secondPage, secondPage.url())).toBe(200);
  expect(await requestStatus(page, activeReadUrl)).toBe(404);
  await fixtureDb.update(projectMembers).set({ role: "viewer" }).where(eq(projectMembers.id, membershipId));
  expect(await requestStatus(secondPage, secondPage.url())).toBe(404);
  await fixtureDb.update(projectMembers).set({ role: "member" }).where(eq(projectMembers.id, membershipId));
  await fixtureDb.update(webPreviewSessions).set({ expiresAt: new Date(0) }).where(eq(webPreviewSessions.id, second.id));
  expect(await requestStatus(secondPage, secondPage.url())).toBe(404);
}, 70_000);
