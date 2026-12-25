import { tracingChannel } from "node:diagnostics_channel";
import { isMainThread } from "node:worker_threads";

// Observe the real bind in the fixture process, before probing its HTTP API.
// A port reservation alone cannot tell us who answered a successful request.
if (isMainThread) {
  // Web can run inside a private PID namespace. Bind its receipt to this
  // preload instance, independently of the outer launcher PID.
  const bootId = new URL(import.meta.url).searchParams.get("bootId");
  const identity = bootId ? { bootId } : { pid: process.pid };
  const channel = tracingChannel("net.server.listen").asyncEnd;
  const record = ({ server }) => {
    const address = server.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1") return;
    process.stderr.write(JSON.stringify({
      event: "fixture-loopback-listening", ...identity, port: address.port,
    }) + "\n");
  };
  channel.subscribe(record);
}
