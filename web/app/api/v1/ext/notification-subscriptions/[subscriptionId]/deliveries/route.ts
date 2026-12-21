import { deliveryResponse } from "@/lib/notifications/delivery-history";

type Route = { params: Promise<{ subscriptionId: string }> };

export async function GET(request: Request, { params }: Route) {
  return deliveryResponse(request, await params, "list");
}
