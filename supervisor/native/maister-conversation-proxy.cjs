"use strict";

const { once } = require("node:events");
const { lstat, realpath } = require("node:fs/promises");
const { createServer } = require("node:http");
const { createConnection } = require("node:net");

const authority = "api.anthropic.com:443";
const localhost = "127.0.0.1";

/**
 * Run inside the private network namespace. The external listener still verifies
 * the kernel peer, assignment lifetime, destination and DNS on every connection.
 * @param {string} path Launcher-mounted, private Unix socket.
 * @returns {Promise<{url: string, close: () => Promise<void>}>}
 */
exports.startConversationProxy = async function startConversationProxy(path) {
  const socket = await lstat(path);

  if (
    !socket.isSocket() ||
    socket.uid !== process.getuid?.() ||
    (socket.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw new Error("Invalid protected provider socket");

  const clients = new Set();
  const server = createServer({
    maxHeaderSize: 8192,
    headersTimeout: 5000,
    requestTimeout: 5000,
    connectionsCheckingInterval: 500,
  });
  server.maxConnections = 32;
  server.on("connection", (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
  });
  server.on("request", (request) => request.socket.destroy());
  server.on("clientError", (_, client) => client.destroy());
  server.on("connect", (request, client, head) => {
    const hosts = request.headersDistinct.host;

    if (
      request.url !== authority ||
      hosts?.length !== 1 ||
      ![authority, "api.anthropic.com"].includes(hosts[0]) ||
      request.headers["proxy-authorization"] !== undefined ||
      request.headers["content-length"] !== undefined ||
      request.headers["transfer-encoding"] !== undefined
    ) {
      client.destroy();
      return;
    }
    const upstream = createConnection({ path });
    const close = () => {
      client.destroy();
      upstream.destroy();
    };

    client.once("error", close);
    client.once("close", close);
    upstream.once("error", close);
    upstream.once("close", close);
    upstream.write(
      "CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\n\r\n",
    );
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });

  server.listen(0, localhost);
  await once(server, "listening");
  const address = server.address();
  let closing;
  const close = () =>
    (closing ??= new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      for (const client of clients) client.destroy();
    }));

  if (
    !address ||
    typeof address === "string" ||
    address.address !== localhost
  ) {
    await close();
    throw new Error("Invalid provider bridge address");
  }
  return { url: "http://" + localhost + ":" + address.port, close };
};
