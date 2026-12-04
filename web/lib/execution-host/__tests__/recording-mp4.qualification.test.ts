import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { chromium } from "@playwright/test";
import { expect, it, onTestFinished } from "vitest";

import { validateRecording } from "../../../../runtime/recording-media";

import { recordingRepresentation } from "../recording-representation";

it("E2E-MRV-08 plays and seeks the configured bounded AVC/MP4 fixture", async () => {
  const path = process.env.MAISTER_R3_MP4_RECORDING;

  if (!path)
    throw new Error(
      "Set MAISTER_R3_MP4_RECORDING to the finalized AVC/MP4 fixture",
    );
  const bytes = await readFile(path);
  expect(validateRecording(bytes, "video/mp4")).toBe("avc1");
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const page = await browser.newPage();
  await page.route("https://review.example/demo.mp4", async (route) => {
    const request = new Request(route.request().url(), {
      headers: route.request().headers(),
    });
    const response = recordingRepresentation(request, bytes, "video/mp4", {
      generation: 1,
      sha256: digest,
    });

    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  const supportsAvc = await page.evaluate(() =>
    document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"'),
  );
  expect(supportsAvc).not.toBe("");
  await page.setContent('<video controls muted src="https://review.example/demo.mp4"></video>');
  const player = page.locator("video");
  await player.evaluate((element) => (element as HTMLVideoElement).play());
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.08);
  await player.evaluate((element) => {
    const video = element as HTMLVideoElement;
    video.pause();
    video.currentTime = video.duration * 0.75;
  });
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).seeking))
    .toBe(false);
  expect(await player.evaluate((element) => (element as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0.75);
}, 30_000);
