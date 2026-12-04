import { changeAdminHostDrain } from "@/lib/execution-host/enrollment/admin-drain-http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return changeAdminHostDrain(request, params, "resume");
}
