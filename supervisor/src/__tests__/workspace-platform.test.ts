import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { expect, it, vi } from "vitest";

import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import * as context from "../session-process-context";
import * as groups from "../workload-process-group";
import { recoverWorkspaceWorkload } from "../workspace-workload";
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

it("reconciles Windows workspace receipts only with a valid boot and Job witness", async () => {
  const boot = { pidNamespace: "win32", osBootIdentity: "a".repeat(32) };
  const witness = { ...boot, group: 17, physicalKey: "b".repeat(64), processOwnerToken: "c".repeat(32) };
  const receipt = {
    commandId: randomUUID(), runId: randomUUID(), kind: "workspace.run", assignmentId: randomUUID(),
    epoch: 1, hostSessionId: null, requestDigest: null, eventId: null, phase: "accepted" as const,
    httpStatus: 202, body: { workspaceProcess: witness }, receivedAt: new Date().toISOString(), completedAt: null,
  };
  const read = vi.spyOn(context, "readHostProcessContext").mockReturnValue(boot);
  const inspect = vi.spyOn(groups, "inspectProcessGroup").mockResolvedValueOnce({ state: "active", states: ["job"] })
    .mockResolvedValueOnce({ state: "retired" });
  try {
    expect(await recoverWorkspaceWorkload(receipt, 1)).toBeNull();
    expect(inspect).toHaveBeenCalledWith(17, 5000, witness.processOwnerToken);
    expect(await recoverWorkspaceWorkload(receipt, 1)).toMatchObject({ quiescence: "proved" });
    read.mockReturnValue({ ...boot, osBootIdentity: "d".repeat(32) });
    expect(await recoverWorkspaceWorkload(receipt, 1)).toMatchObject({ quiescence: "proved" });
    for (const invalid of [{ processOwnerToken: undefined }, { osBootIdentity: randomUUID() }, { pidNamespace: "darwin" }]) {
      const body = { workspaceProcess: { ...witness, ...invalid } };
      expect(await recoverWorkspaceWorkload({ ...receipt, body }, 1)).toMatchObject({ quiescence: "uncertain" });
    }
    expect(inspect).toHaveBeenCalledTimes(2);
  } finally {
    inspect.mockRestore();
    read.mockRestore();
  }
});
