import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";

/** The installed supervisor fetches a fresh disposable repository via TLS. */
export async function registrationSource(
  root: string,
  repo: string,
  home: string,
  cert: string,
  key: string,
  mode: "wss" | "httpsPoll",
  writes?: { receivePacks: number },
) {
  const remote = `registration-${mode}.git`;
  execFileSync("git", ["clone", "--bare", "--quiet", repo, join(root, remote)]);
  if (writes)
    execFileSync("git", [
      "-C",
      join(root, remote),
      "config",
      "http.receivepack",
      "true",
    ]);
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const server = createServer(
    { cert: await readFile(cert), key: await readFile(key) },
    async (req, res) => {
      const url = new URL(req.url ?? "/", "https://127.0.0.1");
      const receiving = url.pathname === `/${remote}/git-receive-pack`;
      if (!(
        (req.method === "GET" &&
          url.pathname === `/${remote}/info/refs` &&
          (url.search === "?service=git-upload-pack" ||
            (writes && url.search === "?service=git-receive-pack"))) ||
        (req.method === "POST" &&
          (url.pathname === `/${remote}/git-upload-pack` ||
            (writes && receiving)))
      )) {
        res.writeHead(404).end();
        return;
      }
      if (writes && receiving) writes.receivePacks++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const response = execFileSync("git", ["http-backend"], {
        input: Buffer.concat(chunks),
        env: {
          ...process.env,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROJECT_ROOT: root,
          PATH_INFO: url.pathname,
          REQUEST_METHOD: req.method,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers["content-type"],
          CONTENT_LENGTH: req.headers["content-length"],
        },
      });
      const end = response.indexOf("\r\n\r\n");
      for (const line of response.subarray(0, end).toString().split("\r\n")) {
        const i = line.indexOf(":");
        res.setHeader(line.slice(0, i), line.slice(i + 1).trim());
      }
      res.end(response.subarray(end + 4));
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const locator = "https://127.0.0.1:" + address.port + "/" + remote;
  execFileSync("git", [
    "config",
    "--file",
    join(home, ".gitconfig"),
    "http." + locator + ".sslCAInfo",
    cert,
  ]);
  return { locator, head, server, mode };
}
