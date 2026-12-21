/* Generated from schema/ by scripts/generate.mjs. Do not edit by hand. */

/**
 * A single property value. No nesting.
 *
 * This interface was referenced by `AnalyticsEvent`'s JSON-Schema
 * via the `definition` "PropertyValue".
 */
export type PropertyValue = string | number | boolean | null;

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
