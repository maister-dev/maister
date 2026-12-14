import { getDb } from "@/lib/db/client";
import {
  browserCompleteInput,
  completeBrowserAuthorization,
} from "@/lib/execution-host/enrollment/browser-authorization";
import { browserMachinePost } from "@/lib/execution-host/enrollment/browser-machine-http";

export function POST(request: Request): Promise<Response> {
  return browserMachinePost(
    request,
    "browserComplete",
    browserCompleteInput,
    async (input) => {
      const result = await completeBrowserAuthorization(getDb(), input);

      return { status: result.created ? 201 : 200, body: result.credential };
    },
  );
}
