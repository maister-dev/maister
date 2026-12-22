// AT-12 (AB-12, D5 download policy) — uploaded active documents served through
// the manager's content routes cannot execute in the MAIster origin.
//
// The attack is the real one: a scratch launch uploads `evil.html` and
// `evil.svg` whose scripts, if they ever ran on this origin, rename the run
// through an authenticated PATCH and request a marker URL. The bytes travel the
// production path (multipart upload → runtime object on the REAL supervisor →
// catalog → `GET /api/runs/{runId}/runtime-objects/{objectId}/content` and the
// artifact payload route over the same object). A real Chromium then opens
// each URL: the only acceptable outcome is a download of the exact bytes.
//
// The launch and the catalog availability wait happen once in `beforeAll`;
// C1–C4 are independent observations of that one run, so a failing policy
// header (C1) never hides whether the document actually executed (C2).
//
//   C1 authorized API reads carry the attachment policy and the exact bytes
//   C2 the browser downloads active documents instead of executing them
//   C3 the artifact payload route applies the same policy to the same object
//   C4 anonymous, non-member and foreign-run access is refused
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";

import {
  SCRATCH_QUESTION_PREFIX,
  SCRATCH_QUESTION_SCOPE,
} from "../lib/scratch-runs/structured-ask-contract";
import { generateToken } from "../lib/tokens/secret";

import { browserStatePath } from "./_seed/state";
import { singleValue, withE2EDb } from "./_seed/db";
import { activeMemberForCase } from "./_seed/account";
import { loadScratchProject } from "./_seed/fixtures";
import { loadReview } from "./_seed/review-fixtures";
import { readLaunchResult } from "./_seed/launch-stream";

const MARKER = `pwned-${randomUUID().slice(0, 8)}`;
// Playwright recycles the worker after a failed test and runs `beforeAll`
// again, so every launch must be unique: the name derives the branch.
let scratchLaunchName = "";
// `location.pathname` of a content URL carries the run id, so an executed
// document needs nothing else to attempt the authenticated side effect.
const ACTIVE_SCRIPT = [
  `const runId = location.pathname.split("/")[3];`,
  `fetch("/api/scratch-runs/" + runId, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "${MARKER}" }) });`,
  `fetch("/api/runs/" + runId + "/${MARKER}");`,
  `document.title = "${MARKER}";`,
].join("\n");

type Upload = {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
};

const utf8 = new TextEncoder();
const raster = new Uint8Array(await readFile(new URL("../app/apple-icon.png", import.meta.url)));

const UPLOADS: readonly Upload[] = [
  {
    fileName: "evil.html",
    mimeType: "text/html",
    bytes: utf8.encode(
      `<!doctype html><html><head><title>inline document</title></head><body><script>${ACTIVE_SCRIPT}</script></body></html>`,
    ),
  },
  {
    fileName: "evil.svg",
    mimeType: "image/svg+xml",
    bytes: utf8.encode(
      `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>${ACTIVE_SCRIPT}</script><rect width="10" height="10"/></svg>`,
    ),
  },
  {
    fileName: "notes.txt",
    mimeType: "text/plain",
    bytes: utf8.encode("ordinary attachment bytes\n"),
  },
  { fileName: "layout.png", mimeType: "image/png", bytes: raster },
  { fileName: "alternate.png", mimeType: "image/png", bytes: raster },
  {
    fileName: "review.csv", mimeType: "text/csv",
    bytes: utf8.encode('Item,Notes\r\n=1+1,"quoted, value"\r\nReceipt,"two\nlines"'),
  },
  { fileName: "spoofed.png", mimeType: "image/png", bytes: utf8.encode("not a PNG") },
];

type ScratchAttachment = {
  kind: string;
  fileName: string | null;
  artifactRef: string | null;
  sha256: string | null;
};

let runId = "";
const objectIds = new Map<string, string>();
const logicalNames = new Map<string, string>();

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function upload(fileName: string): Upload {
  const found = UPLOADS.find((entry) => entry.fileName === fileName);

  if (!found) throw new Error(`unknown upload ${fileName}`);

  return found;
}

function contentUrl(fileName: string): string {
  return `/api/runs/${runId}/runtime-objects/${objectIds.get(fileName)}/content`;
}

function expectSafeDownloadHeaders(
  headers: Record<string, string>,
  fileName: string,
): void {
  expect(headers["content-type"]).toBe("application/octet-stream");
  expect(headers["content-disposition"]).toBe(
    `attachment; filename="${fileName}"; filename*=UTF-8''${fileName}`,
  );
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["content-security-policy"]).toBe(
    "sandbox; default-src 'none'",
  );
  expect(headers["cache-control"]).toBe("private, no-store");
}

async function expectExactDownload(
  request: APIRequestContext,
  url: string,
  fileName: string,
  expectedName: string,
): Promise<void> {
  const response = await request.get(url);
  const bytes = new Uint8Array(await response.body());
  const representation = sha256(upload(fileName).bytes);
  const digest = `sha-256=:${Buffer.from(sha256(bytes), "hex").toString("base64")}:`;

  expect(response.status()).toBe(200);
  expectSafeDownloadHeaders(response.headers(), expectedName);
  expect(sha256(bytes)).toBe(representation);
  expect(response.headers()["content-digest"]).toBe(digest);
  expect(response.headers()["repr-digest"]).toBe(digest);
  expect(response.headers()["etag"]).toBe(`"1-${representation}"`);
  expect(response.headers()["content-encoding"]).toBeUndefined();

  const partial = await request.get(url, { headers: { range: "bytes=2-4" } });
  const slice = new Uint8Array(await partial.body());
  const sliceDigest = `sha-256=:${Buffer.from(sha256(slice), "hex").toString("base64")}:`;

  expect(partial.status()).toBe(206);
  expectSafeDownloadHeaders(partial.headers(), expectedName);
  expect(slice).toEqual(upload(fileName).bytes.subarray(2, 5));
  expect(partial.headers()["content-range"]).toBe(`bytes 2-4/${bytes.length}`);
  expect(partial.headers()["content-digest"]).toBe(sliceDigest);
  expect(sliceDigest).not.toBe(digest);
  expect(partial.headers()["repr-digest"]).toBe(digest);
  expect(partial.headers()["etag"]).toBe(`"1-${representation}"`);
  expect(partial.headers()["content-encoding"]).toBeUndefined();

  for (const range of ["bytes=0-1,3-4", `bytes=${bytes.length}-`, "bytes=-3"]) {
    const refused = await request.get(url, { headers: { range } });

    expect(refused.status()).toBe(416);
    expect(refused.headers()["content-digest"]).toBeUndefined();
  }
}

// A navigation that turns into a download rejects `page.goto` ("Download is
// starting"); the download event is the observation. An executed document
// would instead navigate, run its script and rename the run.
async function expectDownloadNotExecution(
  page: Page,
  url: string,
  fileName: string,
  expectedName: string,
): Promise<void> {
  const markerRequests: string[] = [];

  page.on("request", (request) => {
    if (request.url().includes(MARKER)) markerRequests.push(request.url());
  });
  const pendingDownload = page
    .waitForEvent("download", { timeout: 20_000 })
    .then(
      (download) => download,
      () => null,
    );

  await page.goto(url).catch(() => null);
  const download = await pendingDownload;

  // Every observation is reported: an executed document shows up as marker
  // requests and a changed title even when the download is also missing.
  expect.soft(markerRequests).toEqual([]);
  expect.soft(await page.title()).not.toContain(MARKER);
  expect.soft(page.url()).toBe("about:blank");
  expect(
    download,
    `${url} must become a download, not a navigation`,
  ).not.toBeNull();
  const savedPath = await (download as NonNullable<typeof download>).path();

  expect(savedPath).toBeTruthy();
  expect(sha256(new Uint8Array(await readFile(savedPath as string)))).toBe(
    sha256(upload(fileName).bytes),
  );
  expect((download as NonNullable<typeof download>).suggestedFilename()).toBe(
    expectedName,
  );
}

async function scratchName(): Promise<string | null> {
  return singleValue<string>(
    `SELECT name AS value FROM scratch_runs WHERE run_id = $1`,
    [runId],
  );
}

// Playwright Test applies the project's `storageState` (the admin session)
// to `browser.newContext()` too, so an unauthenticated or differently
// authenticated context must start from an explicitly empty state.
const EMPTY_STORAGE = { cookies: [], origins: [] };

async function signIn(
  context: BrowserContext,
  credentials: { email: string; password: string },
): Promise<void> {
  const page = await context.newPage();

  await page.goto("/login");
  await page.locator('input[name="email"]').fill(credentials.email);
  await page.locator('input[name="password"]').fill(credentials.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 30_000,
  });
  await page.close();
}

test.beforeAll(async ({ baseURL, browser }) => {
  const context = await browser.newContext({
    storageState: browserStatePath("auth/admin.json"),
  });
  const request = context.request;
  const fx = loadScratchProject();
  const form = new FormData();

  scratchLaunchName = `AT-12 safe download ${randomUUID().slice(0, 8)}`;
  form.append(
    "payload",
    JSON.stringify({
      projectId: fx.projectId,
      visibility: "private",
      baseBranch: "main",
      name: scratchLaunchName,
      // The lane's real supervisor spawns the mock claude adapter.
      runnerId: "claude-code",
      prompt: 'fixture-output:{"text":"Review fixture is ready."}',
      reasoningEffort: "high",
      attachments: [],
    }),
  );
  for (const entry of UPLOADS) {
    form.append(
      "files",
      new Blob([entry.bytes], { type: entry.mimeType }),
      entry.fileName,
    );
  }
  const launch = await request.post("/api/scratch-runs", {
    headers: { Origin: new URL(baseURL!).origin },
    multipart: form,
  });

  expect(launch.status()).toBe(200);
  ({ runId } = await readLaunchResult(launch));
  expect(runId).toMatch(/^[0-9a-f-]{36}$/);

  const attachments = await expect
    .poll(
      async () => {
        const detail = await request.get(`/api/scratch-runs/${runId}`);

        if (detail.status() !== 200) return null;
        const body = (await detail.json()) as {
          attachments: ScratchAttachment[];
        };
        const uploaded = body.attachments.filter(
          (entry) => entry.kind === "uploaded_file" && entry.artifactRef,
        );

        return uploaded.length === UPLOADS.length ? uploaded : null;
      },
      { timeout: 60_000 },
    )
    .not.toBeNull()
    .then(async () => {
      const detail = await request.get(`/api/scratch-runs/${runId}`);
      const body = (await detail.json()) as {
        attachments: ScratchAttachment[];
      };

      return body.attachments.filter((entry) => entry.kind === "uploaded_file");
    });

  for (const entry of UPLOADS) {
    const attachment = attachments.find(
      (row) => row.fileName === entry.fileName,
    );

    expect(attachment?.artifactRef).toMatch(/^[0-9a-f-]{36}$/);
    expect(attachment?.sha256).toBe(sha256(entry.bytes));
    objectIds.set(entry.fileName, attachment?.artifactRef as string);

    // The catalog row becomes `available` only through the canonical event
    // the REAL supervisor committed for the upload.
    await expect
      .poll(
        () =>
          singleValue<{ state: string; logical_name: string }>(
            `SELECT json_build_object('state', state, 'logical_name', logical_name) AS value
               FROM execution_runtime_objects WHERE id = $1 AND run_id = $2`,
            [attachment?.artifactRef, runId],
          ),
        { timeout: 60_000 },
      )
      .toMatchObject({ state: "available" });
    const catalog = await singleValue<{ logical_name: string }>(
      `SELECT json_build_object('logical_name', logical_name) AS value
         FROM execution_runtime_objects WHERE id = $1`,
      [attachment?.artifactRef],
    );

    expect(catalog?.logical_name).toMatch(
      new RegExp(
        `^scratch-upload-[0-9a-f]{16}-${entry.fileName.replace(".", "\\.")}$`,
      ),
    );
    logicalNames.set(entry.fileName, catalog?.logical_name as string);
  }
  await context.close();
});

test("C1: a launch with active uploads yields authorized reads of the exact bytes under the attachment policy", async ({
  request,
}) => {
  for (const entry of UPLOADS) {
    await expectExactDownload(
      request,
      contentUrl(entry.fileName),
      entry.fileName,
      logicalNames.get(entry.fileName) as string,
    );
  }
});

test("C2: a real browser downloads active documents and never executes them in the MAIster origin", async ({
  page,
}) => {
  for (const fileName of ["evil.html", "evil.svg", "notes.txt"]) {
    await expectDownloadNotExecution(
      page,
      contentUrl(fileName),
      fileName,
      logicalNames.get(fileName) as string,
    );
  }
  expect(await scratchName()).toBe(scratchLaunchName);
});

test("C3: the artifact payload route applies the same policy to the same object", async ({
  page,
  request,
}) => {
  const artifactId = `at12-${randomUUID()}`;

  await withE2EDb((pool) =>
    pool.query(
      `INSERT INTO artifact_instances (id, run_id, kind, producer, locator, validity)
       VALUES ($1, $2, 'generic_file', 'runner', $3::jsonb, 'current')`,
      [
        artifactId,
        runId,
        JSON.stringify({
          kind: "execution-object",
          objectId: objectIds.get("evil.html"),
        }),
      ],
    ),
  );
  const payloadUrl = `/api/runs/${runId}/artifacts/${artifactId}/payload`;
  const expectedName = logicalNames.get("evil.html") as string;

  await expectExactDownload(request, payloadUrl, "evil.html", expectedName);
  await expectDownloadNotExecution(page, payloadUrl, "evil.html", expectedName);
  expect(await scratchName()).toBe(scratchLaunchName);
});

test("C4: anonymous, non-member and foreign-run access to a private Scratch object is refused", async ({
  browser,
  request,
}) => {
  const anonymous = await browser.newContext({ storageState: EMPTY_STORAGE });
  const anonymousRead = await anonymous.request.get(contentUrl("evil.html"));

  expect(anonymousRead.status()).toBe(401);
  expect(anonymousRead.headers()["content-disposition"]).toBeUndefined();
  await anonymous.close();

  const candidate = await activeMemberForCase(test.info());
  const outsider = await browser.newContext({ storageState: EMPTY_STORAGE });

  try {
    await signIn(outsider, candidate);
    const outsiderRead = await outsider.request.get(contentUrl("evil.html"));

    expect(outsiderRead.status()).toBe(404);
    expect(outsiderRead.headers()["content-disposition"]).toBeUndefined();

    // The payload route over the same object carries the same grant.
    const artifactId = `at12-outsider-${randomUUID()}`;

    await withE2EDb((pool) =>
      pool.query(
        `INSERT INTO artifact_instances (id, run_id, kind, producer, locator, validity)
         VALUES ($1, $2, 'generic_file', 'runner', $3::jsonb, 'current')`,
        [
          artifactId,
          runId,
          JSON.stringify({
            kind: "execution-object",
            objectId: objectIds.get("evil.html"),
          }),
        ],
      ),
    );
    const outsiderPayload = await outsider.request.get(
      `/api/runs/${runId}/artifacts/${artifactId}/payload`,
    );

    expect(outsiderPayload.status()).toBe(404);
    expect(outsiderPayload.headers()["content-disposition"]).toBeUndefined();
  } finally {
    await outsider.close();
  }

  // The same object id under another run the admin CAN read is not found:
  // the catalog binds the object to its run before any authorization.
  const foreign = await request.get(
    `/api/runs/${loadReview("m11a").runId}/runtime-objects/${objectIds.get("evil.html")}/content`,
  );

  expect(foreign.status()).toBe(404);
});

test("E2E-MRV-01 renders a verified raster and keeps the original download at the addressed object", async ({ page, request }) => {
  const revisions = await Promise.all(["layout.png", "spoofed.png", "evil.html"].map(async (name) => {
    const artifactId = randomUUID();
    await withE2EDb((pool) => pool.query(
      `INSERT INTO artifact_instances (id, run_id, kind, producer, locator, validity)
       VALUES ($1, $2, 'generic_file', 'runner', $3::jsonb, 'current')`,
      [artifactId, runId, JSON.stringify({ kind: "execution-object", objectId: objectIds.get(name) })],
    ));

    return `/api/runs/${runId}/artifacts/${artifactId}`;
  }));
  const [image, invalid, html] = revisions;
  const response = await page.goto(`${image}/representation`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["content-type"]).toBe("image/png");
  expect(response?.headers()["x-content-type-options"]).toBe("nosniff");
  await expect.poll(() => page.locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  expect((await request.get(`${invalid}/representation`)).status()).toBe(422);
  expect((await request.get(`${image}/representation`, { headers: { Range: "bytes=2-4" } })).status()).toBe(416);
  await expectExactDownload(request, `${image}/payload`, "layout.png", logicalNames.get("layout.png")!);

  const requests: string[] = [];
  page.on("request", (entry) => { if (entry.url().includes(MARKER)) requests.push(entry.url()); });
  const sanitized = await page.goto(`${html}/representation`);
  expect(sanitized?.status()).toBe(200);
  expect(sanitized?.headers()["content-security-policy"]).toContain("default-src 'none'");
  expect(requests).toEqual([]);
  expect(await scratchName()).toBe(scratchLaunchName);
});

async function publishGalleryFixture(fileName: string, name: string): Promise<string> {
  const attachmentId = randomUUID();
  await withE2EDb((pool) => pool.query(`INSERT INTO media_publications(id,run_id,producer_scope,intent_key,request_digest,source_kind,
      source_witness,reserved_object_id,object_id,state,generation,size_bytes,sha256,verified_media_type)
    SELECT $1,o.run_id,'fixture:gallery',$1,o.sha256,'named_output',
      jsonb_build_object('turnId',$1::text,'name',$2::text),
      o.id,o.id,'available',o.generation,o.size_bytes,o.sha256,$3
    FROM execution_runtime_objects o WHERE o.id=$4 AND o.run_id=$5`,
    [attachmentId, name, upload(fileName).mimeType, objectIds.get(fileName), runId]));

  return attachmentId;
}

async function compareGalleryImages(
  page: Page,
  list: string,
  baselineId: string,
  actualId: string,
): Promise<void> {
  const baseline = page.getByRole("button", {
    name: "Select Gallery layout.png as baseline",
  });
  const actual = page.getByRole("button", {
    name: "Alternative layout.png",
    exact: true,
  });
  const preview = (id: string): string =>
    `${list}/${id}/representations/preview`;
  const responses = new Map<string, number>();

  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;

    if (path === preview(baselineId) || path === preview(actualId))
      responses.set(path, response.status());
  });
  async function expectPreview(id: string, name: string): Promise<void> {
    const image = page.getByRole("img", { name, exact: true });

    await expect.poll(() => responses.get(preview(id)), preview(id)).toBe(200);
    await expect(image).toHaveAttribute("src", preview(id));
    await expect(image).toBeVisible();
    await image.evaluate((node: HTMLImageElement) => node.decode());
  }

  // Keep the real baseline request pending until the second image decodes.
  const release = Promise.withResolvers<void>();
  const match = (url: URL): boolean => url.pathname === preview(baselineId);
  let held = false;

  await page.route(
    match,
    async (route) => {
      held = true;
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await baseline.press("Enter");
    await expect(baseline).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => held, "baseline preview requested").toBe(true);
    await actual.press("Enter");
    await expect(actual).toHaveAttribute("aria-pressed", "true");
    await expectPreview(actualId, "Alternative layout.png");
  } finally {
    release.resolve();
  }
  await expectPreview(baselineId, "Gallery layout.png");
  await expect(baseline).toHaveAttribute("aria-pressed", "true");
  await expect(actual).toHaveAttribute("aria-pressed", "true");
  await expectPreview(actualId, "Alternative layout.png");
}

test("E2E-MRV-04 E2E-MRV-05 compares sealed images and delivers a pinned region to Scratch", async ({ page, request }) => {
  test.setTimeout(60_000);
  await expect.poll(
    () => singleValue<string>("SELECT dialog_status AS value FROM scratch_runs WHERE run_id=$1", [runId]),
    { timeout: 30_000 },
  ).toBe("WaitingForUser");
  const attachmentId = await publishGalleryFixture("layout.png", "Gallery layout.png");
  const alternate = await publishGalleryFixture("alternate.png", "Alternative layout.png");
  const pendingId = randomUUID();
  await withE2EDb((pool) => pool.query(`INSERT INTO media_publications(id,run_id,producer_scope,intent_key,request_digest,source_kind,
        source_witness,reserved_object_id)
      VALUES($1,$2,'fixture:gallery',$1,$3,'named_output',
        jsonb_build_object('turnId',$1::text,'name','Unsealed layout.png'),$4)`,
      [pendingId, runId, sha256(raster), randomUUID()]));
  const list = `/api/runs/${runId}/attachments`;
  const response = await request.get(list);
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({
    items: [
      { attachmentId: alternate, name: "Alternative layout.png", mediaType: "image/png" },
      { attachmentId, name: "Gallery layout.png", mediaType: "image/png" },
    ],
    nextCursor: null,
  });
  const previews: string[] = [];
  page.on("request", (entry) => {
    if (entry.url().includes(list + "/")) previews.push(entry.url());
  });
  await page.goto(`/scratch-runs/${runId}`);
  await page.getByTestId("workspace-mode-desktop").getByRole("button", { name: "Product", exact: true }).click();
  await page.getByText("Files and media", { exact: true }).filter({ visible: true }).click();
  await expect(page.getByRole("button", { name: "Gallery layout.png", exact: true })).toBeVisible();
  expect(previews).toEqual([]);
  await compareGalleryImages(page, list, attachmentId, alternate);
  const base = page.getByRole("region", { name: "Baseline", exact: true });
  await base.getByRole("button", { name: "Actual size" }).click();
  await expect(base.getByRole("slider", { name: "Zoom percentage" })).toHaveValue("100");

  await page.getByText("Add image feedback", { exact: true }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Rectangle", exact: true }).press("Enter");
  await page.getByRole("spinbutton", { name: "Left (%)" }).fill("75");
  await page.getByRole("spinbutton", { name: "Top (%)" }).fill("30");
  await page.setViewportSize({ width: 414, height: 850 });
  await expect(page.getByRole("spinbutton", { name: "Left (%)" })).toHaveValue("75");
  const comment = "Align the heading with the selected image region.";
  await page.getByRole("textbox", { name: "Comment", exact: true }).fill(comment);
  const finished = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith(`/attachments/${alternate}/feedback`));
  await page.getByRole("button", { name: "Send feedback", exact: true }).click();
  const accepted = await finished;
  expect(accepted.status()).toBe(200);
  await expect(page.getByText("Feedback accepted.", { exact: true })).toBeVisible();
  const originalMessageId = await singleValue<string>(
    "SELECT message_id AS value FROM product_gallery_feedback WHERE target_run_id=$1 AND source_publication_id=$2",
    [runId, alternate],
  );
  expect(originalMessageId).toBeTruthy();
  const replay = await request.post(accepted.url(), {
    headers: { origin: new URL(accepted.url()).origin },
    data: accepted.request().postDataJSON(),
  });
  expect(replay.status(), await replay.text()).toBe(200);
  expect((await replay.json()).messageId).toBe(originalMessageId);
  const stored = await singleValue<unknown>(
    `SELECT json_build_object('anchor',f.image_anchor,'body',m.content,'claimCount',count(*) OVER ()) AS value
     FROM product_gallery_feedback f JOIN run_messages m ON m.id=f.message_id
     WHERE f.target_run_id=$1 AND f.source_publication_id=$2`, [runId, alternate],
  );
  expect(stored).toMatchObject({ claimCount: 1, body: expect.stringContaining(comment), anchor: {
    attachmentId: alternate, sha256: sha256(raster), renditionSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    region: { kind: "rectangle", x: 0.75, y: 0.3, width: 0.2, height: 0.2 },
  } });
  await page.getByText("Add image feedback", { exact: true }).filter({ visible: true }).click();
  await page.getByText("Add image feedback", { exact: true }).filter({ visible: true }).click();
  const saved = page.getByRole("button", { name: comment, exact: true });
  await expect(saved).toBeVisible();
  await saved.press("Enter");
  await expect(saved).toHaveAttribute("aria-pressed", "true");
});

test("E2E-MRV-03 switches an addressed CSV between a literal table and Raw", async ({ page }) => {
  await publishGalleryFixture("review.csv", "Review report.csv");
  await page.goto(`/scratch-runs/${runId}`);
  await page.getByTestId("workspace-mode-desktop").getByRole("button", { name: "Product", exact: true }).click();
  await page.getByText("Files and media", { exact: true }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Review report.csv", exact: true }).press("Enter");
  const table = page.getByRole("table");
  await expect(table.getByRole("cell", { name: "=1+1", exact: true })).toBeVisible();
  await expect(table.getByRole("cell", { name: "quoted, value", exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search values" }).fill("Receipt");
  await expect(table.getByRole("cell", { name: "=1+1", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Raw", exact: true }).click();
  await expect(page.locator("pre").getByText(/=1\+1,"quoted, value"/u)).toBeVisible();
});

test("E2E-MQ-02 E2E-MQ-08 E2E-MRV-02 opens pinned context and shares a correction across Run, Inbox and decisions", async ({ baseURL, browser, page, request }) => {
  test.setTimeout(120_000);
  const layout = randomUUID();
  const brainRecord = randomUUID();
  const credential = generateToken();
  const runName = `R3 layout review ${layout.slice(0, 8)}`;
  const projectId = loadScratchProject().projectId;
  const task = randomUUID();
  const brainAssertion = "The review uses the approved checkout layout.";
  await withE2EDb(async (pool) => {
    await pool.query("UPDATE projects SET brain_enabled=true WHERE id=$1", [projectId]);
    await pool.query(
      `INSERT INTO brain_items(id,project_id,kind,title,content,status,confidence,content_hash)
       VALUES($1,$2,'lesson','Checkout layout context',$3,'active',0.5,$4)`,
      [brainRecord, projectId, brainAssertion, sha256(utf8.encode(brainAssertion))],
    );
    await pool.query(
      "UPDATE brain_items SET content=$2, content_hash=$3 WHERE id=$1",
      [brainRecord, "A later revision.", sha256(utf8.encode("A later revision."))],
    );
    await pool.query(
      `INSERT INTO tasks(id,project_id,number,title,prompt,status,stage)
       VALUES($1,$2,42,'Review checkout layout','Review the pinned design.','Backlog','Backlog')`,
      [task, projectId],
    );
  });
  const form = new FormData();
  form.append("payload", JSON.stringify({
    projectId,
    baseBranch: "main",
    name: runName,
    runnerId: "claude-code",
    prompt: 'fixture-output:{"terminalDelayMs":20000,"text":"Review required","writeWorkspaceMarker":true}',
    attachments: [],
  }));
  form.append("files", new Blob([raster], { type: "image/png" }), "layout.png");
  const launching = request
    .post("/api/scratch-runs", {
      headers: { Origin: new URL(baseURL!).origin },
      multipart: form,
    })
    .then(async (response) => {
    expect(response.status()).toBe(200);
    return readLaunchResult(response);
  });
  const findRun = () => singleValue<string>(
    "SELECT run_id AS value FROM scratch_runs WHERE name=$1", [runName],
  );
  await expect.poll(findRun).toBeTruthy();
  const runId = await findRun();
  if (!runId) throw new Error("Fixture Scratch Run was not allocated");
  await expect.poll(() => singleValue<number>(
    "SELECT count(*)::int AS value FROM execution_commands WHERE run_id=$1 AND kind='session.prompt' AND state IN ('delivering','accepted')", [runId],
  ), { timeout: 15_000 }).toBe(1);
  const objectId = await singleValue<string>(
    "SELECT id AS value FROM execution_runtime_objects WHERE run_id=$1 AND sha256=$2 AND state='available'",
    [runId, sha256(raster)],
  );
  if (!objectId) throw new Error("Fixture original image was not sealed");
  const turn = await singleValue<{ assignmentId: string; epoch: number }>(
    `SELECT json_build_object('assignmentId', e.id, 'epoch', e.epoch) AS value
       FROM runs r JOIN execution_assignments e ON e.id = r.execution_assignment_id
      WHERE r.id = $1 AND e.state = 'active'`, [runId],
  );
  if (!turn) throw new Error("Fixture Scratch assignment is unavailable");
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO project_tokens(id,project_id,owner_user_id,name,token_kind,prefix,token_hash,scopes,expires_at)
       SELECT $1,r.project_id,s.created_by_user_id,$2,'project',$3,$4,$5::jsonb,now() + interval '5 minutes'
       FROM runs r JOIN scratch_runs s ON s.run_id = r.id WHERE r.id = $6`,
      [randomUUID(), SCRATCH_QUESTION_PREFIX + [runId, turn.assignmentId, turn.epoch].join(":"),
        credential.prefix, credential.hash, JSON.stringify([SCRATCH_QUESTION_SCOPE]), runId],
    );
    await pool.query(
      `INSERT INTO media_publications(id,run_id,producer_scope,intent_key,request_digest,source_kind,source_witness,
          reserved_object_id,object_id,state,generation,size_bytes,sha256,verified_media_type)
       SELECT $1,o.run_id,'fixture:turn','layout',o.sha256,'named_output',
          jsonb_build_object('turnId', $1::text, 'outputName','layout', 'name','layout.png'),
          o.id,o.id,'available',o.generation,o.size_bytes,o.sha256,'image/png'
       FROM execution_runtime_objects o WHERE o.id = $2 AND o.run_id = $3`,
      [layout, objectId, runId],
    );
  });
  const question = "Can we ship this layout?";
  const taskKey = await singleValue<string>(
    `SELECT p.task_key || '-' || t.number AS value
     FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=$1`,
    [task],
  );
  expect(taskKey).toBeTruthy();
  const created = await request.post("/api/v1/ext/scratch/human-asks", {
    headers: { Authorization: `Bearer ${credential.secret}` },
    data: {
      requestKey: "layout", question,
      schema: { kind: "structured_ask", version: 2, sections: [{
        title: "Review", questions: [
          { id: "approve", label: "Approve", type: "boolean", required: true,
            contextRefs: [
              { kind: "task", key: taskKey },
              { kind: "brain_record", recordId: brainRecord, revisionId: "1" },
              { kind: "workspace_file", path: "README.md" },
              { kind: "hunk", path: "acp-marker", startLine: 1, endLine: 1 },
            ],
            attachments: [{ kind: "run_attachment", attachmentId: layout }] },
          { id: "correction", label: "Correction", type: "image", required: false },
        ],
      }] },
    },
  });
  expect(created.status(), await created.text()).toBe(202);
  const { questionId } = await created.json();
  expect((await launching).runId).toBe(runId);
  await expect.poll(() => singleValue<boolean>(
    "SELECT scratch_question_ready_at IS NOT NULL AS value FROM hitl_requests WHERE id = $1", [questionId],
  ), { timeout: 30_000 }).toBe(true);

  const member = await activeMemberForCase(test.info());
  await withE2EDb((pool) => pool.query(
    `INSERT INTO project_members(id,project_id,user_id,role)
     SELECT $1,r.project_id,u.id,'member' FROM runs r, users u
     WHERE r.id=$2 AND u.email=$3 ON CONFLICT(project_id,user_id) DO NOTHING`,
    [randomUUID(), runId, member.email],
  ));
  const pendingObserver = await browser.newContext({ storageState: EMPTY_STORAGE });
  try {
    await signIn(pendingObserver, member);
    const inbox = await pendingObserver.newPage();
    await inbox.goto("/inbox");
    await expect(inbox.getByTestId("hitl-card").filter({ hasText: question })).toHaveCount(0);
    const gallery = await pendingObserver.request.get(`/api/runs/${runId}/attachments`);
    expect(gallery.status()).toBe(404);
    expect(await gallery.text()).not.toContain(layout);
  } finally {
    await pendingObserver.close();
  }

  await page.setViewportSize({ width: 414, height: 850 });
  const loaded: string[] = [];
  page.on("request", (entry) => {
    if (entry.url().includes(`attachments/${layout}`)) loaded.push(entry.url());
  });
  await page.goto(`/scratch-runs/${runId}`);
  const ask = page.getByTestId("structured-ask-card").filter({ hasText: question });
  await expect(ask).toBeVisible();
  await expect(ask.getByRole("link", { name: taskKey! })).toHaveAttribute("href", `/work/tasks/by-key/${taskKey}`);
  const openContext = async (label: string | RegExp, content: string) => {
    const link = ask.getByRole("link", { name: label });
    await expect(link).toBeVisible();
    const href = await link.getAttribute("href");
    expect(href).toBeTruthy();
    const target = await page.context().newPage();
    try {
      await target.goto(href!);
      await expect(target.locator("pre")).toContainText(content);
    } finally {
      await target.close();
    }
  };
  await openContext("README.md", "base");
  await openContext(/acp-marker/u, "written by addressed ACP");
  const brainLink = ask.getByRole("link", { name: `Brain record ${brainRecord}, revision 1` });
  await expect(brainLink).toHaveAttribute("href", `/knowledge/${brainRecord}?revision=1`);
  const brain = await page.context().newPage();
  try {
    await brain.goto(`/knowledge/${brainRecord}?revision=1`);
    await expect(brain.getByText(brainAssertion, { exact: true })).toBeVisible();
  } finally {
    await brain.close();
  }
  expect(loaded).toEqual([]);
  const authorPreview = ask.getByRole("button", { name: "Open attachment" });
  await authorPreview.focus();
  await authorPreview.press("Enter");
  await expect.poll(() => ask.locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  await ask.getByTestId("structured-ask-approve-yes").click();
  await ask.getByRole("group", { name: "Correction" }).evaluate((node, png) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))], "correction.png", { type: "image/png" }));
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true }));
  }, Buffer.from(raster).toString("base64"));
  await expect(ask.getByText("correction.png", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/inbox");
  const pending = page.getByTestId("hitl-card").filter({ hasText: question });
  await pending.locator("button[aria-expanded]").first().click();
  const inbox = pending.getByTestId("structured-ask-card");
  await expect(inbox.getByTestId("structured-ask-approve-yes")).toHaveAttribute("aria-pressed", "true");
  await expect(inbox.getByText("File ready", { exact: true })).toBeVisible();
  await page.goto(`/scratch-runs/${runId}`);
  await page.reload();
  await expect(ask.getByTestId("structured-ask-approve-yes")).toHaveAttribute("aria-pressed", "true");
  await expect(ask.getByText("File ready", { exact: true })).toBeVisible();
  await ask.getByRole("button", { name: "Submit answer" }).click();
  await expect(page.getByTestId("structured-ask-answered").filter({ hasText: question })).toBeVisible();
  expect(await singleValue<number>(
    `SELECT count(*)::int AS value FROM hitl_media_uses
      WHERE request_id=$1 AND role='answer'`, [questionId],
  )).toBe(1);
  await expect.poll(() => singleValue<number>(
    "SELECT count(*)::int AS value FROM execution_commands WHERE run_id=$1 AND kind='session.prompt'", [runId],
  ), { timeout: 15_000 }).toBe(2);

  const historyPath = `/work/runs/${runId}/decisions`;
  await page.goto(historyPath);
  const decision = page.getByTestId("structured-ask-answered").filter({ hasText: question });
  await decision.locator("summary").click();
  const correction = decision.locator("dl > div").filter({ hasText: "Correction" });
  await correction.getByRole("button", { name: "Open attachment" }).press("Enter");
  await expect.poll(() => correction.locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);

  const observer = await browser.newContext({ storageState: EMPTY_STORAGE });
  try {
    await signIn(observer, member);
    const viewer = await observer.newPage();
    await viewer.goto(historyPath);
    await expect(viewer.getByRole("heading", { name: "404" })).toBeVisible();
    await expect(viewer.getByText(question, { exact: true })).toHaveCount(0);
    const metadata = await observer.request.get(`/api/runs/${runId}/attachments/${layout}`);
    expect(metadata.status()).toBe(404);
    expect(await metadata.text()).not.toContain("layout.png");

    const changeVisibility = (visibility: "project" | "private") =>
      request.patch(`/api/scratch-runs/${runId}/visibility`, {
        headers: { origin: new URL(page.url()).origin },
        data: { visibility },
      });
    try {
      expect((await changeVisibility("project")).status()).toBe(200);
      await viewer.goto(historyPath);
      const shared = viewer.getByTestId("structured-ask-answered").filter({ hasText: question });
      await expect(shared).toBeVisible();
      await shared.locator("summary").click();
      const sharedCorrection = shared.locator("dl > div").filter({ hasText: "Correction" });
      await sharedCorrection.getByRole("button", { name: "Open attachment" }).press("Enter");
      await expect.poll(() => sharedCorrection.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
    } finally {
      expect((await changeVisibility("private")).status()).toBe(200);
    }
    await viewer.goto(historyPath);
    await expect(viewer.getByRole("heading", { name: "404" })).toBeVisible();
  } finally {
    await observer.close();
  }
});
