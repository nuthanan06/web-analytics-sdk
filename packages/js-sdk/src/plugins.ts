// Plugins send events the app doesn't track itself, like page views. Each is a function that
// starts listening when called and returns a function that stops it. They only run in a browser.

import type { TrackOptions } from "./client.js";
import type { Properties } from "./generated/event.js";

/** What a plugin gets from its client. */
export interface PluginContext {
  /** Track an event on the client the plugin belongs to. Does nothing once the plugin stopped. */
  track(name: string, properties?: Properties, options?: TrackOptions): void;
  /** Warn in the console, once per message for this client. */
  warn(message: string): void;
}

/** Starts listening and returns a function that stops it. Must never throw into the app. */
export type Plugin = (context: PluginContext) => () => void;

/**
 * Start each plugin and return one function that stops them all. Without a window (server
 * rendering, tests in Node) nothing starts. A plugin that throws is skipped with a warning.
 */
export function startPlugins(plugins: readonly Plugin[], context: PluginContext): () => void {
  if (typeof window === "undefined" || plugins.length === 0) return () => undefined;
  let running = true;
  const guarded: PluginContext = {
    track(name, properties, options) {
      if (running) context.track(name, properties, options);
    },
    warn: (message) => {
      context.warn(message);
    },
  };
  const stops: (() => void)[] = [];
  for (const plugin of plugins) {
    try {
      stops.push(plugin(guarded));
    } catch (error) {
      context.warn(`an automatic event couldn't start (${errorMessage(error)}), so it's off.`);
    }
  }
  return () => {
    if (!running) return;
    running = false;
    for (const stop of stops) {
      try {
        stop();
      } catch {
        // Stopping is best effort; the plugin's track() already does nothing.
      }
    }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
