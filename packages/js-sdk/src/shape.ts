// Checks the name and properties passed to track() against schema/event.schema.json, so the SDK
// never sends an event the collector would reject. A bad target doesn't drop the event: the client
// sends it without one (checkedTarget in client.ts). Everything else in the envelope is filled by
// the SDK and is valid by construction. test/shape.test.ts checks these rules against the schema itself.

const EVENT_NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const SNAKE_CASE = /^[a-z][a-z0-9_]*$/;
const MAX_PROPERTIES = 64;

/** Why a track() call can't become a valid event, or undefined if it can. */
export function trackProblem(name: unknown, properties: unknown): string | undefined {
  if (typeof name !== "string" || name.length > 64 || !EVENT_NAME.test(name)) {
    return `the name ${JSON.stringify(name)} isn't object_action in snake_case (e.g. csv_exported), up to 64 characters`;
  }
  return propertiesProblem(properties);
}

function propertiesProblem(properties: unknown): string | undefined {
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    return "properties must be a plain object";
  }
  // Keys set to undefined are left out of the event, as JSON would leave them out.
  const entries = Object.entries(properties).filter(([, value]) => value !== undefined);
  if (entries.length > MAX_PROPERTIES)
    return `properties can have at most ${String(MAX_PROPERTIES)} keys`;
  for (const [key, value] of entries) {
    if (key.length > 64 || !SNAKE_CASE.test(key)) {
      return `the property key ${JSON.stringify(key)} isn't snake_case, up to 64 characters`;
    }
    const valueProblem = propertyValueProblem(value);
    if (valueProblem) return `properties.${key} ${valueProblem}`;
  }
  return undefined;
}

function propertyValueProblem(value: unknown): string | undefined {
  if (value === null || typeof value === "boolean") return undefined;
  // NaN and Infinity aren't JSON numbers: JSON.stringify would quietly turn them into null.
  if (typeof value === "number")
    return Number.isFinite(value) ? undefined : "must be a finite number";
  if (typeof value === "string")
    return value.length <= 1024 ? undefined : "is over 1024 characters";
  return "must be a string, number, boolean or null; nested objects and arrays aren't allowed";
}
