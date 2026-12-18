import type {
  ProjectMcpProbe,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { ApprovedRunner } from "./runner-smoke-engine";
import type { HostState } from "./host-state";

import { createHash } from "node:crypto";
import { readProjectInput } from "./managed-project-input";
import { McpProbeRequestSchema, SupervisorError } from "./types";
import { workloadMcpServer } from "./mcp-workload";
import { probeMcpServer } from "./mcp-probe";

export async function applyProjectMcpProbe(
  state: HostState,
  claim: ProjectMcpProbe,
  approved: ApprovedRunner,
  runtimeRoot: string,
): Promise<ProjectReceipt> {
  const ledger = state.projectOperations;
  const prior = ledger.lookup(claim);
  if (prior) return prior;
  const assertCurrent = (): void => {
    ledger.requireSetup(claim);
    const profile = approved(claim);
    if (!profile || (profile.adapter === "codex" && claim.transport === "sse"))
      throw new SupervisorError(
        "PRECONDITION",
        "MCP probe requires the approved runner and transport",
      );
  };
  assertCurrent();
  if (!state.stateDirReal)
    throw new SupervisorError(
      "PRECONDITION",
      "MCP probe requires a persistent host store",
    );
  const bytes = await readProjectInput(state.stateDirReal, claim.projection);
  let target;
  try {
    target = McpProbeRequestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new SupervisorError(
      "PRECONDITION",
      "Invalid MCP probe configuration",
    );
  }
  if (target.transport !== claim.transport)
    throw new SupervisorError("PRECONDITION", "MCP transport changed");
  assertCurrent();
  const replay = ledger.acceptMcpProbe(claim);
  if (replay) return replay;
  const reject = () =>
    ledger.reject(claim, {
      status: 409,
      code: "PRECONDITION",
      reason: "mcp_probe_failed",
    });
  let probing = false;
  try {
    const server = target.distribution
      ? await workloadMcpServer(
          { ...target, name: "probe" },
          runtimeRoot,
          assertCurrent,
        )
      : target;
    assertCurrent();
    probing = true;
    const result = await probeMcpServer(server, {
      requireChildExit: true,
      timeoutMs: Math.min(
        8000,
        Math.max(1, Date.parse(claim.deadline) - Date.now()),
      ),
    });
    if (!result.ok) return reject();
    assertCurrent();
    return ledger.complete(claim, {
      objectId: claim.operationId,
      byteLength: 0,
      sha256: createHash("sha256").digest("hex"),
    });
  } catch (error) {
    if (error instanceof SupervisorError && error.code === "PRECONDITION")
      return reject();
    if (
      !probing &&
      error instanceof SupervisorError &&
      error.code === "EXECUTOR_UNAVAILABLE"
    )
      return ledger.reject(claim, {
        status: 503,
        code: "EXECUTOR_UNAVAILABLE",
        reason: "source_unavailable",
      });
    if (ledger.lookup(claim)?.phase === "accepted")
      ledger.markIndeterminate(claim);
    throw error;
  }
}
