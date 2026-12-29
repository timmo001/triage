import recommendedEffect from "@timmo001/oxlint-rules/configs/recommended-effect";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [recommendedEffect],
  options: {
    typeAware: true,
    typeCheck: true,
    maxWarnings: 0,
  },
  ignorePatterns: [
    ".agents/**",
    ".claude/skills/**",
    ".opencode/**",
    "dist/**",
    "docs/**",
    "web/src/theme/*.generated.js",
  ],
});
