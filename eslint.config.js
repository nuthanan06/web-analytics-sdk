import js from "@eslint/js";

export default [
  { ignores: ["**/node_modules/", "**/generated/", "**/dist/", "**/.venv/"] },
  js.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly" } },
  },
];
