import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { readAdminHostInventory, readHostInventoryCursor } from "@/lib/execution-host/admin-status";

export async function GET(request: Request): Promise<Response> {
  try {
    if (request.headers.has("authorization")) throw new MaisterError("UNAUTHORIZED", "Session authorization required");
    const actor = await requireGlobalRole("admin");
    const search = new URL(request.url).searchParams;
    const cursors = search.getAll("cursor");
    const limits = search.getAll("limit");
    if (cursors.length > 1 || limits.length > 1 || (limits[0] !== undefined && !/^\d{1,3}$/u.test(limits[0])))
      throw new MaisterError("CONFIG", "Supply one execution host cursor and page size");
    const cursor = readHostInventoryCursor(cursors[0], actor.id);
    return privateJson(await readAdminHostInventory(getDb(), actor.id, cursor, limits[0] === undefined ? undefined : Number(limits[0])));
  } catch (error) {
    return privateErrorResponse(error, "/api/admin/execution-hosts");
  }
}
