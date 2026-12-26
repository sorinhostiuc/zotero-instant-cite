import { closeDialogForShutdown, openSearchDialog } from "./modules/search-dialog";
import { patchCitationDialog, unpatchCitationDialog } from "./modules/integration-patch";
import { runFixerWithUI, runAuthorRestoreWithUI } from "./modules/creator-fixer";
import { runDoiFixerWithUI } from "./modules/doi-fixer-dialog";
import { runBatchAutoUpdateWithUI } from "./modules/auto-updater";
import { runRestoreWithUI } from "./modules/review-dialog";
import { updateSelectedItems } from "./modules/item-updater";
import { isShutDown, later, shutdownAll } from "./modules/lifecycle";

const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";

async function onStartup() {
  // Only wait for core initialization — patchCitationDialog just replaces function
  // references on Zotero.Integration, no DB or UI needed
  await Zotero.initializationPromise;
  if (isShutDown()) return; // disabled again while Zotero was starting

  removeLeftovers();
  patchCitationDialog();
  Zotero.log("[InstantCite] Plugin started");

  // Zotero 9 may fire onMainWindowLoad before startup() finishes.
  // If the main window is already open, register the menu now.
  // If not, retry after a delay (belt-and-suspenders fallback).
  function tryRegisterMenu() {
    try {
      const mainWin = Zotero.getMainWindow();
      if (mainWin) {
        Zotero.log("[InstantCite] Main window found, registering menu");
        registerMenuAndShortcut(mainWin);
        return true;
      }
      Zotero.log("[InstantCite] Main window not yet available");
      return false;
    } catch (e) {
      Zotero.log("[InstantCite] Menu registration attempt failed: " + e);
      return false;
    }
  }

  if (!tryRegisterMenu()) {
    later(() => {
      Zotero.log("[InstantCite] Retrying menu registration (2s fallback)");
      tryRegisterMenu();
    }, 2000);
    later(() => {
      if (!Zotero.getMainWindow()?.document?.getElementById("instantcite-menu-search")) {
        Zotero.log("[InstantCite] Final retry menu registration (5s fallback)");
        tryRegisterMenu();
      }
    }, 5000);
  }
}

/**
 * Versions up to 0.6.21 were replaced without closing their windows. Their menu
 * items would also keep this version from adding its own. Closing the progress
 * window is the only signal an old AutoUpdate run listens to.
 */
function removeLeftovers() {
  try {
    for (const win of Zotero.getMainWindows()) unregisterMenuAndShortcut(win);
  } catch (e) {
    Zotero.log("[InstantCite] Could not remove old menu items: " + e);
  }
  closeOwnWindows();
}

/** By address, not by reference: the cached search window is lost once its page has loaded. */
function closeOwnWindows() {
  try {
    for (const win of [...Services.wm.getEnumerator(null as any)] as Window[]) {
      try {
        if (win.location.href.startsWith("chrome://instantcite/")) win.close();
      } catch { /* window already going away */ }
    }
  } catch (e) {
    Zotero.log("[InstantCite] Could not close the add-on's windows: " + e);
  }
}

function onShutdown() {
  // Each step runs even if another one fails: a half-stopped add-on keeps saving.
  const steps: Array<() => void> = [
    shutdownAll,
    closeDialogForShutdown,
    closeOwnWindows,
    unpatchCitationDialog,
    () => { for (const win of Zotero.getMainWindows()) unregisterMenuAndShortcut(win); },
    () => {
      if ((Zotero.InstantCite as any)?.hooks?.onShutdown === onShutdown) delete (Zotero as any).InstantCite;
    },
  ];
  for (const step of steps) {
    try {
      step();
    } catch (e) {
      Zotero.log("[InstantCite] Shutdown step failed: " + e);
    }
  }
  Zotero.log("[InstantCite] Plugin shutdown");
}

function onMainWindowLoad(win: { window: Window }) {
  if (isShutDown()) return;
  Zotero.log("[InstantCite] onMainWindowLoad fired");
  try {
    registerMenuAndShortcut(win.window);
  } catch (e) {
    Zotero.log("[InstantCite] registerMenuAndShortcut error: " + e);
  }
}

function onMainWindowUnload(win: { window: Window }) {
  unregisterMenuAndShortcut(win.window);
}

const ELEMENT_IDS = [
  "instantcite-menu-search",
  "instantcite-menu-fix-creators",
  "instantcite-menu-fix-dois",
  "instantcite-menu-autoupdate",
  "instantcite-menu-restore-authors",
  "instantcite-menu-restore-journal",
  "instantcite-key-shortcut",
  "instantcite-context-separator",
  "instantcite-context-update",
];

/** Listeners on elements that outlive the add-on, removed when it is disabled or updated. */
const windowListeners = new WeakMap<Window, Array<() => void>>();

function listen(win: Window, target: EventTarget, type: string, listener: (ev: Event) => void) {
  target.addEventListener(type, listener);
  const removers = windowListeners.get(win) ?? [];
  removers.push(() => target.removeEventListener(type, listener));
  windowListeners.set(win, removers);
}

function unregisterMenuAndShortcut(win: Window) {
  for (const remove of windowListeners.get(win) ?? []) remove();
  windowListeners.delete(win);
  for (const id of ELEMENT_IDS) win.document.getElementById(id)?.remove();
}

function registerMenuAndShortcut(win: Window) {
  Zotero.log("[InstantCite] registerMenuAndShortcut called");
  const doc = win.document;

  // Already registered on this window
  if (doc.getElementById("instantcite-menu-search")) {
    Zotero.log("[InstantCite] Menu already registered, skipping");
    return;
  }

  const menuTools = doc.getElementById("menu_ToolsPopup");
  Zotero.log("[InstantCite] menu_ToolsPopup: " + (menuTools ? "found" : "NOT FOUND"));
  if (!menuTools) {
    Zotero.log("[InstantCite] menu_ToolsPopup not found");
    return;
  }

  // Create menuitem directly (no toolkit dependency — saves 3400 lines from bundle)
  const menuitem = doc.createElementNS(XUL_NS, "menuitem") as Element;
  menuitem.id = "instantcite-menu-search";
  menuitem.setAttribute("label", "Instant Cite - Search Papers");
  menuitem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
  menuitem.setAttribute("class", "menuitem-iconic");
  menuitem.setAttribute("key", "instantcite-key-shortcut");
  menuitem.addEventListener("command", () => openSearchDialog());
  menuTools.appendChild(menuitem);

  // Fix Creators menu item
  const fixItem = doc.createElementNS(XUL_NS, "menuitem") as Element;
  fixItem.id = "instantcite-menu-fix-creators";
  fixItem.setAttribute("label", "Instant Cite - Fix Creators");
  fixItem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
  fixItem.setAttribute("class", "menuitem-iconic");
  fixItem.addEventListener("command", () => runFixerWithUI());
  menuTools.appendChild(fixItem);

  // Fix DOIs menu item
  const fixDoiItem = doc.createElementNS(XUL_NS, "menuitem") as Element;
  fixDoiItem.id = "instantcite-menu-fix-dois";
  fixDoiItem.setAttribute("label", "Instant Cite - Fix DOIs");
  fixDoiItem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
  fixDoiItem.setAttribute("class", "menuitem-iconic");
  fixDoiItem.addEventListener("command", () => runDoiFixerWithUI());
  menuTools.appendChild(fixDoiItem);

  // AutoUpdate Library menu item
  const autoUpdateItem = doc.createElementNS(XUL_NS, "menuitem") as Element;
  autoUpdateItem.id = "instantcite-menu-autoupdate";
  autoUpdateItem.setAttribute("label", "Instant Cite - AutoUpdate Library");
  autoUpdateItem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
  autoUpdateItem.setAttribute("class", "menuitem-iconic");
  autoUpdateItem.addEventListener("command", () => runBatchAutoUpdateWithUI());
  menuTools.appendChild(autoUpdateItem);

  // Restore Authors from CrossRef menu item
  const restoreItem = doc.createElementNS(XUL_NS, "menuitem") as Element;
  restoreItem.id = "instantcite-menu-restore-authors";
  restoreItem.setAttribute("label", "Instant Cite - Restore Authors from CrossRef");
  restoreItem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
  restoreItem.setAttribute("class", "menuitem-iconic");
  restoreItem.addEventListener("command", () => runAuthorRestoreWithUI());
  menuTools.appendChild(restoreItem);

  // Undo of the correction tools, also in a later session
  const journalItem = doc.createElementNS(XUL_NS, "menuitem") as Element;
  journalItem.id = "instantcite-menu-restore-journal";
  journalItem.setAttribute("label", "Instant Cite - Restore from Journal");
  journalItem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
  journalItem.setAttribute("class", "menuitem-iconic");
  journalItem.addEventListener("command", () => runRestoreWithUI());
  menuTools.appendChild(journalItem);
  Zotero.log("[InstantCite] AutoUpdate menu item added to Tools");

  // Register Ctrl+Shift+I as a XUL <key> element in Zotero's main keyset
  const mainKeyset = doc.getElementById("mainKeyset");
  if (mainKeyset) {
    const keyEl = doc.createElementNS(XUL_NS, "key") as Element;
    keyEl.id = "instantcite-key-shortcut";
    keyEl.setAttribute("key", "I");
    keyEl.setAttribute("modifiers", "accel,shift");
    keyEl.setAttribute("oncommand", "void(0);");
    keyEl.addEventListener("command", () => openSearchDialog());
    mainKeyset.appendChild(keyEl);
  }

  // Fallback: Alt+Shift+P always works (not intercepted by DevTools)
  listen(win, win, "keydown", (ev) => {
    const ke = ev as KeyboardEvent;
    if (ke.altKey && ke.shiftKey && ke.key === "P") {
      ke.preventDefault();
      openSearchDialog();
    }
  });

  // Register right-click context menu on library items
  registerItemContextMenu(win);

  Zotero.log("[InstantCite] Menu and shortcut registered");
}

function registerItemContextMenu(win: Window) {
  try {
    const doc = win.document;
    // Zotero's item tree context menu — fires on right-click
    const itemMenu = doc.getElementById("zotero-itemmenu");
    if (!itemMenu) {
      Zotero.log("[InstantCite] zotero-itemmenu not found — context menu not registered");
      return;
    }

    listen(win, itemMenu, "popupshowing", (ev) => {
      if (ev.target !== itemMenu) return; // a submenu is opening
      // Remove any existing instance of our menu item
      doc.getElementById("instantcite-context-separator")?.remove();
      doc.getElementById("instantcite-context-update")?.remove();

      // The papers only, as the command itself takes them; feed items cannot be updated
      const papers = (Zotero.getActiveZoteroPane()?.getSelectedItems?.() || [])
        .filter((i: any) => i && !i.isNote() && !i.isAttachment() && !i.isAnnotation?.() && !i.isFeedItem);

      // Check if at least one item has DOI/ISBN/PMID
      const hasIdentifier = papers.some((item: any) => {
        const doi = ((item.getField("DOI") as string) ?? "").trim();
        const isbn = ((item.getField("ISBN") as string) ?? "").trim();
        const pmid = ((item.getField("extra") as string)?.match(/PMID:\s*(\d+)/)?.[1] || "").trim();
        return !!(doi || isbn || pmid);
      });

      if (!hasIdentifier) return;

      // Add separator + menu item
      const sep = doc.createElementNS(XUL_NS, "menuseparator") as Element;
      sep.id = "instantcite-context-separator";
      itemMenu.appendChild(sep);

      const menuitem = doc.createElementNS(XUL_NS, "menuitem") as Element;
      menuitem.id = "instantcite-context-update";
      menuitem.setAttribute("label", papers.length === 1
        ? "AutoUpdate from DOI/ISBN"
        : `AutoUpdate ${papers.length} items from DOI/ISBN`);
      menuitem.setAttribute("image", "chrome://instantcite/content/icons/favicon@0.5x.png");
      menuitem.setAttribute("class", "menuitem-iconic");
      menuitem.addEventListener("command", () => updateSelectedItems());
      itemMenu.appendChild(menuitem);
    });
  } catch (e) {
    Zotero.log("[InstantCite] Context menu registration failed: " + e);
  }
}

export { onStartup, onShutdown, onMainWindowLoad, onMainWindowUnload };
