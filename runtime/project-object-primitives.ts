import { exactRecord } from "./wire-primitives.ts";

export type ProjectObject = Readonly<{
  objectId: string;
  sha256: string;
  byteLength: number;
}>;

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const digest = /^[a-f0-9]{64}$/u;

function matches(v: unknown, pattern: RegExp): v is string {
  return typeof v === "string" && pattern.test(v);
}

function positive(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

export function readProjectObject(value: unknown): ProjectObject {
  const r = exactRecord(value, ["objectId", "sha256", "byteLength"]);
  if (
    !r ||
    !matches(r.objectId, uuid) ||
    !matches(r.sha256, digest) ||
    !(r.byteLength === 0 || positive(r.byteLength)) ||
    r.byteLength > 8_388_608 ||
    (r.byteLength === 0 &&
      r.sha256 !==
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  )
    throw new Error("Invalid project object");
  return { objectId: r.objectId, sha256: r.sha256, byteLength: r.byteLength };
}
