import { describe, expect, it, vi } from "vitest";

import {
  HOMEBREW_READ_ROOTS,
  prepareSeatbeltProfile,
} from "../seatbelt-profile";

// Model a canonical Darwin filesystem, including the excluded config file.
// On Linux even /usr/bin/true can be an alias for a multicall binary.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const entries = new Map([
    ["/opt/homebrew", "directory"],
    ["/opt/homebrew/Cellar", "directory"],
    ["/opt/homebrew/opt", "directory"],
    ["/opt/homebrew/lib", "directory"],
    ["/opt/homebrew/etc/nginx/nginx.conf", "file"],
    ["/usr/bin/true", "executable"],
  ]);

  return {
    ...fs,
    lstat: async (path: string) => {
      const kind = entries.get(path);

      if (!kind) throw new Error(`Unexpected Seatbelt fixture path: ${path}`);

      return {
        isDirectory: () => kind === "directory",
        isFile: () => kind !== "directory",
        nlink: 1,
        mode: kind === "file" ? 0o644 : 0o755,
      };
    },
    realpath: async (path: string) => path,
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
