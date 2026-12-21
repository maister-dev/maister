import { notificationResponse } from "@/lib/notifications/external-subscriptions";

export function POST(request: Request) {
  return notificationResponse(request, "preview");
}
