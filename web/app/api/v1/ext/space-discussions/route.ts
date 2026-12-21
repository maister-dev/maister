import { discussionResponse } from "@/lib/spaces/external-discussions";
export function GET(request: Request) {
  return discussionResponse(request, {}, "list");
}
export function POST(request: Request) {
  return discussionResponse(request, {}, "create");
}
