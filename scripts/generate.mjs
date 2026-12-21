// Generates types for every package from schema/, the single source of truth.
//
//   TypeScript types  -> packages/js-sdk/src/generated/
//   TypedDicts        -> packages/py-sdk/src/web_analytics/_generated/  (no runtime dependency)
//
// Run `npm run generate` after changing schema/. CI runs it and fails if the output changed.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFromFile } from "json-schema-to-typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaDir = join(root, "schema");
const banner = "Generated from schema/ by scripts/generate.mjs. Do not edit by hand.";

// ── TypeScript ────────────────────────────────────────────────────────────────

const tsOut = join(root, "packages/js-sdk/src/generated");
rmSync(tsOut, { recursive: true, force: true });
mkdirSync(tsOut, { recursive: true });

const tsOptions = {
  cwd: schemaDir,
  bannerComment: `/* ${banner} */`,
  additionalProperties: false,
  unreachableDefinitions: true,
  style: { printWidth: 100, semi: true, singleQuote: false },
};

// One file: the contract schema pulls in the envelope through its $ref, so every type lands here.
// The contract file is only a home for $defs, so drop the empty root type json2ts makes for it.
const contractTs = await compileFromFile(join(schemaDir, "collector.schema.json"), tsOptions);
const rootType =
  /\/\*\*\n \* Collector contract v1[^\n]*\n \*\/\nexport interface CollectorContract \{\n {2}\[k: string\]: unknown;\n\}\n/;
if (!rootType.test(contractTs))
  throw new Error("generate: CollectorContract root type not found; update the regex");
writeFileSync(join(tsOut, "contract.ts"), contractTs.replace(rootType, ""));

// ── Python ────────────────────────────────────────────────────────────────────

// Only the *.schema.json files are schemas (schema/ also holds docs and tests), so the Python
// generator gets a folder holding just those.
const pySchemaDir = mkdtempSync(join(tmpdir(), "wa-schema-"));
for (const file of readdirSync(schemaDir).filter((f) => f.endsWith(".schema.json"))) {
  copyFileSync(join(schemaDir, file), join(pySchemaDir, file));
}

const codegen = (outDir, modelArgs) => {
  rmSync(outDir, { recursive: true, force: true });
  execFileSync(
    "uvx",
    [
      "--python",
      "3.12",
      "--from",
      "datamodel-code-generator==0.92.0",
      // Pinned so the output (and CI's up-to-date check) doesn't change with formatter releases.
      "--with",
      "black==26.10.1",
      "--with",
      "isort==8.0.1",
      "datamodel-codegen",
      "--input",
      pySchemaDir,
      "--input-file-type",
      "jsonschema",
      "--output",
      outDir,
      "--target-python-version",
      "3.11",
      "--use-standard-collections",
      "--use-union-operator",
      "--enum-field-as-literal",
      "all",
      "--use-schema-description",
      "--use-field-description",
      "--disable-timestamp",
      "--custom-file-header",
      `# ${banner}`,
      ...modelArgs,
    ],
    { cwd: root, stdio: ["ignore", "inherit", "pipe"] },
  );
};

codegen(join(root, "packages/py-sdk/src/web_analytics/_generated"), [
  "--output-model-type",
  "typing.TypedDict",
]);

rmSync(pySchemaDir, { recursive: true, force: true });
console.log("Generated types from schema/.");
