import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { generateEnrollmentKey } from "../enrollment";
import { readConnectorState, saveConnectorState } from "../state";

it("IT-HBA-07 retains a protected pending browser identity across reads and prevents malformed replacement", {
  skip:process.platform==="win32",
}, async () => {
  const directory = await mkdtemp(join(tmpdir(),"maister-browser-state-"));
  const path = join(directory,"state.json");
  const state = {
    version:1, slots:1, paused:false,
    enrollment:{
      kind:"browser",origin:"https://fixture.example.test",instanceId:randomUUID(),attemptId:randomUUID(),
      hostKey:"fixture-host",storeId:randomUUID(),...generateEnrollmentKey(),
      browser:{ discoveryAt:new Date().toISOString(),policyRevision:"1",protocolVersion:1,
        label:"Fixture computer",platform:"darwin",arch:"arm64",
        presentation:{mode:"manual",previousLaunchGeneration:null},cancelRequested:true },
    },
  } as const;
  try {
    await saveConnectorState(directory,state);
    const first = await readFile(path,"utf8");
    expect(first.includes("invitationDigest")).toBe(false);
    expect(first.includes("userCode")).toBe(false);
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(4096);
    expect((await stat(path)).mode&0o077).toBe(0);
    const resumed = await readConnectorState(directory);
    expect(resumed.enrollment?.attemptId).toBe(state.enrollment.attemptId);
    expect(resumed.enrollment?.privateKey === state.enrollment.privateKey).toBe(true);
    expect(await readFile(path,"utf8")).toBe(first);

    await expect(saveConnectorState(directory,{
      ...state,enrollment:{...state.enrollment,browser:undefined},
    })).rejects.toThrow("invalid connector state");
    expect(await readFile(path,"utf8")).toBe(first);
    await writeFile(path," ".repeat(4097));
    await expect(readConnectorState(directory)).rejects.toThrow("owner-only regular file");
    expect((await stat(path)).size).toBe(4097);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
