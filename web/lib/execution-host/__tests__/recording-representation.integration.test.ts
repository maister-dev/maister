import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";

import { chromium } from "@playwright/test";
import { expect, it, onTestFinished } from "vitest";

import { InvalidRecording, validateRecording } from "../../../../runtime/recording-media";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { recordingRepresentation } from "../recording-representation";

it("E2E-MRV-07 E2E-MRV-08 validates a finalized Playwright recording and plays and seeks in Chromium", async () => {
  const directory = await mkdtempReal("r3-recordings-");
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const capture = await browser.newContext({
    viewport: { width: 480, height: 300 },
    recordVideo: { dir: directory, size: { width: 480, height: 300 } },
  });
  const demo = await capture.newPage();
  await demo.setContent("<main><h1>Initial layout</h1><button>Compare</button></main>");
  await demo.getByRole("button", { name: "Compare" }).click();
  await demo.locator("h1").evaluate((heading) => { heading.textContent = "Proposed layout"; });
  await demo.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1600)));
  const video = demo.video();
  if (!video) throw new Error("Playwright recording did not start");
  await capture.close();
  const bytes = await readFile(await video.path());
  expect(validateRecording(bytes, "video/webm")).toMatch(/^vp[89]$/);
  expect(() => validateRecording(bytes.subarray(0, bytes.length - 1), "video/webm")).toThrow(InvalidRecording);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const intervals: Array<string | undefined> = [];
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.url !== "/recording.webm") {
      outgoing.writeHead(200, { "Content-Type": "text/html" });
      outgoing.end('<video aria-label="Recorded layout" controls preload="metadata" src="/recording.webm"></video>');
      return;
    }
    intervals.push(incoming.headers.range);
    const headers = new Headers();
    if (incoming.headers.range) headers.set("Range", incoming.headers.range);
    const response = recordingRepresentation(new Request("http://localhost/recording.webm", { headers }),
      bytes, "video/webm", { generation: 1, sha256 });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No recording fixture listener");
    const origin = `http://127.0.0.1:${address.port}`;
    const reviewer = await browser.newPage();
    await reviewer.goto(origin);
    const player = reviewer.locator("video");
    await player.evaluate(async (element) => {
      const video = element as HTMLVideoElement;
      video.muted = true;
      await video.play();
    });
    await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0.08);
    const target = await player.evaluate((element) => {
      const video = element as HTMLVideoElement;
      video.pause();
      video.currentTime = video.duration * 0.75;
      return video.currentTime;
    });
    expect(target).toBeGreaterThan(0.65);
    await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).seeking)).toBe(false);
    expect(intervals.some((header) => header?.startsWith("bytes="))).toBe(true);
    const suffix = await fetch(origin + "/recording.webm", { headers: { Range: "bytes=-10" } });
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(bytes.subarray(-10));
    expect((await fetch(origin + "/recording.webm", { headers: { Range: `bytes=${bytes.length}-` } })).status).toBe(416);
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}, 40_000);

it("E2E-MRV-08 plays and seeks the configured bounded AVC/MP4 fixture", async ({ skip }) => {
  const path = process.env.MAISTER_R3_MP4_RECORDING;
  if (!path) return skip();
  const bytes = await readFile(path);
  expect(validateRecording(bytes, "video/mp4")).toBe("avc1");
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const page = await browser.newPage();
  await page.route("https://review.example/demo.mp4", async (route) => {
    const response = recordingRepresentation(new Request(route.request().url(), { headers: route.request().headers() }),
      bytes, "video/mp4", { generation: 1, sha256: digest });
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()) });
  });
  const supportsAvc = await page.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"'));
  expect(supportsAvc).not.toBe("");
  await page.setContent('<video controls muted src="https://review.example/demo.mp4"></video>');
  const player = page.locator("video");
  await player.evaluate((element) => (element as HTMLVideoElement).play());
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0.08);
  await player.evaluate((element) => {
    const video = element as HTMLVideoElement;
    video.pause();
    video.currentTime = video.duration * 0.75;
  });
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).seeking)).toBe(false);
  expect(await player.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0.75);
}, 30_000);
