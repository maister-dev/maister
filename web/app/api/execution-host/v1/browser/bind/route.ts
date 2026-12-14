import { getDb } from "@/lib/db/client";
import {
  browserBindInput,
  bindBrowserAuthorization,
} from "@/lib/execution-host/enrollment/browser-authorization";
import { browserMachinePost } from "@/lib/execution-host/enrollment/browser-machine-http";

export function POST(request: Request): Promise<Response> {
  return browserMachinePost(
    request,
    "browserBind",
    browserBindInput,
    async (input) => {
      return {
        status: 200,
        body: await bindBrowserAuthorization(getDb(), input),
      };
    },
  );
}
