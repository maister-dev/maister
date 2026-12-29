import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";

async function waitForController<T>(
  event: Promise<T>,
  stage: string,
  ms: number,
): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    timeout.reject(
      new Error(
        `Darwin controller timed out after ${ms} ms waiting for ${stage}`,
      ),
    );
  }, ms);

  try {
    return await Promise.race([event, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Validate the live scope before crashing its controller and reopening the witness. */
export async function crashDarwinController<T>(
  entry: URL,
  args: string[],
  readWitness: (message: unknown) => T | Promise<T>,
): Promise<T> {
  const controller = fork(entry, args, {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(controller, "exit");
  let witness: T;
  let killed = false;

  try {
    const ready = Promise.race([
      once(controller, "message"),
      exited.then(([code, signal]) => {
        throw new Error(
          `Darwin controller exited before its witness: ${code ?? signal}`,
        );
      }),
    ]);
    const [message]: unknown[] = await waitForController(
      ready,
      "the startup witness",
      15_000,
    );

    witness = await readWitness(message);
  } finally {
    if (
      controller.pid !== undefined &&
      controller.exitCode === null &&
      controller.signalCode === null
    ) {
      killed = controller.kill("SIGKILL");
      // Cold tsx imports and native registration must not consume the exit budget.
      const result = await waitForController(
        exited,
        "exit after SIGKILL",
        5000,
      );

      assert.deepEqual(result, [null, "SIGKILL"]);
    }
  }
  assert.ok(killed, "Darwin controller exited before the simulated crash");

  return witness;
}
