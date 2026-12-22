import { v4 as uuid } from "uuid";

/** After this long with no events, the next event starts a new session. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;
const STORAGE_KEY = "web_analytics_session";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface StoredSession {
  id: string;
  /** When the last event was tracked, in ms since the epoch. */
  lastEventAt: number;
}

export interface Sessions {
  /** The session ID for an event tracked now, starting a new session if needed. */
  current(): string;
  /** Forget the session, so the next event starts a new one. */
  reset(): void;
}

/**
 * One session per visit, kept in sessionStorage so a refresh keeps it and each tab gets its own.
 * Where sessionStorage is missing or throws (server rendering, some privacy modes, sandboxed
 * iframes), the session lives in memory instead.
 */
export function createSessions(): Sessions {
  let inMemory: StoredSession | undefined;

  const load = (): StoredSession | undefined => {
    const storage = sessionStorageOrUndefined();
    if (!storage) return inMemory;
    try {
      return parse(storage.getItem(STORAGE_KEY)) ?? inMemory;
    } catch {
      return inMemory;
    }
  };

  const save = (session: StoredSession | undefined): void => {
    inMemory = session;
    const storage = sessionStorageOrUndefined();
    try {
      if (session) storage?.setItem(STORAGE_KEY, JSON.stringify(session));
      else storage?.removeItem(STORAGE_KEY);
    } catch {
      // Full or blocked storage: the in-memory copy still works for this page.
    }
  };

  return {
    current() {
      const now = Date.now();
      const session = load();
      const id = session && now - session.lastEventAt < SESSION_IDLE_MS ? session.id : uuid();
      save({ id, lastEventAt: now });
      return id;
    },
    reset() {
      save(undefined);
    },
  };
}

function sessionStorageOrUndefined(): Storage | undefined {
  try {
    // Reading the property itself throws in some sandboxed iframes.
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}

/** Whatever is stored could be stale or edited by hand, so only trust a well-formed session. */
function parse(raw: string | null): StoredSession | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<StoredSession> | null;
    if (
      typeof value?.id === "string" &&
      UUID.test(value.id) &&
      typeof value.lastEventAt === "number"
    ) {
      return { id: value.id, lastEventAt: value.lastEventAt };
    }
  } catch {
    // not JSON
  }
  return undefined;
}
