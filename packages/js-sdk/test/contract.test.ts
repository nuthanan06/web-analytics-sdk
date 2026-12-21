import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, SDK_VERSION, type AnalyticsEvent } from "../src/index.js";

describe("contract types", () => {
  it("describe a valid browser event", () => {
    const event: AnalyticsEvent = {
      event_id: "6f1c2a8e-3b7d-4c55-9a8e-2d1f0b3c4e5a",
      name: "csv_exported",
      source: "client",
      user_id: "u_123",
      session_id: "0b4f6b9e-1c55-4a8e-8c1e-6f3d2a9b7c10",
      target_type: "delegate",
      target_id: "d_456",
      page: "/delegates",
      timestamp: "2026-12-22T14:02:11.120Z",
      schema_version: SCHEMA_VERSION,
      context: { sdk_version: SDK_VERSION, viewport: { width: 1440, height: 900 } },
      properties: { row_count: 42, filtered: true, note: null },
    };
    expect(event.schema_version).toBe(1);
  });
});
