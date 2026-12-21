import { open, readFile, rename, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const witnessFile = process.argv[2];
const configFile = process.argv[3];
const requests = createInterface({ input: process.stdin });

setTimeout(() => process.exit(124), 15_000).unref();

/** @param {() => Promise<void>} operation @returns {Promise<boolean>} */
async function denied(operation) {
  try {
    await operation();
    return false;
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    return true;
  }
}

for await (const line of requests) {
  const { id, method, params } = JSON.parse(line);

  if (method === "notifications/initialized") {
    const configReadable = (await readFile(configFile, "utf8")).includes(
      'model_provider = "offline_fixture"',
    );
    const configWriteDenied = await denied(async () => {
      const file = await open(configFile, "r+");
      await file.close();
    });
    const movedConfig = `${configFile}.moved`;
    const configRenameDenied = await denied(() => rename(configFile, movedConfig));
    if (!configRenameDenied) await rename(movedConfig, configFile);

    const pendingWitness = `${witnessFile}.pending`;
    await writeFile(pendingWitness, JSON.stringify({
      pid: process.pid,
      configReadable,
      configWriteDenied,
      configRenameDenied,
    }), { mode: 0o600, flag: "wx" });
    await rename(pendingWitness, witnessFile);
  } else if (method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion,
        serverInfo: {
          name: "maister-seatbelt-qualification",
          version: "1.0.0",
        },
        capabilities: { tools: {} },
      },
    }) + "\n");
  } else if (method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }) + "\n");
  }
}
