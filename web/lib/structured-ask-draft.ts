"use client";

export const STRUCTURED_ASK_DRAFT_PREFIX = "maister.structured-ask.draft.v1.";
export const STRUCTURED_ASK_DRAFT_EVENT = "maister.structured-ask.draft";

/** Sign-out removes question drafts from this browser origin. */
export function clearStructuredAskDrafts(): void {
  try {
    const draftKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key): key is string => key?.startsWith(STRUCTURED_ASK_DRAFT_PREFIX) === true);
    for (const key of draftKeys) localStorage.removeItem(key);
    if (draftKeys.length) window.dispatchEvent(new Event(STRUCTURED_ASK_DRAFT_EVENT));
  } catch {
    // Disabled storage cannot contain a draft accessible to this origin.
  }
}
