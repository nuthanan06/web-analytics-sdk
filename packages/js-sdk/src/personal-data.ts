// Removes emails from an event before it's sent, matching the collector's check
// (stub-collector/stub_collector/personal_data.py). Only the part with the email is removed; the
// rest of the event is still sent. Key names and phone numbers aren't checked, as the collector
// doesn't: rules based on them removed harmless keys like is_mobile and matched order IDs.
// user_id and target_id can't hold an email: identify() and the target check refuse one.

import { containsEmail } from "./checks.js";
import type { AnalyticsEvent } from "./generated/event.js";
import type { WarnOncePerKey } from "./warn.js";

export function removePersonalData(event: AnalyticsEvent, warnOnce: WarnOncePerKey): void {
  // Warnings name the field, never the email itself, so the console doesn't leak it either.
  const removed = (field: string, what: string) => {
    warnOnce(
      `personal-data:${field}`,
      `${field} contained an email, so ${what}. Fix it where it's set.`,
    );
  };

  for (const [key, value] of Object.entries(event.properties)) {
    if (typeof value === "string" && containsEmail(value)) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the event is ours to change
      delete event.properties[key];
      removed(`properties.${key}`, `${event.name} was sent without it`);
    }
  }

  if (event.page !== null && containsEmail(decodePath(event.page))) {
    event.page = null;
    removed("page", `${event.name} was sent with page null`);
  }

  const role = event.context.traits?.role;
  if (role !== undefined && containsEmail(role)) {
    // Role is the only trait, so without it there are no traits to send.
    delete event.context.traits;
    removed("traits.role", `${event.name} was sent without it`);
  }
}

/**
 * The path as a browser shows it, so an email written with %40 for @ is still found. A malformed
 * escape (a stray % or broken UTF-8) makes decodeURIComponent throw; then only ASCII escapes are
 * decoded, which still covers every character an email can have, %40 included.
 */
export function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path.replace(/%([0-7][0-9A-Fa-f])/g, (_escape, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  }
}
