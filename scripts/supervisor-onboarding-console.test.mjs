import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { PassThrough, Readable } from "node:stream";
import { readInvitationStdin } from "../runtime/supervisor-console.mjs";

test("PowerShell UTF-8 BOM and CRLF are accepted on a bounded invitation pipe", async () => {
  const id = "cb2e0f25-1de1-4f45-913e-0b90d285db98";
  const token = ["eh1", id, id, "c".repeat(43)].join(".");
  const stream = Readable.from([Buffer.from([0xef]), Buffer.from([0xbb, 0xbf]), Buffer.from(token + "\r\n")]);
  assert.equal(await readInvitationStdin(stream), token);
});

test("rejects malformed invitation IDs before writing pending state", async () => {
  const id = "cb2e0f25-1de1-4f45-913e-0b90d285db98";
  const bad = "a".repeat(36);
  for (const ids of [[bad, id], [id, bad]]) {
    const token = ["eh1", ...ids, "c".repeat(43)].join(".");
    await assert.rejects(readInvitationStdin(Readable.from([Buffer.from(token)])), /Expected a versioned/);
  }
});

test("IT-EDGE-ONB-01 abort interrupts an open invitation pipe without waiting for EOF", { timeout: 1500 }, async () => {
  const pipe = new PassThrough();
  const controller = new AbortController();
  const pending = readInvitationStdin(pipe, controller.signal);
  pipe.write("partial");
  controller.abort();
  await assert.rejects(pending, { code: "ABORT_ERR" });
  assert.equal(pipe.destroyed, true);
});

const fixture = String.raw`
import os, pty, select, subprocess, sys, termios, uuid

master, slave = pty.openpty()
before = termios.tcgetattr(slave)
script = """
    import { promptInvitation } from './runtime/supervisor-console.mjs';
    try {
      const result = await promptInvitation(AbortSignal.timeout(4000));
      if (!result.startsWith('eh1.') || result.length !== 121) process.exitCode = 9;
      if (!process.exitCode) process.stdout.write('accepted');
    } catch (err) {
      if (err.code === 'ABORT_ERR') process.stdout.write('cancelled');
      else process.exitCode = 8;
    }
"""
invite = 'eh1.' + str(uuid.uuid4()) + '.' + str(uuid.uuid4()) + '.' + 'c' * 43
for interrupt in (False, True):
    child = subprocess.Popen(
        [sys.argv[1], '--input-type=module', '--eval', script],
        stdin=slave, stdout=slave, stderr=slave,
    )
    output = b''
    while b'press Enter:' not in output:
        ready, _, _ = select.select([master], [], [], 5)
        assert ready, output
        output += os.read(master, 4096)
    assert not termios.tcgetattr(slave)[3] & termios.ECHO
    os.write(master, b'\x03' if interrupt else (invite + '\n').encode())
    assert child.wait(timeout=5) == 0
    assert termios.tcgetattr(slave) == before
    while select.select([master], [], [], 0)[0]:
        output += os.read(master, 4096)
    assert invite.encode() not in output, 'console echoed invitation'
    assert (b'cancelled' if interrupt else b'accepted') in output, output
os.close(master)
os.close(slave)
`;

test("IT-EDGE-ONB-01 a real terminal hides paste and restores echo after enter and Ctrl-C", {
  skip: process.platform === "win32",
}, () => {
  assert.doesNotThrow(() => execFileSync("python3", ["-c", fixture, process.execPath], {
    cwd: new URL("../", import.meta.url),
    timeout: 15_000,
    stdio: "pipe",
  }));
});
