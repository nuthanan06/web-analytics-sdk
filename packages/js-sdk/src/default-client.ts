import { createClient, type Client, type ClientConfig, type TrackOptions } from "./client.js";
import type { Properties, Traits } from "./generated/event.js";
import { warn } from "./warn.js";

let defaultClient: Client | undefined;
let warnedBeforeInit = false;

/**
 * Set up the default client the other functions use, with automatic events on unless
 * `autocapture: false`. Calling it again replaces that client and stops its automatic events.
 */
export function init(config: ClientConfig): Client {
  defaultClient?.stopAutocapture();
  // Apps calling from JavaScript may pass anything; createClient() warns about a config that isn't
  // an object, so only an object gets the default. `??`, not a spread under the default, so an
  // autocapture: undefined (e.g. from a missing setting) still means on.
  const given = config as unknown;
  defaultClient = createClient(
    typeof given === "object" && given !== null
      ? { ...config, autocapture: config.autocapture ?? true }
      : config,
  );
  return defaultClient;
}

/** Say who's signed in, on the default client. See `Client.identify`. */
export function identify(userId: string, traits?: Traits): void {
  clientOrWarn("identify")?.identify(userId, traits);
}

/** Record an event with the default client. See `Client.track`. */
export function track(name: string, properties?: Properties, options?: TrackOptions): void {
  clientOrWarn("track")?.track(name, properties, options);
}

/** Send what the default client has queued. See `Client.flush`. */
export function flush(): Promise<void> {
  return clientOrWarn("flush")?.flush() ?? Promise.resolve();
}

/** On sign-out: forget the user, on the default client. See `Client.reset`. */
export function reset(): void {
  clientOrWarn("reset")?.reset();
}

/** Before init(), calls are ignored, with one warning for the first of them. */
function clientOrWarn(fn: string): Client | undefined {
  if (!defaultClient && !warnedBeforeInit) {
    warnedBeforeInit = true;
    warn(`${fn}() was called before init(), so it was ignored.`);
  }
  return defaultClient;
}
