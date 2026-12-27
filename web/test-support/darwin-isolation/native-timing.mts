// The Intel runner crosses the Colima boundary for each database round trip.
// Keep preparation, state observation and the complete scenario independently bounded.
export const NATIVE_PREPARATION_MS = 90_000;
export const NATIVE_TRANSITION_MS = 60_000;
export const NATIVE_CASE_MS = 240_000;
