// The plugins that `autocapture: true` turns on. Later steps add to this list.

import { fetchRequests } from "./fetch-requests.js";
import { jsErrors } from "./js-errors.js";
import { pageViews } from "./page-views.js";
import type { Plugin } from "./plugins.js";
import { rageClicks } from "./rage-clicks.js";

export const AUTOCAPTURE_PLUGINS: readonly Plugin[] = [
  pageViews,
  fetchRequests,
  jsErrors,
  rageClicks,
];
