// Generates types for every package from schema/, the single source of truth.
//
//   TypeScript types  -> packages/js-sdk/src/generated/
//   TypedDicts        -> packages/py-sdk/src/web_analytics/_generated/  (no runtime dependency)
//   Pydantic models   -> stub-collector/stub_collector/generated/      (validation)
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

// One file per schema, like the Python output: event.ts holds AnalyticsEvent and its parts,
// collector.ts holds the batch types and imports the event types it uses.
const eventTs = await compileFromFile(join(schemaDir, "event.schema.json"), tsOptions);
writeFileSync(join(tsOut, "event.ts"), eventTs);

// json2ts can't leave out a $ref'd schema's types and import them instead, so compile the
// collector schema whole and keep only the declarations event.ts doesn't already have.
const collectorTs = await compileFromFile(join(schemaDir, "collector.schema.json"), tsOptions);
const declaredName = (block) => /^export (?:type|interface) (\w+)/m.exec(block)?.[1];
const eventNames = new Set(
  eventTs
    .split(/^(?=\/\*\*$)/m)
    .map(declaredName)
    .filter(Boolean),
);
const [, ...blocks] = collectorTs.split(/^(?=\/\*\*$)/m); // [0] is the banner
const kept = blocks.filter((block) => {
  const name = declaredName(block);
  if (!name || block.match(/^export /gm)?.length !== 1)
    throw new Error("generate: expected one documented declaration per block; update the splitter");
  // The collector file is only a home for $defs; json2ts also makes an empty root type for it.
  return !eventNames.has(name) && name !== "CollectorContract";
});
const body = kept.join("").replaceAll("`CollectorContract`'s JSON-Schema", "collector.schema.json");
const used = [...eventNames].filter((name) => new RegExp(`\\b${name}\\b`).test(body)).sort();
writeFileSync(
  join(tsOut, "collector.ts"),
  `/* ${banner} */\n\nimport type { ${used.join(", ")} } from "./event.js";\n\n${body}`,
);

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
codegen(join(root, "stub-collector/stub_collector/generated"), [
  "--output-model-type",
  "pydantic_v2.BaseModel",
  // Receivers ignore fields they don't know within v1 (see event.schema.json). Explicit, so
  // the collector stays lenient even if a schema object is ever closed again.
  "--extra-fields",
  "ignore",
  "--use-annotated",
  "--field-constraints",
  "--output-datetime-class",
  "AwareDatetime",
]);

rmSync(pySchemaDir, { recursive: true, force: true });
console.log("Generated types from schema/.");
