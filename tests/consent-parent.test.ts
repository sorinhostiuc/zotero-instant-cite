import { beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { askFrom, SourceAccess } from "../src/modules/source-consent";

const confirm = vi.fn(() => true);
const need = [{ source: "CrossRef", why: "look up the DOI" }];

beforeEach(() => {
  confirm.mockReset().mockReturnValue(true);
  (globalThis as any).Services = { prompt: { confirm }, wm: { getMostRecentWindow: () => "main window" } };
});

describe("the window a consent question belongs to", () => {
  it("is the dialog, not the most recent window", () => {
    const dialog = new JSDOM("").window;
    expect(askFrom(dialog)("Op", need)).toBe(true);
    expect(confirm.mock.calls[0]).toEqual([dialog, expect.any(String), expect.any(String)]);
  });

  it("asks nothing once the dialog is closed or the result replaced", () => {
    expect(askFrom({ closed: true })("Op", need)).toBe(false);
    expect(askFrom({}, () => true)("Op", need)).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("uses nothing when the dialog closed while the question was open", () => {
    const dialog = { closed: false };
    confirm.mockImplementation(() => { dialog.closed = true; return true; });
    const access = new SourceAccess(["CrossRef"], askFrom(dialog));
    expect(access.require("Op", need)).toBe(false);
    expect(access.allows("CrossRef")).toBe(false);
  });
});
