// Compiles the contract with Ajv in strict mode and checks sample events against it.
// Run with `npm run test:schema`.

import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const load = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const eventSchema = load("./event.schema.json");
const collectorSchema = load("./collector.schema.json");

// strict: unknown keywords, ambiguous types and the like are errors, not warnings.
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats(ajv); // without this, uuid and date-time aren't checked
ajv.addSchema(eventSchema);
ajv.addSchema(collectorSchema);

const base = "https://github.com/nuthanan06/web-analytics-sdk/schema/";
const validateEvent = ajv.getSchema(`${base}event.schema.json`);
const validateBatch = ajv.getSchema(`${base}collector.schema.json#/$defs/Batch`);
const validateResponse = ajv.getSchema(`${base}collector.schema.json#/$defs/BatchResponse`);

const event = (overrides = {}) => ({
  event_id: "6f1c2a8e-3b7d-4c55-9a8e-2d1f0b3c4e5a",
  name: "csv_exported",
  source: "client",
  user_id: "u_123",
  session_id: "0b4f6b9e-1c55-4a8e-8c1e-6f3d2a9b7c10",
  target_type: "delegate",
  target_id: "d_456",
  page: "/delegates",
  timestamp: "2026-12-22T14:02:11.120Z",
  schema_version: 1,
  context: {
    sdk_version: "0.0.0",
    viewport: { width: 1440, height: 900 },
    traits: { role: "admin" },
  },
  properties: { row_count: 42, format: "csv", filtered: true, note: null },
  ...overrides,
});

const batch = (events, overrides = {}) => ({
  sent_at: "2026-12-22T14:02:15Z",
  events_dropped: 0,
  events,
  ...overrides,
});

const assertValid = (validate, data) => assert.ok(validate(data), ajv.errorsText(validate.errors));
const assertInvalid = (validate, data) => assert.equal(validate(data), false);

describe("valid events", () => {
  it("a browser event", () => assertValid(validateEvent, event()));

  it("a server event with nulls", () =>
    assertValid(
      validateEvent,
      event({
        source: "server",
        user_id: null,
        session_id: null,
        target_type: null,
        target_id: null,
        page: null,
        context: { sdk_version: "0.0.0" },
        properties: {},
      }),
    ));
});

describe("forward compatibility: unknown fields are accepted within v1", () => {
  it("on the event", () => assertValid(validateEvent, event({ locale: "en-CA" })));
  it("in context", () =>
    assertValid(validateEvent, event({ context: { sdk_version: "1.1.0", screen_dpi: 2 } })));
  it("in traits", () =>
    assertValid(
      validateEvent,
      event({ context: { sdk_version: "1.1.0", traits: { role: "admin", team: "ops" } } }),
    ));
  it("on the batch and its events", () =>
    assertValid(validateBatch, batch([event({ locale: "en-CA" })], { compression: "none" })));
  it("on the response", () =>
    assertValid(validateResponse, { accepted: 1, duplicates: 0, rejected: [], warnings: [] }));
});

describe("invalid events", () => {
  const cases = {
    "missing event_id": () => {
      const e = event();
      delete e.event_id;
      return e;
    },
    "event_id that isn't a uuid": () => event({ event_id: "evt_1" }),
    "name without an underscore": () => event({ name: "signup" }),
    "name not snake_case": () => event({ name: "CsvExported" }),
    "unknown source": () => event({ source: "mobile" }),
    "page with a query string": () => event({ page: "/delegates?q=smith" }),
    "timestamp without a time zone": () => event({ timestamp: "2026-12-22T14:02:11" }),
    "unix-number timestamp": () => event({ timestamp: 1797948131 }),
    "future schema version": () => event({ schema_version: 2 }),
    "nested property": () => event({ properties: { filters: { status: "paid" } } }),
    "array property": () => event({ properties: { ids: [1, 2] } }),
    "property key not snake_case": () => event({ properties: { RowCount: 1 } }),
    "property string over 1024 characters": () => event({ properties: { note: "x".repeat(1025) } }),
  };
  for (const [name, make] of Object.entries(cases)) {
    it(name, () => assertInvalid(validateEvent, make()));
  }

  it("an empty batch", () => assertInvalid(validateBatch, batch([])));
  it("a batch over 100 events", () =>
    assertInvalid(validateBatch, batch(Array.from({ length: 101 }, () => event()))));
  it("a response with an unknown rejection shape", () =>
    assertInvalid(validateResponse, {
      accepted: 0,
      duplicates: 0,
      rejected: [{ reason: "nope" }],
    }));
});
