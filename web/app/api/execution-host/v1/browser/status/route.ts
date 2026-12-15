import { getDb } from "@/lib/db/client";
import {
  browserStatusInput,
  browserAuthorizationStatus,
} from "@/lib/execution-host/enrollment/browser-authorization";
import { browserMachinePost } from "@/lib/execution-host/enrollment/browser-machine-http";

export function POST(request: Request): Promise<Response> {
  return browserMachinePost(
    request,
    "browserStatus",
    browserStatusInput,
    async (input) => {
      return {
        status: 200,
        body: await browserAuthorizationStatus(getDb(), input),
      };
    },
  );
}
