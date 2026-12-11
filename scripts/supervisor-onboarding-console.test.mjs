import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const fixture = String.raw`
import os, pty, select, subprocess, sys, termios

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
invite = 'eh1.' + 'a' * 36 + '.' + 'b' * 36 + '.' + 'c' * 43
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
