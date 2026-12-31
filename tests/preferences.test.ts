import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getDefaultLibreOfficeShortcut,
  getDefaultWordShortcut,
  getPref,
  getSearchDialogWindowSize,
  PREF_DEFS,
  ALL_SOURCE_NAMES,
  getDisabledSources,
  setDisabledSources,
} from "../src/modules/preferences";
import { readFileSync } from "node:fs";
import { EXTERNAL_SOURCES } from "../src/modules/search-orchestrator";

const globalWithZotero = globalThis as typeof globalThis & { Zotero?: any };

describe("preferences", () => {
  const prefs = new Map<string, unknown>();

  beforeEach(() => {
    prefs.clear();
    globalWithZotero.Zotero = {
      Prefs: {
        get: vi.fn((name: string) => prefs.get(name)),
        set: vi.fn((name: string, value: unknown) => prefs.set(name, value)),
      },
    };
  });

  it("uses the current InstantCite dialog size as the default", () => {
    expect(getSearchDialogWindowSize()).toEqual({ width: 1050, height: 800 });
  });

  it("clamps configured InstantCite dialog size to usable bounds", () => {
    prefs.set("InstantCite.searchDialogWidth", 400);
    prefs.set("InstantCite.searchDialogHeight", 300);

    expect(getSearchDialogWindowSize()).toEqual({ width: 760, height: 520 });

    prefs.set("InstantCite.searchDialogWidth", 5000);
    prefs.set("InstantCite.searchDialogHeight", 4000);

    expect(getSearchDialogWindowSize()).toEqual({ width: 3200, height: 2200 });
  });

  it("exposes dialog width and height in the settings dialog definitions", () => {
    expect(PREF_DEFS).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "searchDialogWidth",
        label: "InstantCite window width",
        type: "number",
        unit: "px",
      }),
      expect.objectContaining({
        name: "searchDialogHeight",
        label: "InstantCite window height",
        type: "number",
        unit: "px",
      }),
    ]));
  });

  it("defaults the LibreOffice shortcut to Ctrl+Shift+I", () => {
    expect(getPref("libreOfficeShortcut")).toBe("Ctrl+Shift+I");
  });

  it("uses platform-aware Office shortcut defaults", () => {
    expect(getDefaultWordShortcut("macos")).toBe("Cmd+Shift+I");
    expect(getDefaultLibreOfficeShortcut("macos")).toBe("Cmd+Shift+I");
    expect(getDefaultWordShortcut("windows")).toBe("Ctrl+Shift+I");
    expect(getDefaultLibreOfficeShortcut("linux")).toBe("Ctrl+Shift+I");
  });

  it.each([
    ["never chose sources", undefined, ["LoC"]],
    ["kept the default list", "[\"LoC\"]", ["LoC"]],
    ["switched a source off", "[\"LoC\",\"DOAJ\"]", ["LoC", "DOAJ", "OpenAIRE", "DataCite"]],
    ["switched every source on", "[]", ["OpenAIRE", "DataCite"]],
  ])("adds the new sources once for someone who %s", (_who, stored, off) => {
    if (stored !== undefined) prefs.set("InstantCite.disabledSources", stored);
    expect(getDisabledSources()).toEqual(off);
    setDisabledSources(["LoC", "DOAJ"]);
    expect(getDisabledSources()).toEqual(["LoC", "DOAJ"]);
  });

  it("does not take the new sources from someone who chooses after the update", () => {
    expect(getDisabledSources()).toEqual(["LoC"]);
    prefs.set("InstantCite.disabledSources", "[\"DOAJ\"]");
    expect(getDisabledSources()).toEqual(["DOAJ"]);
  });

  it("lists the same sources in the settings, the search and the window", () => {
    const page = readFileSync("addon/chrome/content/instantcite.xhtml", "utf8");
    const listed = ALL_SOURCE_NAMES.map(s => s.id).sort();
    expect(listed).toEqual(["Zotero", ...EXTERNAL_SOURCES].sort());
    expect([...page.matchAll(/data-source="([^"]+)" class="source-checkbox"/g)].map(m => m[1]).sort()).toEqual(listed);
  });
});
