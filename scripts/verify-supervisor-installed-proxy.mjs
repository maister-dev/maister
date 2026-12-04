import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";

const exec = promisify(execFile);
const environmentFile = "/etc/maister-supervisor/connector.env";
const launcher = "/usr/local/bin/maister-supervisor";
const origin = "https://maister.example.invalid";
const root = (program, args) =>
  process.getuid() === 0
    ? exec(program, args, { timeout: 30_000 })
    : exec("sudo", ["-n", program, ...args], { timeout: 30_000 });

const { stdout } = await root(launcher, ["status"]);
assert.match(
  stdout,
  /"enrollment":"unenrolled"/u,
  "Use a disposable installed supervisor",
);
const seen = [];
const proxy = createServer();
proxy.on("connect", (request, socket) => {
  seen.push(request.url);
  socket.end(
    "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
  );
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");

let created = false;
try {
  await root("/usr/bin/install", [
    "-d",
    "-m",
    "0755",
    "/etc/maister-supervisor",
  ]);
  await root("/bin/sh", [
    "-ec",
    'umask 077; set -C; printf \'%s\n\' "$1" > "$2"',
    "fixture",
    `HTTPS_PROXY=http://127.0.0.1:${proxy.address().port}`,
    environmentFile,
  ]);
  created = true;

  const processResult = root(launcher, [
    "enroll",
    "--instance",
    origin,
    "--invitation-stdin",
    "--slots",
    "1",
  ]);
  processResult.child.stdin.end(
    `eh1.${randomUUID()}.${randomUUID()}.${randomBytes(32).toString("base64url")}\n`,
  );
  await assert.rejects(processResult, {
    code: 1,
    stderr: /Enrollment HTTPS challenge failed/u,
  });
  assert.ok(seen.length > 0, "Enrollment did not contact the configured proxy");
  assert.ok(
    seen.every((authority) => authority === "maister.example.invalid:443"),
  );
  await root("/usr/sbin/runuser", [
    "-u",
    "maister-workload",
    "--",
    "/usr/bin/test",
    "!",
    "-r",
    "/var/lib/maister-supervisor-connector/state.json",
  ]);
  console.log(
    `Verified ${seen.length} enrollment proxy attempts and the private connector state`,
  );
} finally {
  await new Promise((resolve) => proxy.close(resolve));
  if (created) await root("/usr/bin/rm", ["--", environmentFile]);
}
