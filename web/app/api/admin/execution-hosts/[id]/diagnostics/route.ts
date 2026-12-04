import type { ExecutionHostRead } from "../../../../../../../runtime/execution-host-reads";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { MaisterError } from "@/lib/errors";
import { applicationLifecycle } from "@/lib/server-lifecycle";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    await requireGlobalRole("admin");
    const { id } = await params;
    const query = new URL(request.url).searchParams;
    const view = query.get("view") ?? "diagnostics";
    const refresh = query.get("refresh");
    if (
      !/^[A-Za-z0-9_-]{1,128}$/u.test(id) ||
      (view !== "diagnostics" &&
        view !== "health" &&
        view !== "capabilities") ||
      (refresh !== null && (view !== "diagnostics" || refresh !== "1"))
    )
      throw new MaisterError(
        "CONFIG",
        "Invalid execution host diagnostic request",
      );
    const operation: ExecutionHostRead =
      view === "diagnostics"
        ? { operation: view, arguments: [refresh === "1"] }
        : { operation: view, arguments: [] };
    const read = applicationLifecycle()?.readExecutionHost;
    if (!read)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The execution host gateway is unavailable",
      );
    const response = await read(id, operation);
    if (response.status !== 200)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `The workload refused the diagnostic read (HTTP ${response.status})`,
      );
    if (
      response.body === null ||
      typeof response.body !== "object" ||
      Array.isArray(response.body)
    )
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The workload returned an invalid diagnostic object",
      );
    return privateJson(response.body);
  } catch (error) {
    return privateErrorResponse(
      error,
      "/api/admin/execution-hosts/{id}/diagnostics",
    );
  }
}
