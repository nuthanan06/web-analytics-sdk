// Small checks shared by the client. The limits mirror schema/event.schema.json.

/** The same email pattern the collector uses: found anywhere in the string. */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

export function containsEmail(value: string): boolean {
  return EMAIL.test(value);
}

/** The string with every email in it replaced by [email]. */
export function redactEmails(value: string): string {
  return value.replace(new RegExp(EMAIL.source, "g"), "[email]");
}

/** A string of `min` to `max` characters. */
export function isStringOfLength(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

/**
 * The string with any half emoji (an unpaired UTF-16 surrogate, left by cutting text short)
 * replaced with U+FFFD. Whole emoji are left alone. The collector can't parse half of one and
 * would answer 400 for the whole batch.
 */
export function wellFormed(value: string): string {
  return value.replace(/\p{Surrogate}/gu, "\uFFFD");
}
