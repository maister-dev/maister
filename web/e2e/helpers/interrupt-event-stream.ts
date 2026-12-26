import type { Page, Route } from "@playwright/test";
import type { ServerResponse } from "node:http";

import { once } from "node:events";
import { createServer, get } from "node:http";

/** Cut one real SSE response without interrupting unrelated RSC or asset reads. */
export async function interruptEventStream(
  page: Page,
  origin: string,
  matches: (url: URL) => boolean,
) {
  let active: ServerResponse | undefined;
  const resume = Promise.withResolvers<void>();
  const relay = createServer((request, response) => {
    const target = new URL(request.url ?? "/", origin);

    if (target.origin !== new URL(origin).origin || !matches(target)) {
      response.writeHead(404).end();

      return;
    }
    active = response;
    const upstream = get(
      target,
      { headers: { ...request.headers, host: target.host } },
      (source) => {
        response.writeHead(source.statusCode!, source.headers);
        source.pipe(response);
      },
    );

    upstream.on("error", (error) => response.destroy(error));
    response.on("close", () => upstream.destroy());
  });

  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();

  if (!address || typeof address === "string")
    throw new Error("Missing SSE relay address");

  let first = true;
  const forward = async (route: Route) => {
    if (first) {
      first = false;
      const stream = new URL(route.request().url());

      if (stream.hostname !== "localhost" && stream.hostname !== "127.0.0.1")
        throw new Error(
          "SSE interruption requires the local Playwright server",
        );
      stream.port = String(address.port);
      await route.continue({ url: stream.href });

      return;
    }
    await resume.promise;
    await route.continue();
  };

  await page.route(matches, forward);

  return {
    disconnect() {
      if (!active || active.destroyed)
        throw new Error("Expected a connected SSE response");
      active.destroy();
    },
    resume: resume.resolve,
    async dispose() {
      resume.resolve();
      await page.unroute(matches, forward);
      relay.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        relay.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
