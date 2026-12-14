import { getDb } from "@/lib/db/client";
import {
  browserOptionsInput,
  browserAuthorizationOptions,
} from "@/lib/execution-host/enrollment/browser-authorization";
import { browserMachinePost } from "@/lib/execution-host/enrollment/browser-machine-http";

export function POST(request: Request): Promise<Response> {
  return browserMachinePost(
    request,
    "browserOptions",
    browserOptionsInput,
    async (input) => {
      return {
        status: 200,
        body: await browserAuthorizationOptions(getDb(), input),
      };
    },
  );
}
