import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";

interface CapturedRequest {
  headers: Record<string, string>;
  rawBody: string;
}

export interface HttpStub {
  url: string;
  requests: CapturedRequest[];
  setStatus(status: number): void;
  holdResponse(): { received: Promise<void>; release: () => void };
  close(): Promise<void>;
}

export async function startWebhookReceiver(): Promise<HttpStub> {
  let status = 200;
  const requests: CapturedRequest[] = [];
  let onReceive: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  const server: Server = createServer((req, res) => {
    req.setEncoding("utf8");
    let rawBody = "";

    req.on("data", (c: string) => {
      rawBody += c;
    });
    req.on("end", async () => {
      const headers: Record<string, string> = {};

      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : (v ?? "");
      }
      requests.push({ headers, rawBody });
      onReceive?.();
      await pending;
      res.statusCode = status;
      res.end("ok");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    requests,
    holdResponse() {
      const observed = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();

      onReceive = observed.resolve;
      pending = gate.promise;

      return { received: observed.promise, release: gate.resolve };
    },
    setStatus(next) {
      status = next;
    },
    close() {
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
