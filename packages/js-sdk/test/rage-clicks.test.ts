// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsEvent, Client } from "../src/index.js";
import { describeElement } from "../src/rage-clicks.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const clients: Client[] = [];
let clock = 0;

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = `
    <button id="save">Save <span>changes</span></button>
    <button data-analytics="export_csv" id="export">Export for ada@example.com</button>
    <div id="card"><p>Some text</p></div>
    <input id="name" type="text" />
    <input id="agree" type="checkbox" />
    <label id="terms-label" for="terms">I agree</label><input id="terms" type="checkbox" />
    <label id="off-label">Off <input id="off" type="checkbox" disabled /></label>
    <textarea id="notes"></textarea>
  `;
  clock = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.stopAutocapture();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function load() {
  vi.resetModules();
  const sdk = await import("../src/index.js");
  const transport = memoryTransport();
  const client = sdk.createClient({ ...config, transport, autocapture: true });
  clients.push(client);
  return {
    client,
    transport,
    rageClicks: async (): Promise<AnalyticsEvent[]> => {
      vi.advanceTimersByTime(5000); // let any burst end
      await client.flush();
      return transport.events.filter((event) => event.name === "rage_click");
    },
  };
}

/** Click the element matched by `selector` `times` times, `gap` milliseconds apart. */
function click(selector: string, times: number, gap = 100): void {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`no ${selector}`);
  for (let i = 0; i < times; i++) {
    if (i > 0) {
      clock += gap;
      vi.advanceTimersByTime(gap);
    }
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }
}

describe("rage_click", () => {
  it("is sent for 3 clicks on one element within a second, with the count and element", async () => {
    const { rageClicks } = await load();

    click("#save", 3);

    const sent = await rageClicks();
    expect(sent.map((event) => event.properties)).toEqual([
      { click_count: 3, element: "button#save" },
    ]);
    expectMatchesSchema(sent[0]);
  });

  it("counts every click in the burst, sending once when it's over", async () => {
    const { rageClicks } = await load();
    click("#save", 7, 300);
    expect((await rageClicks()).map((event) => event.properties.click_count)).toEqual([7]);
  });

  it("isn't sent for 3 clicks spread over more than a second", async () => {
    const { rageClicks } = await load();
    click("#save", 3, 501);
    expect(await rageClicks()).toEqual([]);
  });

  it("isn't sent for a double click", async () => {
    const { rageClicks } = await load();
    click("#save", 2);
    expect(await rageClicks()).toEqual([]);
  });

  it("names the button for clicks on its inner span", async () => {
    const { rageClicks } = await load();
    click("#save span", 3);
    expect((await rageClicks())[0]?.properties.element).toBe("button#save");
  });

  it("prefers data-analytics, and never sends the element's text", async () => {
    const { rageClicks } = await load();
    click("#export", 3);
    const [event] = await rageClicks();
    expect(event?.properties.element).toBe('button[data-analytics="export_csv"]');
    expect(JSON.stringify(event)).not.toContain("Export for");
    expect(JSON.stringify(event)).not.toContain("ada@");
  });

  it("starts over when another element is clicked", async () => {
    const { rageClicks } = await load();
    click("#save", 2);
    click("#export", 1);
    click("#save", 2);
    expect(await rageClicks()).toEqual([]);
  });

  it("ignores text inputs and text areas, but not checkboxes", async () => {
    const { rageClicks } = await load();
    click("#name", 5);
    click("#notes", 5);
    click("#agree", 3);
    expect((await rageClicks()).map((event) => event.properties.element)).toEqual(["input#agree"]);
  });

  it("isn't sent for 3 clicks on text, which select a paragraph", async () => {
    const { rageClicks } = await load();
    click("#card p", 3);
    expect(await rageClicks()).toEqual([]);
  });

  it("is sent for 4 clicks on text", async () => {
    const { rageClicks } = await load();
    click("#card p", 4);
    expect((await rageClicks()).map((event) => event.properties)).toEqual([
      { click_count: 4, element: "p" },
    ]);
  });

  it("counts clicks on a label as clicks on its control", async () => {
    const { rageClicks } = await load();
    click("#terms-label", 5);
    expect((await rageClicks()).map((event) => event.properties)).toEqual([
      { click_count: 5, element: "input#terms" },
    ]);
  });

  it("counts clicks on the label of a disabled control, which gets none", async () => {
    const { rageClicks } = await load();
    click("#off-label", 3);
    expect((await rageClicks()).map((event) => event.properties.element)).toEqual([
      "label#off-label",
    ]);
  });

  it.each([
    ["pagehide", () => window.dispatchEvent(new Event("pagehide"))],
    [
      "the page being hidden",
      () => {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      },
    ],
  ])("is sent right away on %s, with what the client sends before close", async (_, hide) => {
    const { transport } = await load();
    click("#save", 5);

    hide();
    await Promise.resolve();

    expect(transport.events.filter((event) => event.name === "rage_click")).toHaveLength(1);
  });

  it("still counts clicks the app stops from bubbling", async () => {
    const { rageClicks } = await load();
    document.querySelector("#save")?.addEventListener("click", (event) => {
      event.stopPropagation();
    });
    click("#save", 3);
    expect(await rageClicks()).toHaveLength(1);
  });

  it("stops after stopAutocapture()", async () => {
    const { client, rageClicks } = await load();
    click("#save", 2);
    client.stopAutocapture();
    click("#save", 3);
    expect(await rageClicks()).toEqual([]);
  });
});

describe("describeElement", () => {
  const element = (html: string) => {
    document.body.innerHTML = html;
    return document.body.firstElementChild as Element;
  };

  it.each([
    ['<button id="save">Save</button>', "button#save"],
    ['<a data-analytics="nav_home" id="home">Home</a>', 'a[data-analytics="nav_home"]'],
    ["<div>Text only</div>", "div"],
    ['<span id="ada@example.com">x</span>', "span"],
    ['<span data-analytics="ada@example.com" id="ok">x</span>', "span#ok"],
    [`<span id="${"x".repeat(129)}">x</span>`, "span"],
  ])("%s", (html, described) => {
    expect(describeElement(element(html))).toBe(described);
  });
});
