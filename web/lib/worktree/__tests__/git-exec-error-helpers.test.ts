import { describe, expect, it } from "vitest";

import { errorText, isGitMissingRef } from "@/lib/worktree/git-exec";

describe("worktree git-exec error helpers", () => {
  it("handles null, undefined, and primitive rejections safely in errorText", () => {
    expect(errorText(null)).toBe("");
    expect(errorText(undefined)).toBe("");
    expect(errorText("  fatal: bad ref  ")).toBe("fatal: bad ref");
    expect(errorText(128)).toBe("128");
    expect(errorText({ stderr: "  stderr msg\n" })).toBe("stderr msg");
    expect(errorText({ stderr: "", message: "fallback msg" })).toBe(
      "fallback msg",
    );
    expect(errorText({ stderr: "   \n", message: "fallback msg" })).toBe(
      "fallback msg",
    );
    expect(errorText(new Error("fallback message"))).toBe("fallback message");
  });

  it("handles null, undefined, and primitive rejections safely in isGitMissingRef", () => {
    expect(isGitMissingRef(null)).toBe(false);
    expect(isGitMissingRef(undefined)).toBe(false);
    expect(isGitMissingRef("not-an-object")).toBe(false);
    expect(isGitMissingRef(1)).toBe(false);
    expect(isGitMissingRef({ code: 1 })).toBe(true);
    expect(isGitMissingRef({ code: 2 })).toBe(true);
    expect(isGitMissingRef({ code: 128 })).toBe(false);
  });
});
