"use client";

import { useTranslations } from "next-intl";

/** Display known evidence codes in the viewer's language. Keep external source labels literal. */
export function EvidenceLabel({ token }: { token: string }): string {
  const t = useTranslations("agentActivity.conversation.evidence");

  return /^[a-z][a-z0-9_]+$/u.test(token) && t.has(token) ? t(token) : token;
}
