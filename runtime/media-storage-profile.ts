import { createHash } from "node:crypto";

export const FILESYSTEM_MEDIA_PROFILE = "host-filesystem";
const profileName = /^[a-z][a-z0-9-]{0,47}$/;
const environmentName = /^[A-Z][A-Z0-9_]{0,127}$/;

export type MediaStorageRole = "managerRead" | "managerWrite" | "managerRetire" | "supervisorWrite";
export type MediaStorageEnvironment = Readonly<Record<string, string | undefined>>;

type CredentialRefs = Readonly<{
  accessKeyIdEnv: string;
  secretAccessKeyEnv: string;
  sessionTokenEnv?: string;
}>;

export type SharedMediaProfile = Readonly<{
  id: string;
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
  forcePathStyle: boolean;
  fingerprint: string;
  credentials: Partial<Record<MediaStorageRole, CredentialRefs>>;
}>;

const roles: readonly MediaStorageRole[] = ["managerRead", "managerWrite", "managerRetire", "supervisorWrite"];

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a media storage configuration object");
  return value as Record<string, unknown>;
}

function text(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error(`Invalid media storage configuration field ${name}`);
  return value;
}

function externalEndpoint(value: unknown, allowLocalHttp: boolean): string {
  const endpoint = new URL(text(value, /^https?:\/\/\S{1,512}$/, "endpoint"));
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/" ||
      (endpoint.protocol !== "https:" &&
        !(allowLocalHttp && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))))
    throw new Error("A media storage endpoint requires HTTPS and cannot include credentials or a path");
  return endpoint.origin;
}

export function readSharedMediaProfiles(env: MediaStorageEnvironment): ReadonlyMap<string, SharedMediaProfile> {
  if (!env.MAISTER_MEDIA_STORAGE_PROFILES) return new Map();
  let raw: unknown;
  try {
    raw = JSON.parse(env.MAISTER_MEDIA_STORAGE_PROFILES);
  } catch {
    throw new Error("MAISTER_MEDIA_STORAGE_PROFILES must be valid JSON");
  }
  const config = record(raw);
  if (config.version !== 1 || !Array.isArray(config.profiles) || config.profiles.length > 16)
    throw new Error("Expected media storage profile configuration version 1 and up to 16 profiles");

  const result = new Map<string, SharedMediaProfile>();
  for (const value of config.profiles) {
    const profile = record(value);
    const id = text(profile.id, profileName, "id");
    if (profile.backend !== "s3" || id === FILESYSTEM_MEDIA_PROFILE || result.has(id))
      throw new Error("Expected a unique S3 media storage profile ID");
    const endpoint = externalEndpoint(profile.endpoint, env.MAISTER_MEDIA_S3_ALLOW_HTTP_LOCAL === "1");
    const bucket = text(profile.bucket, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "bucket");
    const prefix = text(profile.prefix, /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/, "prefix");
    if (prefix.length > 192)
      throw new Error("Media storage prefix exceeds 192 characters");
    const region = text(profile.region, /^[a-z0-9-]{1,64}$/, "region");
    if (typeof profile.forcePathStyle !== "boolean")
      throw new Error("Media storage forcePathStyle must be a boolean");
    const forcePathStyle = profile.forcePathStyle;
    const credentials: Partial<Record<MediaStorageRole, CredentialRefs>> = {};
    const refs = record(profile.credentials);
    for (const role of roles) {
      if (!(role in refs)) continue;
      const fields = record(refs[role]);
      credentials[role] = {
        accessKeyIdEnv: text(fields.accessKeyIdEnv, environmentName, "accessKeyIdEnv"),
        secretAccessKeyEnv: text(fields.secretAccessKeyEnv, environmentName, "secretAccessKeyEnv"),
        ...(fields.sessionTokenEnv !== undefined && {
          sessionTokenEnv: text(fields.sessionTokenEnv, environmentName, "sessionTokenEnv"),
        }),
      };
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([id, endpoint, bucket, prefix, region, forcePathStyle])).digest("hex");
    result.set(id, { id, endpoint, bucket, prefix, region, forcePathStyle, fingerprint, credentials });
  }
  return result;
}

export function mediaProfileCredentials(profile: SharedMediaProfile, role: MediaStorageRole, env: MediaStorageEnvironment) {
  const refs = profile.credentials[role];
  const accessKeyId = refs && env[refs.accessKeyIdEnv];
  const secretAccessKey = refs && env[refs.secretAccessKeyEnv];
  const sessionToken = refs?.sessionTokenEnv && env[refs.sessionTokenEnv];
  if (!accessKeyId || !secretAccessKey || (refs.sessionTokenEnv && !sessionToken))
    throw new Error(`Media storage credentials unavailable for profile ${profile.id} and role ${role}`);
  return { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) };
}
