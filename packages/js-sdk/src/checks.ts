// Small checks shared by the client. The limits mirror schema/event.schema.json.

/** The same email pattern the collector uses: found anywhere in the string. */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

export function containsEmail(value: string): boolean {
  return EMAIL.test(value);
}

/** A string of `min` to `max` characters. */
export function isStringOfLength(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}
