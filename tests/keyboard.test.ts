import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { keepRow, matchesShortcut, moveSelected, SHORTCUTS } from "../src/modules/keyboard";

const event = (key: string, mods: Partial<KeyboardEvent> = {}) =>
  ({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods }) as KeyboardEvent;

describe("the shortcut table", () => {
  it("matches exactly the modifiers it names", () => {
    expect(matchesShortcut(event("Enter", { shiftKey: true }), "insert")).toBe(true);
    for (const mods of [{}, { ctrlKey: true }, { shiftKey: true, ctrlKey: true }, { shiftKey: true, altKey: true }, { shiftKey: true, metaKey: true }]) {
      expect(matchesShortcut(event("Enter", mods), "insert")).toBe(false);
    }
    expect(matchesShortcut(event(" "), "toggle")).toBe(true);
    expect(matchesShortcut(event("/", { shiftKey: true }), "search")).toBe(true);
    expect(matchesShortcut(event("P", { shiftKey: true }), "locator")).toBe(false);
    expect(matchesShortcut(event("ArrowUp"), "moveUp")).toBe(false);
  });

  it("gives no key two meanings, but for Enter ticking a result and Space", () => {
    const keys = SHORTCUTS.flatMap(s => s.keys);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("moveSelected", () => {
  const order = (map: Map<string, number>) => [...map.keys()].join("");
  const map = () => new Map([["c", 1], ["a", 2], ["D", 3], ["b", 4]]); // D is already cited
  const fixed = (k: string) => k === "D";

  it("swaps new entries, passing over a fixed one, in the same Map", () => {
    const m = map();
    expect(moveSelected(m, "b", -1, fixed)).toBe(true);
    expect(order(m)).toBe("cbDa");
    expect(m.get("b")).toBe(4);
  });

  it("refuses to move a fixed, unknown or outermost entry", () => {
    const m = map();
    expect([moveSelected(m, "D", -1, fixed), moveSelected(m, "c", -1, fixed), moveSelected(m, "b", 1, fixed), moveSelected(m, "z", 1, fixed)])
      .toEqual([false, false, false, false]);
    expect(order(m)).toBe("caDb");
  });
});

describe("keepRow", () => {
  it("leaves the scroll alone without a focused card, unless asked to keep it", () => {
    const doc = new JSDOM('<div id="results-container"></div>').window.document;
    const list = doc.getElementById("results-container")!;
    for (const keep of [false, true]) {
      list.scrollTop = 40;
      keepRow(doc, () => { list.scrollTop = 0; }, keep);
      expect(list.scrollTop).toBe(keep ? 40 : 0);
    }
  });
});
