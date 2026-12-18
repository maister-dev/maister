import "server-only";

import type { PublicCredential } from "./verify";
import type { TokenScope } from "@/types/token-scopes";

import pino from "pino";

import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { MaisterError } from "@/lib/errors";
import {
  ASSISTANT_TOKEN_MEDIA,
  PUBLIC_TOKEN_GRANTS,
} from "@/types/token-scopes";

const log = pino({
  name: "token-grants",
  level: process.env.LOG_LEVEL ?? "info",
});

export type IssuanceFormat = "assistant" | "legacy";

export function issuanceFormat(req: Request): IssuanceFormat {
  const type = req.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();

  if (
    type === ASSISTANT_TOKEN_MEDIA ||
    req.headers.has("origin") ||
    req.headers.has("sec-fetch-site")
  )
    assertInteractiveLaunchOrigin(req);
  if (type === ASSISTANT_TOKEN_MEDIA) return "assistant";
  if (type === "application/json" || !type) return "legacy";
  throw new MaisterError("CONFIG", "Unsupported token request format");
}

type Consent = {
  scopes?: readonly string[];
  humanHitl?: boolean;
  broadConsent?: boolean;
};

function refuse(actor: PublicCredential, reason: string): never {
  log.warn({ actor, reason, outcome: "refused" }, "public token grant");
  throw new MaisterError("CONFIG", reason, { details: { field: "scopes" } });
}

export function publicTokenGrants(
  actor: PublicCredential,
  format: IssuanceFormat,
  input: Consent,
): TokenScope[] {
  const allowed: readonly string[] = PUBLIC_TOKEN_GRANTS[actor];
  const scopes = input.scopes;

  if (!scopes?.length)
    refuse(
      actor,
      "Send a non-empty scopes list. Omission no longer grants full access.",
    );
  if (format === "assistant" && scopes.length !== new Set(scopes).size)
    refuse(actor, "Each requested scope must be unique");
  if (format === "legacy" && input.broadConsent !== undefined)
    refuse(actor, "Use the assistant token media type for broadConsent");
  if (actor !== "P" && input.humanHitl !== undefined)
    refuse(actor, "Human consent requires a personal account");
  if (
    scopes.some(
      (scope) =>
        !(format === "legacy" && scope === "*") && !allowed.includes(scope),
    )
  )
    refuse(actor, "Scope unavailable for this credential class");

  const grants = [...scopes] as TokenScope[];

  if (input.broadConsent) grants.push("*");
  if (input.humanHitl) grants.push("hitl:respond:human");
  log.info(
    {
      actor,
      format,
      broadConsent: grants.includes("*"),
      humanHitl: !!input.humanHitl,
      count: grants.length,
      outcome: "validated",
    },
    "public token grant",
  );

  return grants;
}

export function replacementScopes(
  actor: PublicCredential,
  format: IssuanceFormat,
  patch: Consent,
  stored: readonly string[],
): readonly string[] | undefined {
  if (patch.scopes !== undefined)
    return publicTokenGrants(actor, format, {
      scopes: patch.scopes,
      broadConsent: patch.broadConsent,
    });
  if (patch.broadConsent === undefined) return undefined;
  if (format !== "assistant")
    refuse(actor, "Use the assistant token media type for broadConsent");

  const named = stored.filter((s) => s !== "*" && s !== "hitl:respond:human");

  if (!named.length && !patch.broadConsent)
    refuse(actor, "Select named scopes before removing broad access");

  return patch.broadConsent ? [...named, "*"] : named;
}
