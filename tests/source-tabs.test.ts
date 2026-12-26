import { describe, expect, it, vi } from "vitest";
import { nextTab, setupTabKeys } from "../src/modules/source-tabs";

function row(count: number) {
  let handler: (e: any) => void = () => {};
  const tabs = Array.from({ length: count }, () => ({ setAttribute: vi.fn(), focus: vi.fn(), click: vi.fn() }));
  setupTabKeys({ addEventListener: (_: string, h: any) => { handler = h; }, querySelectorAll: () => tabs } as any);
  const press = (key: string, at: number, mods = {}) => {
    const e = { key, target: tabs[at], preventDefault: vi.fn(), ...mods };
    handler(e);
    return e;
  };
  return { tabs, press };
}

describe("source tabs", () => {
  it("moves along the row and around its ends", () => {
    expect(["ArrowRight", "ArrowLeft", "Home", "End", "a", "Tab"].map(k => nextTab(k, 0, 4))).toEqual([1, 3, 0, 3, -1, -1]);
    expect(nextTab("ArrowRight", 3, 4)).toBe(0);
  });

  it("focuses the next tab, which becomes the one Tab reaches, without choosing it", () => {
    const { tabs, press } = row(3);
    expect(press("ArrowRight", 0).preventDefault).toHaveBeenCalled();
    expect(tabs[1].focus).toHaveBeenCalledTimes(1);
    expect(tabs.map(t => t.setAttribute.mock.calls)).toEqual([[["tabindex", "-1"]], [["tabindex", "0"]], [["tabindex", "-1"]]]);
    expect(tabs[1].click).not.toHaveBeenCalled();
  });

  it("chooses with Enter and Space, and leaves Ctrl+Enter to the window", () => {
    const { tabs, press } = row(2);
    press("Enter", 1);
    press(" ", 1);
    expect(tabs[1].click).toHaveBeenCalledTimes(2);
    expect(press("Enter", 1, { ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(tabs[1].click).toHaveBeenCalledTimes(2);
  });
});
