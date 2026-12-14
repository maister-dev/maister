import { getDb } from "@/lib/db/client";
import {
  browserCancelInput,
  cancelBrowserAuthorization,
} from "@/lib/execution-host/enrollment/browser-authorization";
import { browserMachinePost } from "@/lib/execution-host/enrollment/browser-machine-http";

export function POST(request: Request): Promise<Response> {
  return browserMachinePost(
    request,
    "browserCancel",
    browserCancelInput,
    async (input) => {
      return {
        status: 200,
        body: await cancelBrowserAuthorization(getDb(), input),
      };
    },
  );
}
