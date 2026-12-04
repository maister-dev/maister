import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";

import SwaggerParser from "@apidevtools/swagger-parser";
import { chromium } from "@playwright/test";
import { expect, it, onTestFinished } from "vitest";

import {
  InvalidRecording,
  validateRecording,
} from "../../../../runtime/recording-media";
import { recordingRepresentation } from "../recording-representation";

import { mkdtempReal } from "@/test-support/worktree-test-root";

const webRepresentations = [
  "/api/runs/{runId}/attachments/{attachmentId}/representations/{kind}",
  "/api/librarian/cards/{cardId}/attachments/{attachmentId}/representations/{kind}",
  "/api/space-discussions/{discussionId}/messages/{messageId}/question/attachments/{attachmentId}/representations/{kind}",
  "/api/runs/{runId}/artifacts/{artifactId}/representation",
  "/api/runs/{runId}/changes/media",
];

type DocumentedParameter = { in: string; name: string };
type DocumentedRepresentation = {
  parameters?: DocumentedParameter[];
  get: {
    parameters?: DocumentedParameter[];
    responses: Record<
      string,
      {
        headers?: Record<string, unknown>;
        content?: Record<string, { schema: { type: string; format: string } }>;
      }
    >;
  };
};

async function assertRecordingContracts(responseSet: {
  full: Response;
  suffix: Response;
  refused: Response;
}): Promise<void> {
  const responseVariants = [
    responseSet.full,
    responseSet.suffix,
    responseSet.refused,
  ];
  const recordingHeaders = [
    "accept-ranges",
    "etag",
    "repr-digest",
    "content-length",
    "content-range",
    "content-digest",
    "content-disposition",
  ];
  const documents = [
    { file: "web.openapi.yaml", paths: webRepresentations },
    {
      file: "external/operations.openapi.yaml",
      paths: [
        "/api/v1/ext/runs/{runId}/attachments/{attachmentId}/representations/{kind}",
      ],
    },
  ];

  for (const { file, paths } of documents) {
    const api = await SwaggerParser.dereference(resolve("../docs/api", file));
    const documented = api.paths as unknown as Record<
      string,
      DocumentedRepresentation
    >;

    for (const path of paths) {
      const operation = documented[path];
      const parameters = [
        ...(operation.parameters ?? []),
        ...(operation.get.parameters ?? []),
      ];

      expect(parameters, path).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Range", in: "header" }),
          expect.objectContaining({ name: "If-Range", in: "header" }),
        ]),
      );
      for (const response of responseVariants) {
        const contract = operation.get.responses[String(response.status)];

        expect(contract, `${path} HTTP ${response.status}`).toBeDefined();
        const headerNames = Object.keys(contract.headers ?? {}).map((name) =>
          name.toLowerCase(),
        );

        for (const name of recordingHeaders) {
          if (response.headers.has(name))
            expect(headerNames, `${path} HTTP ${response.status}`).toContain(
              name,
            );
        }
        if (response.status === 416) continue;
        const binary = { schema: { type: "string", format: "binary" } };

        expect(response.headers.get("content-type")).toBe("video/webm");
        expect(contract.content, path).toMatchObject({
          "video/webm": binary,
          "video/mp4": binary,
        });
      }
    }
  }
}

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
    const ifRange = incoming.headers["if-range"];
    if (typeof ifRange === "string") headers.set("If-Range", ifRange);
    const response = recordingRepresentation(
      new Request("http://localhost/recording.webm", { headers }),
      bytes,
      "video/webm",
      { generation: 1, sha256 },
    );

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
    const suffix = await fetch(origin + "/recording.webm", {
      headers: { Range: "bytes=-10" },
    });

    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(
      bytes.subarray(-10),
    );
    expect(suffix.headers.get("content-range")).toBe(
      `bytes ${bytes.length - 10}-${bytes.length - 1}/${bytes.length}`,
    );
    const refused = await fetch(origin + "/recording.webm", {
      headers: { Range: `bytes=${bytes.length}-` },
    });

    expect(refused.status).toBe(416);
    expect(refused.headers.get("content-range")).toBe(
      `bytes */${bytes.length}`,
    );
    expect((await refused.arrayBuffer()).byteLength).toBe(0);
    const full = await fetch(origin + "/recording.webm", {
      headers: { Range: "bytes=-10", "If-Range": '"stale-generation"' },
    });

    expect(full.status).toBe(200);
    expect(full.headers.has("content-range")).toBe(false);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
    await assertRecordingContracts({ full, suffix, refused });
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}, 40_000);
