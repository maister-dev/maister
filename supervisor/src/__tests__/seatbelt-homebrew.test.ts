import { describe, expect, it, vi } from "vitest";

import {
  HOMEBREW_READ_ROOTS,
  prepareSeatbeltProfile,
} from "../seatbelt-profile";

// The runner need not have Homebrew. Give every requested path valid
// metadata so denials exercise the policy even for an absent nginx.conf.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const entries = new Map([
    ["/opt/homebrew", "/usr"],
    ["/opt/homebrew/Cellar", "/usr"],
    ["/opt/homebrew/opt", "/usr"],
    ["/opt/homebrew/lib", "/usr"],
    ["/opt/homebrew/etc/nginx/nginx.conf", "/usr/bin/true"],
  ]);

  return {
    ...fs,
    lstat: (path: string) => fs.lstat(entries.get(path) ?? path),
    realpath: (path: string) =>
      entries.has(path) ? Promise.resolve(path) : fs.realpath(path),
  };
});

describe("Darwin Seatbelt /opt/homebrew narrowing", () => {
  it("HOMEBREW_READ_ROOTS narrows /opt/homebrew to Cellar, opt, and lib (excluding etc and var)", async () => {
    expect(HOMEBREW_READ_ROOTS).toEqual([
      "/opt/homebrew/Cellar",
      "/opt/homebrew/opt",
      "/opt/homebrew/lib",
    ]);

    const profile = await prepareSeatbeltProfile({
      executables: ["/usr/bin/true"],
      readFiles: [],
      readOnlyRoots: HOMEBREW_READ_ROOTS,
      writableRoots: [],
    });

    expect(profile.source).not.toContain('(subpath "/opt/homebrew")');
    expect(profile.source).toContain('(subpath "/opt/homebrew/Cellar")');
    expect(profile.source).toContain('(subpath "/opt/homebrew/opt")');
    expect(profile.source).toContain('(subpath "/opt/homebrew/lib")');
    expect(profile.source).not.toContain('"/opt/homebrew/etc"');
    expect(profile.source).not.toContain('"/opt/homebrew/var"');

    await expect(
      prepareSeatbeltProfile({
        executables: ["/usr/bin/true"],
        readFiles: [],
        readOnlyRoots: ["/opt/homebrew"],
        writableRoots: [],
      }),
    ).rejects.toThrow("Seatbelt cannot grant /opt/homebrew");
    await expect(
      prepareSeatbeltProfile({
        executables: ["/usr/bin/true"],
        readFiles: ["/opt/homebrew/etc/nginx/nginx.conf"],
        readOnlyRoots: [],
        writableRoots: [],
      }),
    ).rejects.toThrow("Seatbelt cannot grant /opt/homebrew");
  });
});
