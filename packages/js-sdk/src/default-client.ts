import { createClient, type Client, type ClientConfig } from "./client.js";
import type { Properties } from "./generated/event.js";
import { warn } from "./warn.js";

let defaultClient: Client | undefined;
let warnedBeforeInit = false;

/** Set up the default client that `track()` uses. Calling it again replaces that client. */
export function init(config: ClientConfig): Client {
  defaultClient = createClient(config);
  return defaultClient;
}

/** Record an event with the default client. Before `init()`, the event is dropped with a warning. */
export function track(name: string, properties?: Properties): Promise<void> {
  if (!defaultClient) {
    if (!warnedBeforeInit) {
      warnedBeforeInit = true;
      warn("track() was called before init(), so the event was dropped.");
    }
    return Promise.resolve();
  }
  return defaultClient.track(name, properties);
}
