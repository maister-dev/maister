import { startDarwinIsolationProbe } from "../../scripts/isolation/darwin-launch.ts";

async function run(): Promise<void> {
  const [
    gatePath,
    fixtureRoot,
    workingDirectory,
    profilePath,
    executable,
    device,
    inode,
    size,
    changeNs,
  ] = process.argv.slice(2);

  if (
    !gatePath ||
    !fixtureRoot ||
    !workingDirectory ||
    !profilePath ||
    !executable ||
    !device ||
    !inode ||
    !size ||
    !changeNs ||
    !process.send
  )
    throw new Error(
      "The test controller requires a private fixture and an IPC parent",
    );
  const probe = await startDarwinIsolationProbe({
    gatePath,
    fixtureRoot,
    workingDirectory,
    profilePath,
    executable,
    executableIdentity: {
      path: executable,
      device: BigInt(device),
      inode: BigInt(inode),
      size: BigInt(size),
      changeNs: BigInt(changeNs),
    },
    args: ["hold"],
    mode: { kind: "developer" },
    timeoutMs: 15_000,
  });

  try {
    const output = await probe.waitForOutput(/ready [0-9]+ [0-9]+\n/u);

    process.send({
      label: probe.label,
      channelRoot: probe.channelRoot,
      output,
    });
    await probe.waitForRetirement();
  } finally {
    await probe.dispose();
  }
}

void run().catch((error: unknown) => {
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
});
