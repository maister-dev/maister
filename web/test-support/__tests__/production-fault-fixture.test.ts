import { describe, expect, it, vi } from "vitest";

vi.mock("@testcontainers/postgresql", () => ({}));
vi.mock("testcontainers", () => ({
  getContainerRuntimeClient: vi.fn(),
}));

import {
  boundedFaultLogs,
  postgresCrashPid,
} from "../production-fault-fixture";

describe("production fault fixture PostgreSQL crash PID extraction", () => {
  it("extracts the latest backend PID terminated by SIGSEGV or SIGABRT", () => {
    const logTail = [
      "2026-12-21 05:20:01.000 UTC [1] LOG:  server process (PID 1101) was terminated by signal 11: Segmentation fault",
      "*** stack smashing detected ***: terminated",
      "2026-12-21 05:24:11.219 UTC [1] LOG:  server process (PID 1205) was terminated by signal 6: Aborted",
    ].join("\n");

    expect(postgresCrashPid(logTail)).toBe("1205");
  });

  it("extracts backend PIDs for SIGILL and SIGBUS while ignoring non-core signals", () => {
    expect(
      postgresCrashPid(
        "2026-12-21 05:24:11.219 UTC [1] LOG:  server process (PID 404) was terminated by signal 4: Illegal instruction",
      ),
    ).toBe("404");
    expect(
      postgresCrashPid(
        "2026-12-21 05:24:11.219 UTC [1] LOG:  server process (PID 707) was terminated by signal 7: Bus error",
      ),
    ).toBe("707");
    expect(
      postgresCrashPid(
        [
          "2026-12-21 05:24:11.219 UTC [1] LOG:  server process (PID 909) was terminated by signal 9: Killed",
          "2026-12-21 05:24:12.000 UTC [1] LOG:  server process (PID 915) was terminated by signal 15: Terminated",
        ].join("\n"),
      ),
    ).toBeUndefined();
  });
});

describe("production fault diagnostic limits", () => {
  it("accounts for JSON escaping and keeps the newest complete characters in every tail", () => {
    const large = "\0\n🧪".repeat(16 * 1024);
    const logs = boundedFaultLogs(large + "web", large + "host", large + "pg");

    expect(Buffer.byteLength(JSON.stringify(logs))).toBeLessThan(100 * 1024);
    expect(logs.web.truncated).toBe(true);
    expect(logs.supervisor.truncated).toBe(true);
    expect(logs.postgres.truncated).toBe(true);
    expect(logs.web.tail.endsWith("web")).toBe(true);
    expect(logs.supervisor.tail.endsWith("host")).toBe(true);
    expect(logs.postgres.tail.endsWith("pg")).toBe(true);
    expect(logs.web.tail.isWellFormed()).toBe(true);
    expect(boundedFaultLogs("first", "", "").web).toEqual({
      tail: "first",
      truncated: false,
    });
  });
});
