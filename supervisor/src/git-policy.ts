export const gitPolicy = [
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "protocol.ssh.allow=always",
  "-c",
  "fetch.fsckObjects=true",
  "-c",
  "maintenance.auto=false",
];
