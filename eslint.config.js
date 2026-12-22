import js from "@eslint/js";
import tseslint from "typescript-eslint";
export default tseslint.config(
  { ignores: ["node_modules/**", "coverage/**", "dashboard/dist/**", "spikes/**/reference/**", "spikes/**/out/**", "state/**", "work/**"] },
  js.configs.recommended,
  tseslint.configs.recommended
);
