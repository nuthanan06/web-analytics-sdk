// Checks init() and createClient() settings at runtime. They usually come from environment
// variables, which can be missing or mangled however the TypeScript types say otherwise.

import { isStringOfLength } from "./checks.js";
import type { Transport } from "./transport.js";
import { warn, warnOncePerPage } from "./warn.js";

/** Settings after checking: everything the client needs, with defaults filled in. */
export interface CheckedConfig {
  /** Where batches go: `{endpoint}/v1/batch`. */
  batchUrl: string;
  writeKey: string;
  transport: Transport | undefined;
  debug: boolean;
  appVersion: string | undefined;
  autocapture: boolean;
}

const ENDPOINT_HINT =
  "in Next.js, NEXT_PUBLIC_ANALYTICS_ENDPOINT; in Vite, VITE_ANALYTICS_ENDPOINT";
const WRITE_KEY_HINT =
  "in Next.js, NEXT_PUBLIC_ANALYTICS_WRITE_KEY; in Vite, VITE_ANALYTICS_WRITE_KEY";

/**
 * The checked settings, or undefined when analytics can't work with them. Problems that turn
 * analytics off are listed in one warning; smaller ones (debug, appVersion) warn and fall back.
 */
export function checkConfig(config: unknown): CheckedConfig | undefined {
  if (typeof config !== "object" || config === null) {
    warnOncePerPage("init() needs { endpoint, writeKey }, so analytics is turned off.");
    return undefined;
  }
  const { endpoint, writeKey, transport, debug, appVersion, autocapture } = config as Record<
    string,
    unknown
  >;

  const batchUrl = toBatchUrl(endpoint);
  const problems = [
    typeof batchUrl === "object" ? batchUrl.problem : undefined,
    writeKeyProblem(writeKey),
    transport === undefined || hasSend(transport) ? undefined : "transport has no send() function",
  ].filter((problem) => problem !== undefined);
  if (problems.length > 0 || typeof batchUrl !== "string") {
    warnOncePerPage(`${problems.join("; ")}. Analytics is turned off.`);
    return undefined;
  }

  return {
    batchUrl,
    writeKey: writeKey as string,
    transport: transport as Transport | undefined,
    debug: checkedDebug(debug),
    appVersion: checkedAppVersion(appVersion),
    autocapture: checkedAutocapture(autocapture),
  };
}

function toBatchUrl(endpoint: unknown): string | { problem: string } {
  if (isMissing(endpoint)) return { problem: `endpoint is missing (${ENDPOINT_HINT})` };
  const url = typeof endpoint === "string" ? parseUrl(endpoint) : undefined;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return {
      problem: `endpoint must be an http(s) URL like https://collector.example.com, not ${JSON.stringify(endpoint)}`,
    };
  }
  if (url.search || url.hash) {
    return {
      problem: "endpoint can't have a query string or fragment, because /v1/batch is added to it",
    };
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/v1/batch`;
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function writeKeyProblem(writeKey: unknown): string | undefined {
  if (isMissing(writeKey)) return `writeKey is missing (${WRITE_KEY_HINT})`;
  // A header can't carry spaces or line breaks; a copied key often ends in a newline.
  if (typeof writeKey !== "string" || !/^[\x21-\x7e]+$/.test(writeKey)) {
    return "writeKey has spaces, line breaks or other characters a header can't carry";
  }
  return undefined;
}

/**
 * Missing, including the ways an unset environment variable shows up: undefined, an empty
 * string, or the text "undefined" when it went through a template string.
 */
function isMissing(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && ["", "undefined", "null"].includes(value.trim()))
  );
}

function hasSend(transport: unknown): boolean {
  return (
    typeof transport === "object" &&
    transport !== null &&
    typeof (transport as { send?: unknown }).send === "function"
  );
}

function checkedDebug(debug: unknown): boolean {
  if (debug === undefined || typeof debug === "boolean") return debug ?? false;
  warn("debug must be true or false, so it's off.");
  return false;
}

function checkedAutocapture(autocapture: unknown): boolean {
  if (autocapture === undefined || typeof autocapture === "boolean") return autocapture ?? false;
  warn("autocapture must be true or false, so it's off.");
  return false;
}

function checkedAppVersion(appVersion: unknown): string | undefined {
  if (appVersion === undefined) return undefined;
  if (isStringOfLength(appVersion, 1, 64)) return appVersion;
  warn("appVersion must be 1 to 64 characters, so events are sent without it.");
  return undefined;
}
