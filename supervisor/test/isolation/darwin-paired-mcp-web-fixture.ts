import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export const pairedAskId = "paired-native-flow-question";
export const pairedSpecialistAssignmentId = "paired-specialist-appointment";
export const pairedSpecialistPath =
  `/api/v1/ext/specialist-assignments/${pairedSpecialistAssignmentId}/questions`;

/** Use an ephemeral CA scoped to the test façade process, never the system trust store. */
export async function openPairedMcpWeb(
  root: string,
  secret: string,
  wire: "flow-node" | Readonly<{ sourceRunId: string }>,
) {
  const allowedPath = wire === "flow-node"
    ? "/api/v1/ext/flow-node/human-asks"
    : pairedSpecialistPath;
  const config = join(root, "mcp-tls.cnf");

  await writeFile(
    config,
    `[req]
prompt = no
distinguished_name = name
x509_extensions = fixture
[name]
CN = MAIster paired MCP fixture
[fixture]
basicConstraints = critical,CA:true
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`,
    { mode: 0o600 },
  );
  const keyPath = join(root, "mcp-web.key");
  const certPath = join(root, "mcp-web.pem");

  await execute(
    "/usr/bin/openssl",
    [
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-x509",
      "-days",
      "1",
      "-config",
      config,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { cwd: root, timeout: 8000, env: { HOME: root, PATH: "/usr/bin:/bin" } },
  );
  const [key, cert] = await Promise.all([
    readFile(keyPath),
    readFile(certPath, "utf8"),
  ]);

  await unlink(keyPath);
  const calls: Array<
    Readonly<{
      method: string | undefined;
      path: string | undefined;
      authorized: boolean;
      body: unknown;
    }>
  > = [];
  const revocationRequest = Promise.withResolvers<void>();
  const revocationConnectionClosed = Promise.withResolvers<void>();
  const server = createServer({ key, cert }, (request, response) => {
    let text = "";

    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      text += chunk;
    });
    request.on("end", () => {
      let body: unknown;

      try {
        body = JSON.parse(text);
      } catch {
        response.writeHead(400).end();

        return;
      }
      const authorized = request.headers.authorization === "Bearer " + secret;

      calls.push({
        method: request.method,
        path: request.url,
        authorized,
        body,
      });
      if (!authorized) {
        response.writeHead(401).end();

        return;
      }
      if (
        request.method !== "POST" ||
        request.url !== allowedPath
      ) {
        response.writeHead(404).end();

        return;
      }
      if (
        typeof body === "object" && body !== null &&
        (("requestKey" in body && body.requestKey === "paired-revocation-fixture") ||
          ("idempotencyKey" in body && body.idempotencyKey === "paired-revocation-fixture"))
      ) {
        response.once("close", () => revocationConnectionClosed.resolve());
        revocationRequest.resolve();
        return;
      }
      response.writeHead(202, { "content-type": "application/json" });
      response.end(
        JSON.stringify(wire === "flow-node"
          ? { accepted: true, hitlRequestId: pairedAskId }
          : {
              schemaVersion: 1,
              assignmentId: pairedSpecialistAssignmentId,
              hitlRequestId: pairedAskId,
              sourceRunId: wire.sourceRunId,
              inputRevision: 1,
              activationState: "pending_termination",
              created: true,
            }),
      );
    });
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();

    if (!address || typeof address === "string")
      throw new Error("Expected loopback TCP on the paired MCP fixture");

    return {
      port: address.port,
      origin: `https://127.0.0.1:${address.port}`,
      cert,
      calls,
      revocationRequest: revocationRequest.promise,
      revocationConnectionClosed: revocationConnectionClosed.promise,
      async close() {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (error) {
    server.close();
    throw error;
  }
}

/** Pin this fixture entry before launch. It only adds the ephemeral CA, then imports the real bundle. */
export async function writePairedFacadeEntry(
  path: string,
  cert: string,
): Promise<void> {
  const bundle = new URL("../../../mcp/dist/main.js", import.meta.url);

  await writeFile(
    path,
    `
import { setDefaultCACertificates } from "node:tls";
setDefaultCACertificates([${JSON.stringify(cert)}]);
await import(${JSON.stringify(bundle.href)});
`,
    { mode: 0o600 },
  );
}
