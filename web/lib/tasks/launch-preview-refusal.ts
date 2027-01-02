import "server-only";

import { isMaisterError } from "@/lib/errors";

export type AssignedPreviewRefusal = "delivery_policy_inconsistent" | "target_ineligible";

/** Only known settings failures permit discovery without a fresh launch token.
 * Authorization, storage and unrelated preview failures must stay visible. */
export function agentSettingsPreviewRefusal(
  error: unknown,
): Readonly<{ reason: string; refusal: AssignedPreviewRefusal }> | null {
  if (!isMaisterError(error) || (error.code !== "PRECONDITION" && error.code !== "CONFIG")) return null;
  const reason = error.details?.reason;

  switch (reason) {
    case "delivery_policy_inconsistent":
    case "delivery_policy_restricted":
      return { reason, refusal: "delivery_policy_inconsistent" };
    case "required_mcp_binding_missing":
    case "tool_authority_exceeds_ceiling":
    case "invalid_selected_skill_pins":
    case "selected_skill_collision":
    case "selected_skill_missing":
    case "selected_skill_pin_drift":
    case "selected_skill_setup_incomplete":
    case "selected_skill_unsafe_content":
    case "selected_skill_untrusted":
      return { reason, refusal: "target_ineligible" };
    default:
      return null;
  }
}
