// rage_click: three or more clicks on something clickable within a second (four on anything else),
// the sign of something that looks clickable but doesn't respond. Sent once the burst is over, with how many clicks it had.
// The element is named by its tag and id or data-analytics, never by its text.

import { containsEmail } from "./checks.js";
import type { Plugin } from "./plugins.js";

export const RAGE_CLICKS = 3;
/** On anything else, three clicks usually just select a paragraph. */
export const RAGE_CLICKS_ELSEWHERE = 4;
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
    // The browser clicks the label's control next, so only that click is counted. A disabled
    // control gets no click, so then the label's is the one to count.
    if (
      element instanceof HTMLLabelElement &&
      element.control &&
      !element.control.matches(":disabled")
    ) {
      return;
    }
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
    const needed = element.matches(CLICKABLE) ? RAGE_CLICKS : RAGE_CLICKS_ELSEWHERE;
    const first = clicks[clicks.length - needed];
    if (first !== undefined && now - first <= RAGE_WINDOW_MS) raged = true;
    // The burst ends a second after its last click.
    clearTimeout(timer);
    timer = setTimeout(finish, RAGE_WINDOW_MS);
  };

  // Capture, so a click the app stops from bubbling still counts. Passive: only listening.
  document.addEventListener("click", onClick, { capture: true, passive: true });
  // The burst is sent a second after its last click, which may be too late if the page is closing,
  // so it ends as soon as the page is hidden. Capture, so it's queued before the client saves and
  // sends what's left.
  const onHidden = () => {
    if (document.visibilityState === "hidden") finish();
  };
  window.addEventListener("pagehide", finish, { capture: true });
  document.addEventListener("visibilitychange", onHidden, { capture: true });
  return () => {
    clearTimeout(timer);
    document.removeEventListener("click", onClick, { capture: true });
    window.removeEventListener("pagehide", finish, { capture: true });
    document.removeEventListener("visibilitychange", onHidden, { capture: true });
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
