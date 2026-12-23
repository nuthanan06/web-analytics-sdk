// rage_click: three or more clicks on one element within a second, the sign of something that
// looks clickable but doesn't respond. Sent once the burst is over, with how many clicks it had.
// The element is named by its tag and id or data-analytics, never by its text.

import { containsEmail } from "./checks.js";
import type { Plugin } from "./plugins.js";

export const RAGE_CLICKS = 3;
export const RAGE_WINDOW_MS = 1000;

/** What a click lands on: the nearest element a person would think of as the thing clicked. */
const CLICKABLE =
  "[data-analytics], button, a, [role='button'], input, select, textarea, label, summary";
/** Typing fields, where several clicks in a row are normal (placing the caret, selecting text). */
const TEXT_INPUT_TYPES = new Set([
  "",
  "text",
  "email",
  "password",
  "search",
  "tel",
  "url",
  "number",
]);

export const rageClicks: Plugin = (context) => {
  let current: Element | undefined;
  let clicks: number[] = [];
  let raged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = () => {
    clearTimeout(timer);
    timer = undefined;
    if (current && raged) {
      context.track("rage_click", {
        click_count: clicks.length,
        element: describeElement(current),
      });
    }
    current = undefined;
    clicks = [];
    raged = false;
  };

  const onClick = (event: Event) => {
    const element = clickedElement(event.target);
    if (!element || isTextInput(element)) {
      finish();
      return;
    }
    if (element !== current) {
      finish();
      current = element;
    }
    const now = performance.now();
    clicks.push(now);
    const third = clicks[clicks.length - RAGE_CLICKS];
    if (third !== undefined && now - third <= RAGE_WINDOW_MS) raged = true;
    // The burst ends a second after its last click.
    clearTimeout(timer);
    timer = setTimeout(finish, RAGE_WINDOW_MS);
  };

  // Capture, so a click the app stops from bubbling still counts. Passive: only listening.
  document.addEventListener("click", onClick, { capture: true, passive: true });
  return () => {
    clearTimeout(timer);
    document.removeEventListener("click", onClick, { capture: true });
  };
};

function clickedElement(target: EventTarget | null): Element | undefined {
  const node = target as Node | null;
  const element = node?.nodeType === 1 ? (node as Element) : (node?.parentElement ?? undefined);
  return element?.closest(CLICKABLE) ?? element;
}

function isTextInput(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") {
    return TEXT_INPUT_TYPES.has((element.getAttribute("type") ?? "").toLowerCase());
  }
  return (element as HTMLElement).isContentEditable;
}

/**
 * The tag, plus data-analytics if set, else the id: button[data-analytics="export_csv"],
 * button#save, or just button. A value holding an email, or over 128 characters, is left out.
 */
export function describeElement(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const usable = (value: string | null): value is string =>
    value !== null && value !== "" && value.length <= 128 && !containsEmail(value);
  const label = element.getAttribute("data-analytics");
  if (usable(label)) return `${tag}[data-analytics="${label}"]`;
  const id = element.getAttribute("id");
  if (usable(id)) return `${tag}#${id}`;
  return tag;
}
