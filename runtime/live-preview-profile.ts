export const LIVE_PREVIEW_MINUTE = 60_000;
export const LIVE_PREVIEW_MAX_DURATION_MS = 2 * 60 * LIVE_PREVIEW_MINUTE;
export const LIVE_PREVIEW_MAX_REQUEST_BYTES = 1024 * 1024;
export const LIVE_PREVIEW_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const LIVE_PREVIEW_LABEL = "io.maister.live-preview";

export type LivePreviewProfile = Readonly<{
  image: string;
  executable: string;
  args: readonly string[];
  environment: Readonly<Record<string, string>>;
  port: number;
  readinessPath: string;
  cpuMillis: number;
  memoryMiB: number;
  processes: number;
  idleMs: number;
  durationMs: number;
}>;

export type LivePreviewContainer = Readonly<{
  leaseId: string;
  containerId: string;
  state: "starting" | "ready" | "stopped";
}>;

export function isLivePreviewProfile(value: unknown): value is LivePreviewProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const profile = value as Record<string, unknown>;
  const keys = ["image", "executable", "args", "environment", "port", "readinessPath",
    "cpuMillis", "memoryMiB", "processes", "idleMs", "durationMs"];
  if (Object.keys(profile).length !== keys.length || !keys.every((key) => Object.hasOwn(profile, key))) return false;
  const number = (key: string, lower: number, upper: number) => {
    const cap = profile[key];
    return typeof cap === "number" && Number.isSafeInteger(cap) && cap >= lower && cap <= upper;
  };
  const text = (input: unknown, limit: number): input is string =>
    typeof input === "string" && input.length <= limit && !/[\u0000-\u001f\u007f]/u.test(input);
  if (!text(profile.image, 256) || !/^[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}$/u.test(profile.image) ||
      !text(profile.executable, 240) || !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/u.test(profile.executable) ||
      !Array.isArray(profile.args) || profile.args.length > 24 || !profile.args.every((arg: unknown) => text(arg, 512)) ||
      !profile.environment || typeof profile.environment !== "object" || Array.isArray(profile.environment) ||
      !text(profile.readinessPath, 512) || !isLivePreviewPath(profile.readinessPath) ||
      !number("port", 1024, 65535) || !number("cpuMillis", 100, 2000) ||
      !number("memoryMiB", 64, 1024) || !number("processes", 4, 128) ||
      !number("idleMs", LIVE_PREVIEW_MINUTE, 30 * LIVE_PREVIEW_MINUTE) ||
      !number("durationMs", LIVE_PREVIEW_MINUTE, LIVE_PREVIEW_MAX_DURATION_MS) ||
      Number(profile.idleMs) > Number(profile.durationMs)) return false;
  const environment = Object.entries(profile.environment);
  return environment.length <= 16 && environment.every(([key, setting]) =>
    /^[A-Z][A-Z0-9_]{0,63}$/u.test(key) && !["HOST", "PORT"].includes(key) && text(setting, 1024),
  );
}

/** Only proxy a relative browser request. Its origin comes from the registered service. */
export function isLivePreviewPath(path: string): boolean {
  if (path.length > 4096 || !path.startsWith("/") || path.startsWith("//") || /[\x00-\x20\x7f\\#]/u.test(path))
    return false;
  const route = path.split("?")[0];
  return route.split("/").every((segment) => {
    try {
      const decoded = decodeURIComponent(segment);
      return decoded !== "." && decoded !== ".." && !/[\x00-\x1f\x7f/\\%]/u.test(decoded);
    } catch {
      return false;
    }
  });
}
