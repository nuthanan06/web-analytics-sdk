/* Generated from schema/ by scripts/generate.mjs. Do not edit by hand. */

/**
 * A single property value. No nesting.
 *
 * This interface was referenced by `AnalyticsEvent`'s JSON-Schema
 * via the `definition` "PropertyValue".
 */
export type PropertyValue = string | number | boolean | null;
/**
 * Why an event was rejected. personal_data is the collector's safety-net check, e.g. a string value containing an email address; the tracking plan is the main protection. Senders must treat a reason they don't know like any other rejection: drop the event, and log it in debug mode.
 *
 * This interface was referenced by `CollectorContract`'s JSON-Schema
 * via the `definition` "RejectionReason".
 */
export type RejectionReason =
  "bad_envelope" | "bad_timestamp" | "personal_data" | "unknown_event" | "bad_property";

/**
 * The request body: 1 to 100 events and at most 500 KB per request (more is a 413). Each event is at most 32 KB; a bigger one is rejected on its own as bad_envelope.
 *
 * This interface was referenced by `CollectorContract`'s JSON-Schema
 * via the `definition` "Batch".
 */
export interface Batch {
  /**
   * The sender's clock at send time, so the collector can correct for clock skew: corrected timestamp = received_at - (sent_at - timestamp).
   */
  sent_at: string;
  /**
   * Events the SDK threw away because its queue was full, since the last batch it sent.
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
 * One analytics event, version 1. Every event from every app has these fields; only `properties` changes from event to event. The SDKs fill every field except `received_at`, which the collector sets on arrival. Senders send only the fields defined here. Unknown fields are allowed, not rejected: within v1, receivers ignore fields they don't know, so a newer SDK can add an optional field without its events being lost at an older collector. `properties` stays strict on its keys and value types.
 */
export interface AnalyticsEvent {
  /**
   * Made by the client. The collector uses it to drop duplicates, so retries are safe.
   */
  event_id: string;
  /**
   * object_action in the past tense, e.g. csv_exported. It needs at least one underscore, so signup is invalid on purpose: use signup_completed.
   */
  name: string;
  /**
   * Which SDK sent the event.
   */
  source: "client" | "server";
  /**
   * The app's own internal ID for the person acting, never an email. Null before identify() and for system work.
   */
  user_id: string | null;
  /**
   * One visit. Set by the browser SDK; null on server events.
   */
  session_id: string | null;
  /**
   * What was acted on, e.g. delegate.
   */
  target_type: string | null;
  /**
   * The target's ID only, never a name or email.
   */
  target_id: string | null;
  /**
   * The route the event happened on, e.g. /delegates. Never includes a query string or fragment.
   */
  page: string | null;
  /**
   * When the event happened, on the sender's clock. ISO 8601 with a time zone. Never rejected for clock skew: the collector may correct it using the batch's sent_at.
   */
  timestamp: string;
  /**
   * When the collector got the event. Set by the collector; anything a sender puts here is overwritten.
   */
  received_at?: string;
  /**
   * The envelope's version.
   */
  schema_version: 1;
  context: Context;
  properties: Properties;
}
/**
 * Facts about where the event came from, filled by the SDK.
 *
 * This interface was referenced by `AnalyticsEvent`'s JSON-Schema
 * via the `definition` "Context".
 */
export interface Context {
  /**
   * The sending SDK's version.
   */
  sdk_version: string;
  /**
   * The app's version, when the app passes one to init().
   */
  app_version?: string;
  viewport?: Viewport;
  traits?: Traits;
}
/**
 * The browser window's size in CSS pixels. Browser events only.
 *
 * This interface was referenced by `AnalyticsEvent`'s JSON-Schema
 * via the `definition` "Viewport".
 */
export interface Viewport {
  width: number;
  height: number;
}
/**
 * The short allowed list of user traits from identify(). Senders send only these; receivers ignore any others.
 *
 * This interface was referenced by `AnalyticsEvent`'s JSON-Schema
 * via the `definition` "Traits".
 */
export interface Traits {
  role?: string;
}
/**
 * The event's own data: a flat object of strings, numbers, booleans or null. The app's tracking plan says what each event may hold.
 *
 * This interface was referenced by `AnalyticsEvent`'s JSON-Schema
 * via the `definition` "Properties".
 */
export interface Properties {
  [k: string]: PropertyValue;
}
/**
 * The 200 response. Each event is judged on its own, so one bad event doesn't sink the batch. Every event in the batch is counted exactly once: accepted + duplicates + rejected.length equals the number of events sent.
 *
 * This interface was referenced by `CollectorContract`'s JSON-Schema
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
 * This interface was referenced by `CollectorContract`'s JSON-Schema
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
