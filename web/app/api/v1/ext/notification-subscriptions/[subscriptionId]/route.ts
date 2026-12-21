import { notificationResponse } from "@/lib/notifications/external-subscriptions";

type Route = { params: Promise<{ subscriptionId: string }> };
export async function PATCH(request: Request, { params }: Route) {
  return notificationResponse(request, "update", (await params).subscriptionId);
}
export async function DELETE(request: Request, { params }: Route) {
  return notificationResponse(request, "delete", (await params).subscriptionId);
}
