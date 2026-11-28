import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["drizzle/**", "coverage/**"]),
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    name: "syncboard/db-scripts-run-in-node",
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: { console: "readonly", process: "readonly", URL: "readonly" },
    },
  },
]);
