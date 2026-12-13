import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import { describeHostProcessWorkload } from "../workload-profile";
import { workspaceShellLaunch } from "../workspace-platform";

it("runs Flow Bash syntax using the native installation and limits protected input support", () => {
  const profile = describeHostProcessWorkload(
    {
      hostKey: "fixture-host",
      storeId: randomUUID(),
      bootId: randomUUID(),
    },
    null,
    { streamId: randomUUID(), nextSequence: "1", acknowledgedThrough: null },
  );
  const launch = workspaceShellLaunch('value=verified; printf "%s" "$value"');

  expect(
    execFileSync(launch.binary, launch.arguments, { encoding: "utf8" }),
  ).toBe("verified");
  expect(profile.operations).toContain("sendWorkspaceWorkload");
  if (process.platform === "win32") {
    expect(launch.binary).toMatch(/Git[\\/]bin[\\/]bash\.exe$/iu);
    expect(profile.operations).not.toContain(PROTECTED_WORKSPACE_INPUTS);
  }
});
