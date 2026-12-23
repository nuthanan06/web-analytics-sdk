// Keeps a copy of the queue in localStorage, so events that couldn't be sent before the page
// closed are sent by the next page load. Storage is only ever a backup: if it's missing, full or
// corrupted, the SDK carries on in memory and never throws.

import { v4 as uuid } from "uuid";
import type { AnalyticsEvent } from "./generated/event.js";
import type { QueueSnapshot } from "./queue.js";
import type { WarnOncePerKey } from "./warn.js";

/** The queue is saved at most this often while it changes. */
export const SAVE_INTERVAL_MS = 1000;
const PREFIX = "web-analytics-sdk:queue:";

export interface QueueStore {
  /** The key this client saves under: its own, so tabs never overwrite each other. */
  readonly key: string;
  /** Save the queue soon: at once if the last save was over a second ago, else a second after it. */
  save(snapshot: () => QueueSnapshot): void;
  /** Save the queue now, e.g. when the page is closing. */
  saveNow(snapshot: QueueSnapshot): void;
  /** Read, and remove from storage, what earlier page loads left for this collector. */
  takeOver(): QueueSnapshot;
}

/** What's saved under each key. */
interface Saved {
  url: string;
  writeKey: string;
  dropped: number;
  events: AnalyticsEvent[];
}

/**
 * A store for one client. Keys name the write key and batch URL, so events are only ever taken
 * over by a client sending to the same collector with the same key, and end in an ID of their own.
 */
export function createQueueStore(
  url: string,
  writeKey: string,
  warnOnce: WarnOncePerKey,
): QueueStore {
  const collectorPrefix = `${PREFIX}${writeKey}@${url}#`;
  const key = `${collectorPrefix}${uuid()}`;
  let lastSave = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: (() => QueueSnapshot) | undefined;

  function write(snapshot: QueueSnapshot): void {
    lastSave = Date.now();
    const storage = localStorageOrUndefined();
    if (!storage) return;
    try {
      if (snapshot.events.length === 0 && snapshot.dropped === 0) {
        storage.removeItem(key);
        return;
      }
      const saved: Saved = { url, writeKey, dropped: snapshot.dropped, events: snapshot.events };
      storage.setItem(key, JSON.stringify(saved));
    } catch (error) {
      warnOnce(
        "storage",
        `couldn't save unsent events (${error instanceof Error ? error.message : String(error)}), so they're kept in memory only.`,
      );
    }
  }

  function writePending(): void {
    timer = undefined;
    const snapshot = pending;
    pending = undefined;
    if (snapshot) write(snapshot());
  }

  return {
    key,

    save(snapshot) {
      pending = snapshot;
      if (timer !== undefined) return;
      const wait = lastSave + SAVE_INTERVAL_MS - Date.now();
      if (wait <= 0) writePending();
      else timer = setTimeout(writePending, wait);
    },

    saveNow(snapshot) {
      clearTimeout(timer);
      timer = undefined;
      pending = undefined;
      write(snapshot);
    },

    takeOver() {
      const taken: QueueSnapshot = { events: [], dropped: 0 };
      const storage = localStorageOrUndefined();
      if (!storage) return taken;
      const seen = new Set<string>();
      for (const other of keysStartingWith(storage, collectorPrefix)) {
        if (other === key) continue;
        const saved = readSaved(storage, other);
        // Removed even when it can't be read, so a corrupted entry doesn't stay forever.
        tryTo(() => {
          storage.removeItem(other);
        });
        if (!saved || saved.url !== url || saved.writeKey !== writeKey) continue;
        taken.dropped += saved.dropped;
        for (const event of saved.events) {
          // Two tabs may have taken over the same events; sending them twice is safe, but needless.
          if (seen.has(event.event_id)) continue;
          seen.add(event.event_id);
          taken.events.push(event);
        }
      }
      return taken;
    },
  };
}

function keysStartingWith(storage: Storage, prefix: string): string[] {
  const keys: string[] = [];
  tryTo(() => {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
  });
  return keys;
}

/** A saved queue, or undefined when it's missing or isn't one. */
function readSaved(storage: Storage, key: string): Saved | undefined {
  let value: unknown;
  try {
    value = JSON.parse(storage.getItem(key) ?? "null") as unknown;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { url, writeKey, dropped, events } = value as Partial<Record<keyof Saved, unknown>>;
  if (typeof url !== "string" || typeof writeKey !== "string" || !Array.isArray(events)) {
    return undefined;
  }
  return {
    url,
    writeKey,
    dropped: typeof dropped === "number" && Number.isInteger(dropped) && dropped > 0 ? dropped : 0,
    events: events.filter(isSavedEvent),
  };
}

/** Enough of an event to send it again. The collector checks the rest. */
function isSavedEvent(value: unknown): value is AnalyticsEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { event_id?: unknown }).event_id === "string"
  );
}

function localStorageOrUndefined(): Storage | undefined {
  try {
    // Reading localStorage itself throws where storage is blocked (some privacy settings).
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function tryTo(action: () => void): void {
  try {
    action();
  } catch {
    // Storage is a backup; the queue in memory carries on.
  }
}
