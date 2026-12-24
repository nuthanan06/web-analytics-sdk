// js_error: uncaught errors and unhandled promise rejections. Each distinct error is sent once per
// page load, and at most 20 per page load, so an error in a loop can't flood the queue.

import { containsEmail, redactEmails } from "./checks.js";
import { decodePath } from "./personal-data.js";
import type { Plugin } from "./plugins.js";

export const MAX_ERRORS_PER_PAGE = 20;
const MAX_MESSAGE_LENGTH = 1024;

// Per page load, not per client, like the first page view.
const seen = new Set<string>();

export const jsErrors: Plugin = (context) => {
  const report = (message: string, source: string | null, line: number | null) => {
    const key = JSON.stringify([message, source, line]);
    if (seen.has(key) || seen.size >= MAX_ERRORS_PER_PAGE) return;
    seen.add(key);
    context.track("js_error", { message, source, line });
  };

  const onError = (event: Event) => {
    const { message, filename, lineno, error } = event as Partial<
      Record<"message" | "filename" | "lineno" | "error", unknown>
    >;
    report(
      cleanMessage(typeof message === "string" && message ? message : describe(error)),
      sourcePath(filename),
      typeof lineno === "number" && lineno > 0 ? lineno : null,
    );
  };

  const onRejection = (event: Event) => {
    report(cleanMessage(describe((event as Partial<PromiseRejectionEvent>).reason)), null, null);
  };

  // Listening only: the browser still logs the error, and the app's own handlers still run.
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
};

/** A message for whatever was thrown or rejected with. Never "[object Object]". */
function describe(thrown: unknown): string {
  if (typeof thrown === "string") return thrown;
  try {
    if (typeof thrown === "object" && thrown !== null) {
      // Anything can be assigned to an Error's message, so check it's a string.
      const { message, name } = thrown as { message?: unknown; name?: unknown };
      if (typeof message === "string" && message) return message;
      if (thrown instanceof Error && typeof name === "string" && name) return name;
    }
  } catch {
    // A getter or Proxy that throws: describe it like any other value.
  }
  return `a non-error value was thrown (${thrown === null ? "null" : typeof thrown})`;
}

/** Up to 1,024 characters, with any email replaced so it's never sent. */
function cleanMessage(message: string): string {
  // Cut before searching: the email pattern gets slow on long text and runs on the main thread.
  // The extra room means an email across the 1,024 mark is still whole when it's replaced.
  return redactEmails(message.slice(0, 4 * MAX_MESSAGE_LENGTH)).slice(0, MAX_MESSAGE_LENGTH);
}

/** The script's path, without host, query string or fragment; null if there's none or it holds an email. */
export function sourcePath(filename: unknown): string | null {
  if (typeof filename !== "string" || filename === "") return null;
  try {
    const url = new URL(filename, location.href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const path = url.pathname;
    return path.length > 1024 || containsEmail(decodePath(path)) ? null : path;
  } catch {
    return null;
  }
}
