"use client";

import { ErrorFallback } from "@/components/feedback/error-fallback";

export default function AgentConversationError({
  error,
  reset,
}: {
  error: Error;
  reset: () => void;
}) {
  return <ErrorFallback error={error} reset={reset} />;
}
