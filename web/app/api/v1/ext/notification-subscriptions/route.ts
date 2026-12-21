import { notificationResponse } from "@/lib/notifications/external-subscriptions";

export function GET(request: Request) {
  return notificationResponse(request, "list");
}
export function POST(request: Request) {
  return notificationResponse(request, "create");
}
