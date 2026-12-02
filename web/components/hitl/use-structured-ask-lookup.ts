"use client";

import type { StructuredAskLookup } from "./structured-ask-fields";

import { useCallback } from "react";
import { z } from "zod";

const optionsPage = z.strictObject({
  items: z.array(z.strictObject({ id: z.string(), label: z.string() })).max(50),
  nextCursor: z.string().nullable(),
});

export function useStructuredAskLookup(base: string): StructuredAskLookup {
  return useCallback(
    async (questionId, q, cursor, signal, selectedIds) => {
      const query = new URLSearchParams();

      if (selectedIds) {
        for (const id of selectedIds) query.append("selectedId", id);
      } else {
        query.set("q", q);
      }

      if (cursor) query.set("cursor", cursor);
      const response = await fetch(
        base + "/" + encodeURIComponent(questionId) + "?" + query,
        { signal },
      );

      if (!response.ok) throw new Error("Catalog lookup failed");

      return optionsPage.parse(await response.json());
    },
    [base],
  );
}
