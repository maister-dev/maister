import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";
import sharp from "sharp";

import { validatePassiveMedia } from "../media-representation";

it("verifies raster content before emitting a passive image", async () => {
  const image = await readFile(
    new URL("../../../app/apple-icon.png", import.meta.url),
  );
  const decoded = await validatePassiveMedia(image, "image/png");
  expect(decoded).toMatchObject({
    kind: "image",
    mediaType: "image/png",
    width: expect.any(Number),
  });
  await expect(
    validatePassiveMedia(image.subarray(0, image.length / 2), "image/png"),
  ).rejects.toMatchObject({ details: { reason: "invalid_media" } });
  await expect(
    validatePassiveMedia(Buffer.from("<svg onload='alert(1)'/>"), "image/png"),
  ).rejects.toMatchObject({ details: { reason: "invalid_media" } });
});

it("bounds raster dimensions and JSON depth before emitting a representation", async () => {
  const image = (width: number) =>
    sharp({ create: { width, height: 1, channels: 3, background: "#161616" } })
      .png()
      .toBuffer();
  expect(
    await validatePassiveMedia(await image(4096), "image/png"),
  ).toMatchObject({ width: 4096 });
  await expect(
    validatePassiveMedia(await image(4097), "image/png"),
  ).rejects.toMatchObject({ details: { reason: "invalid_media" } });
  const deep = Buffer.from("[".repeat(65) + "0" + "]".repeat(65));
  await expect(
    validatePassiveMedia(deep, "application/json"),
  ).rejects.toMatchObject({ details: { reason: "invalid_media" } });
});
