import { cycleGuard } from "./supervisor/eslint.config.mjs";

export default [{ files: ["runtime/**/*.{ts,mjs}"], ...cycleGuard }];
