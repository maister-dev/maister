import { deliveryResponse } from "@/lib/notifications/delivery-history";

export function POST(request: Request) {
  return deliveryResponse(request, {}, "resolve");
}
