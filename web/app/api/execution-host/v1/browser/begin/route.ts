import { getDb } from "@/lib/db/client";
import {
  browserBeginInput,
  beginBrowserAuthorization,
} from "@/lib/execution-host/enrollment/browser-authorization";
import { browserMachinePost } from "@/lib/execution-host/enrollment/browser-machine-http";

export function POST(request: Request): Promise<Response> {
  return browserMachinePost(
    request,
    "browserBegin",
    browserBeginInput,
    async (input) => {
      const result = await beginBrowserAuthorization(getDb(), input);

      return { status: result.created ? 201 : 200, body: result.body };
    },
  );
}
