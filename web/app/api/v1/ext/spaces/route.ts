import { spaceResponse } from "@/lib/spaces/external-http";

export function GET(request: Request) {
  return spaceResponse(request, {}, "list");
}

export function POST(request: Request) {
  return spaceResponse(request, {}, "create");
}
