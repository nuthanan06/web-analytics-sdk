// page_viewed: one event per navigation. The first load is sent once the page has loaded, with
// its load time; later routes in a single-page app are found by wrapping history.pushState and
// replaceState and listening to popstate, and sent whenever the pathname changes.

import { containsEmail } from "./checks.js";
import { decodePath } from "./personal-data.js";
import type { Plugin, PluginContext } from "./plugins.js";

// Per page load, not per client: init() runs twice under React Strict Mode, and the page still
// loaded only once.
let firstLoadSent = false;
/** "before" carries the path the URL is about to have; "after" runs once it has it. */
type RouteChange = { when: "before"; nextPath: string } | { when: "after" };
const routeListeners = new Set<(change: RouteChange) => void>();
let historyWrapped = false;

export const pageViews: Plugin = (context) => {
  let lastPath = location.pathname;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;

  const sendFirstLoad = (loadMs: number | null) => {
    if (firstLoadSent) return;
    firstLoadSent = true;
    clearTimeout(loadTimer);
    context.track("page_viewed", {
      navigation_type: "first_load",
      referrer_page: null,
      load_ms: loadMs,
    });
  };

  // loadEventEnd is only set once the load event's handlers have run, so read it a tick later.
  const onLoad = () => {
    loadTimer = setTimeout(() => {
      sendFirstLoad(loadTime());
    }, 0);
  };

  const onRoute = (change: RouteChange) => {
    // A route change before the page finished loading: send the first load now, while the URL
    // is still the one that loaded, so its page is right. Its load time isn't known yet. A
    // replaceState that keeps the path (Next.js does one while hydrating) doesn't count.
    if (change.when === "before") {
      if (!firstLoadSent && change.nextPath !== location.pathname) sendFirstLoad(null);
      return;
    }
    const path = location.pathname;
    if (path === lastPath) return;
    const referrer = lastPath;
    lastPath = path;
    // Only a popstate can get here first; the load can't have been interrupted by a push then.
    if (!firstLoadSent) sendFirstLoad(null);
    trackRoute(context, referrer);
  };

  if (!firstLoadSent) {
    if (document.readyState === "complete") onLoad();
    else window.addEventListener("load", onLoad);
  }
  wrapHistory();
  routeListeners.add(onRoute);

  return () => {
    clearTimeout(loadTimer);
    window.removeEventListener("load", onLoad);
    routeListeners.delete(onRoute);
  };
};

function trackRoute(context: PluginContext, referrer: string): void {
  context.track("page_viewed", {
    navigation_type: "client_route",
    referrer_page: safePath(referrer),
    load_ms: null,
  });
}

/**
 * The previous path as referrer_page, or null when it holds an email (checked as `page` is,
 * %40 included) or is too long for a property.
 */
export function safePath(path: string): string | null {
  return path.length > 1024 || containsEmail(decodePath(path)) ? null : path;
}

/** The first load's duration from navigation timing, in whole milliseconds, if the browser has it. */
function loadTime(): number | null {
  try {
    const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return entry && entry.loadEventEnd > 0 ? Math.round(entry.loadEventEnd) : null;
  } catch {
    return null;
  }
}

/**
 * Wrap pushState and replaceState once per page. The wrappers stay when every plugin stops (a
 * router may have wrapped them again since, so putting the originals back could undo its
 * wrapper); with no listeners they only call through.
 */
type HistoryMethod = (this: History, ...args: Parameters<History["pushState"]>) => unknown;

function wrapHistory(): void {
  if (historyWrapped) return;
  historyWrapped = true;
  for (const method of ["pushState", "replaceState"] as const) {
    // Called with whatever `this` the app calls the wrapper with, as the original would be.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = history[method] as HistoryMethod;
    history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
      notify({ when: "before", nextPath: pathOf(args[2]) });
      // The app gets back exactly what the browser returns, or its error.
      const result = original.apply(this, args);
      notify({ when: "after" });
      return result as undefined;
    };
  }
  window.addEventListener("popstate", () => {
    notify({ when: "after" });
  });
}

/** The pathname a pushState or replaceState URL leads to; no URL keeps the current one. */
function pathOf(url: string | URL | null | undefined): string {
  if (url === undefined || url === null) return location.pathname;
  try {
    return new URL(url, location.href).pathname;
  } catch {
    // The browser will throw for it; the path doesn't change.
    return location.pathname;
  }
}

function notify(change: RouteChange): void {
  for (const listener of routeListeners) {
    try {
      listener(change);
    } catch {
      // Never let analytics break navigation.
    }
  }
}
