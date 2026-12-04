import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { get } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

import { freePort } from "./real-supervisor";

const exec = promisify(execFile);
const previewSuffix = "github.io";
const webHostname = "maister-web.test";

type PreviewIngress = Readonly<{
  appOrigin: string;
  previewOriginBase: string;
  chromiumArgs: string[];
  status: (url: string, cookie?: string) => Promise<number>;
  stop: () => Promise<void>;
}>;

export async function startPreviewTlsIngress(
  root: string,
  upstreamPort: number,
): Promise<PreviewIngress> {
  const port = await freePort();
  const ca = join(root, "preview-ca.pem");
  const caKey = join(root, "preview-ca.key");
  const leaf = join(root, "preview-leaf.pem");
  const leafKey = join(root, "preview-leaf.key");
  const csr = join(root, "preview-leaf.csr");
  const extensions = join(root, "preview-leaf.ext");

  await writeFile(
    extensions,
    `subjectAltName=DNS:*.${previewSuffix},DNS:${webHostname}\nextendedKeyUsage=serverAuth\n`,
  );
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=MAIster Preview Test CA",
    "-keyout",
    caKey,
    "-out",
    ca,
  ]);
  await exec("openssl", [
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-subj",
    `/CN=*.${previewSuffix}`,
    "-keyout",
    leafKey,
    "-out",
    csr,
  ]);
  await exec("openssl", [
    "x509",
    "-req",
    "-in",
    csr,
    "-CA",
    ca,
    "-CAkey",
    caKey,
    "-set_serial",
    "1",
    "-days",
    "1",
    "-extfile",
    extensions,
    "-out",
    leaf,
  ]);
  const [caPem, leafPem, sample] = await Promise.all([
    readFile(ca),
    readFile(leaf),
    readFile(
      new URL(
        "../../deploy/maister-preview.nginx.conf.example",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
  const pin = new X509Certificate(leafPem).publicKey.export({
    type: "spki",
    format: "der",
  });
  const spkiHash = createHash("sha256").update(pin).digest("base64");
  const previewServer = sample
    .replace("listen 443 ssl;", `listen 127.0.0.1:${port} ssl;`)
    .replaceAll("preview-public-suffix.example", previewSuffix)
    .replace("/etc/maister/tls/preview-fullchain.pem", `"${leaf}"`)
    .replace("/etc/maister/tls/preview-privkey.pem", `"${leafKey}"`)
    .replace("/var/log/nginx/maister-preview-error.log", "preview-error.log")
    .replace("http://127.0.0.1:3000", `http://127.0.0.1:${upstreamPort}`);
  const config = join(root, "preview-nginx.conf");

  await writeFile(
    config,
    `pid nginx.pid;
error_log nginx-error.log;
events {}
http {
  access_log off;
  client_body_temp_path client-body;
  proxy_temp_path proxy;
  fastcgi_temp_path fastcgi;
  uwsgi_temp_path uwsgi;
  scgi_temp_path scgi;
  ${previewServer}
  server {
    listen 127.0.0.1:${port} ssl;
    server_name ${webHostname};
    ssl_certificate "${leaf}";
    ssl_certificate_key "${leafKey}";
    location = /embed { proxy_pass http://127.0.0.1:${upstreamPort}; }
    location / { return 404; }
  }
}
`,
  );
  const nginx = ["-p", `${root}/`, "-c", config];

  await exec("nginx", [...nginx, "-t"]);
  await exec("nginx", nginx);

  return {
    appOrigin: `https://${webHostname}:${port}`,
    previewOriginBase: `https://${previewSuffix}:${port}`,
    chromiumArgs: [
      `--host-resolver-rules=MAP *.${previewSuffix} 127.0.0.1, MAP ${webHostname} 127.0.0.1, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${spkiHash}`,
      "--no-proxy-server",
    ],
    status: (url, cookie) =>
      new Promise<number>((resolve, reject) => {
        const target = new URL(url);
        const request = get(
          {
            hostname: "127.0.0.1",
            port,
            servername: target.hostname,
            path: `${target.pathname}${target.search}`,
            ca: caPem,
            headers: { host: target.host, ...(cookie && { cookie }) },
            signal: AbortSignal.timeout(5000),
          },
          (response) => {
            response.resume();
            response.once("end", () => resolve(response.statusCode ?? 0));
            response.once("error", reject);
          },
        );

        request.once("error", reject);
      }),
    stop: async () => {
      await exec("nginx", [...nginx, "-s", "stop"]);
    },
  };
}
