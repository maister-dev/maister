// The registration API and the localized UI use the same closed set of reasons.
export const registrationRefusals = {
  invalid_project_request: { status: 400, message: "invalidRequest" },
  session_required: { status: 401, message: "signIn" },
  interactive_origin_required: { status: 403, message: "origin" },
  registration_forbidden: { status: 403, message: "forbidden" },
  password_change_required: { status: 403, message: "passwordChange" },
  account_inactive: { status: 403, message: "inactive" },
  source_access_revoked: { status: 403, message: "revokedSource" },
  registration_consent_required: { status: 403, message: "needConsent" },
  source_not_visible: { status: 404, message: "hidden" },
  registration_preview_stale: { status: 409, message: "stale" },
  registration_intent_expired: { status: 409, message: "expired" },
  idempotency_payload_mismatch: { status: 409, message: "mismatch" },
  non_run_operation_conflict: { status: 409, message: "collision" },
  json_body_too_large: { status: 413, message: "requestLimit" },
  source_limit_exceeded: { status: 413, message: "sourceLimit" },
  source_locator_unapproved: { status: 422, message: "badSource" },
  source_manifest_invalid: { status: 422, message: "badManifest" },
  project_operation_busy: { status: 429, message: "busy" },
  source_unavailable: { status: 503, message: "unavailable" },
  effect_unconfirmed: { status: 503, message: "unconfirmed" },
} as const;

export type RegistrationReason = keyof typeof registrationRefusals;

export function isRegistrationReason(value: unknown): value is RegistrationReason {
  return typeof value === "string" && Object.hasOwn(registrationRefusals, value);
}
