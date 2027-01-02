# syntax=docker/dockerfile:1.7
# Build from the published archive, its checksum and signature, and a release
# verification key obtained independently of the archive.
ARG NODE_VERSION=24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9
FROM node:${NODE_VERSION} AS verified-release

ARG ARCHIVE
WORKDIR /candidate
COPY ${ARCHIVE} ${ARCHIVE}.sha256 ${ARCHIVE}.sha256.sig release-verification.pem ./
RUN ARCHIVE="${ARCHIVE}" node --input-type=module - <<'JS'
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";

const assembly = process.env.ARCHIVE;
if (!/^maister-supervisor-[A-Za-z0-9.+-]+\.tar\.gz$/.test(assembly)) {
  throw new Error("Expected a signed versioned supervisor archive");
}
const key = createPublicKey(readFileSync("release-verification.pem"));
const checksum = readFileSync(assembly + ".sha256");
if (key.asymmetricKeyType !== "ed25519" || !verify(null, checksum, key, readFileSync(assembly + ".sha256.sig"))) {
  throw new Error("The supervisor archive checksum signature is invalid");
}
const hash = createHash("sha256");
for await (const chunk of createReadStream(assembly)) hash.update(chunk);
if (checksum.toString("utf8") !== hash.digest("hex") + "  " + assembly + "\n") {
  throw new Error("The supervisor archive digest does not match its signed checksum");
}
JS
RUN mkdir /installed  && tar -xzf "${ARCHIVE}" -C /installed  && node --input-type=module -e 'import {readFileSync} from "node:fs"; const manifest = JSON.parse(readFileSync("/installed/supervisor/release-manifest.json", "utf8")); if (manifest.target !== `${process.platform}-${process.arch}`) throw new Error("Supervisor archive does not match the image platform");'

FROM node:${NODE_VERSION} AS supervisor-release
RUN apt-get update  && apt-get install -y --no-install-recommends bubblewrap ca-certificates git openssh-client procps python3 tini  && rm -rf /var/lib/apt/lists/*  && mkdir -p /var/lib/maister  && chown node:node /var/lib/maister \
    && groupadd --gid 1001 maister-workload \
    && useradd --uid 1001 --gid 1001 --no-create-home --home-dir /var/lib/maister-workload --shell /usr/sbin/nologin maister-workload \
    && install -d -m 0700 -o node -g node /var/lib/maister-connector \
    && install -d -m 0700 -o maister-workload -g maister-workload /var/lib/maister-workload \
    && install -d -m 0700 -o maister-workload -g maister-workload /var/lib/maister-workload/operational-integrity \
    && install -d -m 0755 /run/maister-supervisor
COPY --from=verified-release /installed/ /opt/maister/
ENV NODE_ENV=production MAISTER_RUNTIME_ROOT=/var/lib/maister PATH="/opt/maister/supervisor/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
WORKDIR /opt/maister/supervisor
USER node
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/node", "/opt/maister/supervisor/dist/main.js"]
