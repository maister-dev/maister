import { decodeMachinePublicKey } from "./execution-host-enrollment";

export type DirectHostConversion = Readonly<{
  hostKey: string;
  storeId: string;
  streamId: string;
  acknowledgedThrough: string;
  publicKey: string;
}>;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function readDirectHostConversion(input: unknown): DirectHostConversion | null {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 5 ||
    !("hostKey" in input && "storeId" in input && "streamId" in input &&
      "acknowledgedThrough" in input && "publicKey" in input)) return null;
  const { hostKey, storeId, streamId, acknowledgedThrough, publicKey } = input;
  if (typeof hostKey !== "string" || !/^[A-Za-z0-9_-]{8,64}$/u.test(hostKey) ||
    typeof storeId !== "string" || !uuid.test(storeId) ||
    typeof streamId !== "string" || !uuid.test(streamId) ||
    typeof acknowledgedThrough !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/u.test(acknowledgedThrough) ||
    BigInt(acknowledgedThrough) > 9_223_372_036_854_775_807n ||
    typeof publicKey !== "string" || !decodeMachinePublicKey(publicKey)) return null;
  return { hostKey, storeId, streamId, acknowledgedThrough, publicKey };
}
