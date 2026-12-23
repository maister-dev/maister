import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import AdmZip from "adm-zip";
import { expect, it } from "vitest";

import { browserNetwork, browserServerErrors } from "../browser-failure";

it("keeps bounded Web failures in the case window without SQL or request content", async () => {
  const root = await mkdtemp(join(tmpdir(), "browser-server-"));
  const path = join(root, "e2e-web.log");
  const result = { startTime: new Date(200), duration: 50 };

  try {
    expect(browserServerErrors(path, result).log).toBe("missing");
    const crash = {
      level: 50,
      name: "api-run-abandon",
      code: "CRASH",
      status: 500,
      sqlState: "40P01",
      err: "private",
    };

    await writeFile(
      path,
      [
        "x".repeat(512 * 1024),
        JSON.stringify({ ...crash, time: 199 }),
        JSON.stringify({ ...crash, time: 251 }),
        JSON.stringify({ level: 40, status: 409, time: 210 }),
        JSON.stringify({
          level: 50,
          time: 201,
          name: "private",
          code: "private",
          sqlState: "private",
        }),
        JSON.stringify({ ...crash, time: 207 }),
        '{"partial":',
      ].join("\n"),
    );
    const summary = browserServerErrors(path, result);

    expect(summary.log).toBe("tail");
    expect(summary.errors).toEqual([
      { atMs: 1, level: 50, source: "other", status: null, sqlState: null },
      {
        atMs: 7,
        level: 50,
        source: "api-run-abandon",
        code: "CRASH",
        status: 500,
        sqlState: "40P01",
      },
    ]);
    await writeFile(
      path,
      Array.from({ length: 9 }, (_, i) =>
        JSON.stringify({ ...crash, time: 200 + i }),
      ).join("\n"),
    );
    const crowded = browserServerErrors(path, result);

    expect(crowded.omitted).toBe(3);
    expect(crowded.errors.map((row) => row.atMs)).toEqual([0, 4, 5, 6, 7, 8]);
  } finally {
    await rm(root, { recursive: true });
  }
});

it("retains pending, refused and failed writes ahead of reads without publishing trace data", async () => {
  const root = await mkdtemp(join(tmpdir(), "browser-failure-"));
  const path = join(root, "trace.zip");
  const result = {
    attachments: [{ name: "trace", contentType: "application/zip", path }],
    startTime: new Date(0),
  };

  try {
    const archive = new AdmZip();
    const assignment = "/api/assignments/private/take-over?private";
    const rows = [
      { method: "POST", path: assignment, status: -1 },
      { method: "POST", path: assignment, status: -1, error: "private" },
      { method: "POST", path: assignment, status: 403 },
      {
        method: "GET",
        path: "/api/projects/private/persist-config?private",
        status: 200,
      },
      ...Array.from({ length: 14 }, () => ({
        method: "GET",
        path: "/private",
        status: 200,
        error: "net::ERR_ABORTED",
      })),
    ];
    const lines = rows.map((row, index) =>
      JSON.stringify({
        type: "resource-snapshot",
        snapshot: {
          startedDateTime: new Date(index).toISOString(),
          time: index === 0 ? -1 : 10,
          request: {
            method: row.method,
            url: "https://private.invalid" + row.path,
            headers: [{ name: "authorization", value: "private" }],
            postData: { text: "private" },
          },
          response: { status: row.status, _failureText: row.error },
        },
      }),
    );

    archive.addFile("0-trace.network", Buffer.from(lines.reverse().join("\n")));
    archive.writeZip(path);
    const summary = browserNetwork(result);

    expect(summary.trace).toBe("read");
    expect(summary.omitted).toBe(6);
    expect(summary.requests).toHaveLength(12);
    expect(summary.requests.slice(0, 4)).toMatchObject([
      {
        method: "POST",
        operation: "take-over",
        startMs: 0,
        status: null,
        durationMs: null,
        failure: null,
      },
      { method: "POST", status: null, failure: "network" },
      { method: "POST", status: 403, failure: null },
      { method: "GET", operation: "persist-config", status: 200 },
    ]);
    expect(JSON.stringify(summary)).not.toContain("private");
  } finally {
    await rm(root, { recursive: true });
  }
});
