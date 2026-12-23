/* Generated from schema/ by scripts/generate.mjs. Do not edit by hand. */

import type { AnalyticsEvent } from "./event.js";

/**
 * Why an event was rejected. personal_data is the collector's safety-net check, e.g. a string value containing an email address; the tracking plan is the main protection. Senders must treat a reason they don't know like any other rejection: drop the event, and log it in debug mode.
 *
 * This interface was referenced by collector.schema.json
 * via the `definition` "RejectionReason".
 */
export type RejectionReason =
  "bad_envelope" | "bad_timestamp" | "personal_data" | "unknown_event" | "bad_property";

/**
 * The request body: 1 to 100 events and at most 500 KB per request (more is a 413). Each event is at most 32 KB; a bigger one is rejected on its own as bad_envelope.
 *
 * This interface was referenced by collector.schema.json
 * via the `definition` "Batch".
 */
export interface Batch {
  /**
   * The sender's clock at send time, so the collector can correct for clock skew: corrected timestamp = received_at - (sent_at - timestamp).
   */
  sent_at: string;
  /**
   * Events the SDK threw away because its queue was full, since the last batch the collector answered with a 200.
   */
  events_dropped?: number;
  /**
   * Never empty: a sender with nothing queued sends nothing. events_dropped rides on the next batch, and a full queue always has events to send.
   *
   * @minItems 1
   * @maxItems 100
   */
  events: [AnalyticsEvent, ...AnalyticsEvent[]];
}
/**
 * The 200 response. Each event is judged on its own, so one bad event doesn't sink the batch. Every event in the batch is counted exactly once: accepted + duplicates + rejected.length equals the number of events sent.
 *
 * This interface was referenced by collector.schema.json
 * via the `definition` "BatchResponse".
 */
export interface BatchResponse {
  /**
   * Events stored from this batch.
   */
  accepted: number;
  /**
   * Events skipped because their event_id was already stored.
   */
  duplicates: number;
  /**
   * Events the collector refused. Resending them can't fix them, so senders drop them.
   */
  rejected: Rejection[];
}
/**
 * This interface was referenced by collector.schema.json
 * via the `definition` "Rejection".
 */
export interface Rejection {
  /**
   * The rejected event's event_id, or null when it didn't have a usable one.
   */
  event_id: string | null;
  reason: RejectionReason;
  /**
   * A human-readable explanation, for debug logs.
   */
  detail: string;
}
