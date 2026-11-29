import "server-only";

import { cache } from "react";

/** One clock sample for the current server render. */
export const readServerClockMs = cache(() => Date.now());
