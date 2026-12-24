import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/", "**/generated/", "**/dist/", "**/.venv/", "**/.next/"] },
  js.configs.recommended,
  {
    files: ["packages/js-sdk/**/*.ts"],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    files: ["scripts/**/*.mjs", "schema/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", URL: "readonly" } },
  },
);
