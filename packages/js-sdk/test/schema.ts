/// <reference types="node" />
// Validates events against schema/event.schema.json, so tests check the contract itself and not
// just the SDK's TypeScript types.

import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { expect } from "vitest";
import type { AnalyticsEvent } from "../src/index.js";

const schema: unknown = JSON.parse(
  readFileSync(new URL("../../../schema/event.schema.json", import.meta.url), "utf8"),
);
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats(ajv);
const validate = ajv.compile<AnalyticsEvent>(schema as object);

export function matchesSchema(event: unknown): boolean {
  return validate(event);
}

export function expectMatchesSchema(event: unknown): void {
  expect(validate(event), ajv.errorsText(validate.errors)).toBe(true);
}
