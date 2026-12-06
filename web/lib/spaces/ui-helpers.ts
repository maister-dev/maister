import { SPACE_REFUSAL_REASONS, type SpaceRefusalReason } from "./types";

export interface SpaceClientProjectOption {
  id: string;
  slug: string;
  name: string;
}

export interface SpaceClientUserOption {
  userId: string;
  displayName: string;
}

export interface SpaceApiErrorPayload {
  code?: string;
  message?: string;
  details?: {
    reason?: string;
    currentRevision?: number;
  };
}

const REFUSAL_REASON_SET = new Set<string>(SPACE_REFUSAL_REASONS);

export function deriveSpaceSlug(name: string): string {
  const normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");

  return normalized;
}

export function resolveSpaceErrorKey(
  status: number,
  body: SpaceApiErrorPayload | null,
): string {
  const reason = body?.details?.reason;

  if (reason === "invalid_media" || reason === "payload_too_large") {
    return "errors.invalid_media";
  }

  if (typeof reason === "string" && REFUSAL_REASON_SET.has(reason)) {
    return `errors.${reason as SpaceRefusalReason}`;
  }

  switch (body?.code) {
    case "UNAUTHORIZED":
      return "errors.unauthorized";
    case "PRECONDITION":
      return "errors.notFound";
    case "CONFIG":
      return "errors.invalidInput";
    case "UNAUTHENTICATED":
      return "errors.unauthenticated";
    case "ACCOUNT_INACTIVE":
      return "errors.accountInactive";
    case "PASSWORD_CHANGE_REQUIRED":
      return "errors.passwordChangeRequired";
    case "CONFLICT":
      return "errors.stale_revision";
    default:
      break;
  }

  if (status === 401) return "errors.unauthenticated";
  if (status === 403) return "errors.unauthorized";
  if (status === 404) return "errors.notFound";
  if (status === 422) return "errors.invalidInput";

  return "errors.generic";
}

export async function readSpaceApiErrorKey(res: Response): Promise<{
  key: string;
  currentRevision?: number;
}> {
  const body = (await res
    .json()
    .catch(() => null)) as SpaceApiErrorPayload | null;

  return {
    key: resolveSpaceErrorKey(res.status, body),
    currentRevision:
      typeof body?.details?.currentRevision === "number"
        ? body.details.currentRevision
        : undefined,
  };
}
