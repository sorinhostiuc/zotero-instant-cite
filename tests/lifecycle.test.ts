import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/search-dialog", () => ({ openSearchDialog: vi.fn(), closeDialogForShutdown: vi.fn() }));
vi.mock("../src/modules/integration-patch", () => ({ patchCitationDialog: vi.fn(), unpatchCitationDialog: vi.fn() }));
vi.mock("../src/modules/creator-fixer", () => ({ runFixerWithUI: vi.fn(), runAuthorRestoreWithUI: vi.fn() }));
vi.mock("../src/modules/doi-fixer-dialog", () => ({ runDoiFixerWithUI: vi.fn() }));
vi.mock("../src/modules/auto-updater", () => ({ runBatchAutoUpdateWithUI: vi.fn() }));
vi.mock("../src/modules/item-updater", () => ({ updateSelectedItems: vi.fn() }));

/** The few DOM calls hooks.ts makes on Zotero's main window. */
function fakeWindow() {
  const byId = new Map<string, any>();
  const make = (tag: string): any => ({
    tag, id: "", attrs: {} as Record<string, string>, children: [] as any[],
    setAttribute(k: string, v: string) { this.attrs[k] = v; },
    addEventListener() {}, removeEventListener() {},
    appendChild(child: any) { this.children.push(child); child.parent = this; byId.set(child.id, child); },
    remove() { this.parent.children = this.parent.children.filter((c: any) => c !== this); byId.delete(this.id); },
  });
  const popup = make("menupopup"); popup.id = "menu_ToolsPopup"; byId.set(popup.id, popup);
  const keyset = make("keyset"); keyset.id = "mainKeyset"; byId.set(keyset.id, keyset);
  const listeners: string[] = [];
  return {
    popup, listeners,
    addEventListener: (type: string) => { listeners.push(type); },
    removeEventListener: (type: string) => { listeners.splice(listeners.indexOf(type), 1); },
    document: { getElementById: (id: string) => byId.get(id) ?? null, createElementNS: (_: string, tag: string) => make(tag) },
  } as any;
}

let mainWin: any;
let openWindows: any[];
beforeEach(() => {
  vi.resetModules();
  vi.useRealTimers();
  mainWin = fakeWindow();
  openWindows = [];
  (globalThis as any).Zotero = {
    initializationPromise: Promise.resolve(),
    log: () => {},
    getMainWindow: () => mainWin,
    getMainWindows: () => (mainWin ? [mainWin] : []),
  };
  (globalThis as any).Services = {
    wm: { getEnumerator: () => openWindows[Symbol.iterator]() },
  };
});

describe("SEC-02: the running code is the installed version", () => {
  it("replaces an instance left behind by an earlier version", async () => {
    const old = { hooks: { onStartup: "old" } };
    Zotero.InstantCite = old;
    await import("../src/index");
    expect(Zotero.InstantCite).not.toBe(old);
    expect(typeof Zotero.InstantCite.hooks.onStartup).toBe("function");
  });

  it("removes its own instance at shutdown, but not a newer one", async () => {
    await import("../src/index");
    const { hooks } = Zotero.InstantCite;
    hooks.onShutdown();
    expect(Zotero.InstantCite).toBeUndefined();

    const newer = { hooks: {} };
    Zotero.InstantCite = newer;
    hooks.onShutdown();
    expect(Zotero.InstantCite).toBe(newer);
  });

  it("replaces menu items left by a version that did not clean up, keeping one set", async () => {
    const stale = mainWin.document.createElementNS("", "menuitem");
    stale.id = "instantcite-menu-search";
    stale.stale = true;
    mainWin.popup.appendChild(stale);
    await import("../src/index");
    await Zotero.InstantCite.hooks.onStartup();
    const search = mainWin.popup.children.filter((c: any) => c.id === "instantcite-menu-search");
    expect(search).toHaveLength(1);
    expect(search[0].stale).toBeUndefined();
    // a second main-window event must not double them
    Zotero.InstantCite.hooks.onMainWindowLoad({ window: mainWin });
    expect(new Set(mainWin.popup.children.map((c: any) => c.id)).size).toBe(mainWin.popup.children.length);
  });

  it("closes windows left open by the earlier version", async () => {
    const left = { location: { href: "chrome://instantcite/content/autoupdate.xhtml" }, close: vi.fn() };
    const other = { location: { href: "chrome://zotero/content/zoteroPane.xhtml" }, close: vi.fn() };
    openWindows = [left, other];
    await import("../src/index");
    await Zotero.InstantCite.hooks.onStartup();
    expect(left.close).toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();
  });
});

describe("SEC-03: shutdown stops what is running", () => {
  it("does not register the menu from a delayed retry after shutdown", async () => {
    vi.useFakeTimers();
    const win = mainWin;
    mainWin = null;
    await import("../src/index");
    const { hooks } = Zotero.InstantCite;
    await hooks.onStartup();
    hooks.onShutdown();
    mainWin = win;
    vi.advanceTimersByTime(6000);
    expect(win.popup.children).toHaveLength(0);
    vi.useRealTimers();
  });

  it("cancels operations, closes windows and carries on past a failing step", async () => {
    await import("../src/index");
    const life = await import("../src/modules/lifecycle");
    const patch = await import("../src/modules/integration-patch");
    const dialog = await import("../src/modules/search-dialog") as any;
    dialog.closeDialogForShutdown.mockImplementation(() => { throw new Error("dead object"); });
    const op = life.beginOperation();
    const win = { closed: false, close: vi.fn() } as any;
    life.trackWindow(win);
    Zotero.InstantCite.hooks.onShutdown();
    expect(op.cancelled).toBe(true);
    expect(() => life.ensureActive(op)).toThrow(life.OperationCancelled);
    expect(() => life.ensureActive()).toThrow(life.OperationCancelled);
    expect(win.close).toHaveBeenCalled();
    expect(patch.unpatchCitationDialog).toHaveBeenCalled();
    expect(life.beginOperation().cancelled).toBe(true);
  });

  it("closes a search window that is no longer cached, and only the add-on's windows", async () => {
    await import("../src/index");
    const search = { location: { href: "chrome://instantcite/content/instantcite.xhtml" }, close: vi.fn() };
    const other = { location: { href: "chrome://zotero/content/zoteroPane.xhtml" }, close: vi.fn() };
    openWindows = [search, other];
    Zotero.InstantCite.hooks.onShutdown();
    expect(search.close).toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();
  });

  it("bootstrap releases its chrome even when the hook or the start fails", async () => {
    const source = readFileSync("addon/bootstrap.js", "utf8");
    const destruct = vi.fn();
    const make = (hooks: any) => new Function("Components", "Services", "Zotero", "APP_SHUTDOWN",
      source + "\nreturn { startup, shutdown };")(
      {
        classes: { "@mozilla.org/addons/addon-manager-startup;1": { getService: () => ({ registerChrome: () => ({ destruct }) }) } },
        interfaces: {}, utils: { reportError: () => {} },
      },
      { io: { newURI: () => ({}) }, scriptloader: { loadSubScript: () => {} } },
      { __addonInstance__: { hooks } }, 2,
    );
    const failing = make({ onStartup: async () => {}, onShutdown: () => { throw new Error("x"); } });
    await failing.startup({ rootURI: "" }, 1);
    await failing.shutdown({}, 5).catch(() => {});
    expect(destruct).toHaveBeenCalledTimes(1);

    const onShutdown = vi.fn();
    const badStart = make({ onStartup: async () => { throw new Error("y"); }, onShutdown });
    await expect(badStart.startup({ rootURI: "" }, 1)).rejects.toThrow("y");
    expect(onShutdown).toHaveBeenCalled();
    expect(destruct).toHaveBeenCalledTimes(2);
  });
});
