import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";

import { onTestFinished } from "vitest";

export type PromptDriverScript =
  | "agent-prompt-owner-process.ts"
  | "agent-pause-response-process.ts"
  | "flow-permission-response-process.ts"
  | "flow-prompt-owner-process.ts"
  | "flow-orchestrator-resume-process.ts"
  | "consensus-draft-process.ts";

export type PromptDriver = Readonly<{
  child: ChildProcess;
  exited: Promise<number | null>;
  output: () => string;
}>;

/** The scenario owns the stop or crash window. Catch a driver left live on failure. */
export function forkPromptDriver(
  file: PromptDriverScript,
  args: readonly string[],
  databaseUrl: string,
): PromptDriver {
  const child = fork(path.resolve("test-support", file), args, {
    execArgv: [
      "--import",
      "tsx",
      "--import",
      path.resolve("scripts/_register-shim.mjs"),
    ],
    env: { ...process.env, DB_URL: databaseUrl },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });

  // Admission may still be awaited when spawn fails. The cleanup hook
  // observes the rejection even if the scenario never reaches its exit wait.
  void exited.catch(() => undefined);
  onTestFinished(async () => {
    const survived = child.exitCode === null && child.signalCode === null;

    if (survived) child.kill("SIGKILL");
    await exited;
    if (survived)
      throw new Error(
        `Prompt driver still running after case cleanup: ${file}`,
      );
  });
  let output = Buffer.alloc(0);
  const record = (chunk: Buffer): void => {
    output = Buffer.concat([output, chunk.subarray(-16 * 1024)]).subarray(
      -16 * 1024,
    );
  };

  child.stdout?.on("data", record);
  child.stderr?.on("data", record);

  return { child, exited, output: () => output.toString("utf8") };
}
