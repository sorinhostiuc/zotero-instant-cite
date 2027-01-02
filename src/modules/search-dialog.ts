import { setupTabKeys } from "./source-tabs";
import { setupBulk, type BulkPanel } from "./bulk-panel";
import { isComposing, keepRow, moveSelected, PANELS, setupDialogKeys, toggleShortcutHelp } from "./keyboard";
import { askUser } from "./source-consent";
import { describeError, describeOutcome } from "./utils/outcome";
import { orchestrateSearch, type OrchestratedResult, type SearchProgress } from "./search-orchestrator";
import { searchZoteroLocal } from "./api/zotero-local";
import { renderResults, clearResults, updateSourceTabs, showLoading, hideLoading } from "./result-renderer";
import { addToZotero, buildItem, findExisting, downloadAndOpenPDF, openPaperOrPDF } from "./zotero-bridge";
import { openSettingsDialog } from "./settings-dialog";
import {
  getDisabledSources, setDisabledSources,
  getDefaultSort, getDefaultSortDir,
  isLocalSearchEnabled, getMaxResults,
  getAutoUpdateMode,
  getSearchDialogWindowSize,
  getPref,
  setPref,
} from "./preferences";
import { runSingleUpdate } from "./single-update";
import { applyEntries, resolvePlan, type ItemPlan } from "./change-journal";
import { beginOperation, endOperation, isShutDown } from "./lifecycle";
import { askInReview } from "./review-dialog";
import { openMergeDialog } from "./dedup-dialog";
import { citationItemFor, citedPapers, currentDocumentContext, onDocumentContextChange, withCitedMatches } from "./document-context";
import {
  bringToForeground,
  clearPersistentDialogWindow,
  getPersistentDialogWindow,
  openFreshDialogWindow,
  openOrReuseDialogWindow,
} from "./dialog-window-manager";
import { ADVANCED_FIELD_IDS, clearAdvancedFields, resetCitationDialogSurface } from "./citation-dialog-reset";
import { hasAdvancedFields, parseYearRange } from "./utils/advanced-search";
import { exactMatcher, sortByProvenance } from "./utils/document-priority";
import { sameBook, sameDoi, titlesAgree } from "./utils/doi";
import { otherEdition } from "./utils/deduplicator";
import { detectQueryType, normalizeISBN } from "./utils/query-detector";
import { comesFrom, pastedReference, splitLocator, type TypedLocator } from "./utils/typed-locator";
import { identifiersFromURL, urlMatchKey } from "./utils/url-identifiers";
import type { AdvancedFields, AdvancedItemType, SearchOptions, PaperResult } from "./api/types";

/** The list mode of the window on screen */
let bulk: BulkPanel | null = null;
/** Set while the list changes several selections: the panel is drawn once, after */
let batching = false;

/** Per-citation properties (locator, prefix, suffix, etc.) */
interface CitationProps {
  locator: string;
  label: string;
  prefix: string;
  suffix: string;
  suppressAuthor: boolean;
}

/** Cards the current filters leave on screen, for the counter */
let shownCount = 0;
let shownPapers: PaperResult[] = [];
/**
 * The last result ticked for the user and not touched since. A search by an
 * identifier (`ref`) remembers its field and follows the text there while it is
 * being edited; `words` are those of a text search.
 */
let autoPick: { id: string; field: string; text: string; ref?: string; edited: boolean; words?: string[] } | null = null;
/** Unticked by the user while this search text stands: not ticked again for them */
let declined: PaperResult[] = [];
/** Whether the input under way replaces the whole text of its field; null when the browser did not announce it */
let replacesAll: boolean | null = null;
/** The page at the end of a pasted text: as a rule the pages of the article, not the page that is cited */
let pastedText: string | null = null;
/** The reference that got the page typed after the search text */
let givenPage: { key: string; query: string; locator: string; before?: string; previous?: string } | null = null;
/** The pages that came after an identifier or a search, by reference: another one may replace them, not those typed in the list */
const searchedPages = new WeakMap<CitationProps, string>();
/** The text a complete search answered */
let fullQuery = "";
let currentResults: OrchestratedResult | null = null;
let selectedPapers: Map<string, PaperResult> = new Map();
let citationPropsMap: Map<string, CitationProps> = new Map();
/** The items the citation held when it was opened, by occurrence key: the same work may appear several times */
let originalCitationItems: Map<string, { item: Record<string, any>; index: number }> = new Map();
let activeFilter: string = "all";
let localSearchTimer: ReturnType<typeof setTimeout> | null = null;
/** The text `currentResults` answer; empty when it is not plain text alone */
let resultsQuery = "";
let stopFollowingContext: (() => void) | null = null;
let existingCitationLoadTimer: ReturnType<typeof setTimeout> | null = null;
let isFullSearchDone = false;
/** Bumped by every new full search and by typing, so a stale search stops updating the list */
let fullSearchSeq = 0;
let currentSortField = "relevance";
let currentSortDir: "asc" | "desc" = "desc";
/** Selections the user has reordered: their citation keeps that order */
const userOrdered = new WeakSet<Map<string, PaperResult>>();
/** References removed from the list, for Ctrl+Z */
let removed: Array<{ selection: Map<string, PaperResult>; key: string; paper: PaperResult; index: number }> = [];
/** The selection a first Escape warned about */
let escapeWarned: string | null = null;
let noteTimer: ReturnType<typeof setTimeout> | null = null;

// Integration callbacks (module-level so closures always see current values)
let integrationAcceptCb: ((items: Array<Record<string, any>>) => void) | null = null;
let integrationCancelCb: (() => void) | null = null;
let integrationIO: any = null;
/** The dialog window the active citation belongs to */
let integrationWindow: Window | null = null;
/** The citation being sent to Word right now, so a repeated Ctrl+Enter does not send it twice */
let citingIO: any = null;
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

type MainWindowWithOpenDialog = Window & { openDialog: (...args: any[]) => Window };
type IntegrationCommandWindow = {
  closed: boolean;
  isPristine: boolean;
  focus: () => void;
  close: () => void;
  cancel: () => void;
  _instantCiteDialogWindow: Window;
};

function clearIntegrationState() {
  integrationAcceptCb = null;
  integrationCancelCb = null;
  integrationIO = null;
  integrationWindow = null;
}

function cancelActiveIntegration() {
  const cancel = integrationCancelCb;
  clearIntegrationState();
  if (cancel) cancel();
}

/** Cancel the citation this window belongs to; a window already replaced must not end the next one */
function cancelIntegrationOf(win: Window) {
  if (integrationCancelCb && integrationWindow === win) cancelActiveIntegration();
}

/** Zotero asks before another command discards a citation that is no longer pristine */
function markCitationChanged() {
  const win = integrationWindow as any;
  if (!win) return;
  win.isPristine = false;
  if (win._instantCiteCommandWindow) win._instantCiteCommandWindow.isPristine = false;
}

function clearExistingCitationLoadTimer() {
  if (existingCitationLoadTimer) {
    clearTimeout(existingCitationLoadTimer);
    existingCitationLoadTimer = null;
  }
}

/** Close the dialog window */
function clearDialogTimers() {
  bulk?.cancel();
  if (localSearchTimer) { clearTimeout(localSearchTimer); localSearchTimer = null; }
  if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
  clearExistingCitationLoadTimer();
  if (noteTimer) { clearTimeout(noteTimer); noteTimer = null; }
  escapeWarned = null;
}

function closeDialogWindow(win: Window) {
  clearDialogTimers();
  cancelIntegrationOf(win);
  clearPersistentDialogWindow(win);
  clearZoteroIntegrationWindow(win);
  win.close();
}

function resetPersistentDialogForIdle(win: Window) {
  try {
    if ((win as any)._instantCiteInitialized) {
      bulk?.close();
      resetCitationDialogSurface(win.document, { clearResults, updateSourceTabs });
      updateSelectionCount(win.document);
      if ((win as any)._instantCitePendingCitation) {
        setPendingCitationUi(win.document);
      }
    }
  } catch { /* ignore */ }
}

/** Every change of the Cite button goes through here */
function setCiteButton(doc: Document, text: string, { color = "", busy = false, title = "Shift+Enter or Ctrl+Enter" } = {}) {
  const btn = doc.getElementById("add-cite-btn") as HTMLElement | null;
  if (!btn) return;
  btn.textContent = text;
  btn.style.color = color;
  btn.style.pointerEvents = busy ? "none" : "";
  btn.title = title;
}

function citeLabel(cited = originalCitationItems.size): string {
  return !integrationIO ? "Add & Cite" : cited > 0 ? "Update (Shift+Enter)" : "Insert (Shift+Enter)";
}

function setPendingCitationUi(doc: Document) {
  setCiteButton(doc, "Preparing citation...", { color: "#5f6368", busy: true, title: "Waiting for Word citation session" });
}

function clearZoteroIntegrationWindow(target: Window | IntegrationCommandWindow) {
  try {
    const integration = (Zotero as any).Integration;
    const current = integration?.currentWindow;
    if (
      current === target ||
      current?._instantCiteDialogWindow === target ||
      (target as IntegrationCommandWindow)._instantCiteDialogWindow === current
    ) {
      integration.currentWindow = false;
    }
  } catch { /* ignore */ }
}

function createIntegrationCommandWindow(win: Window): IntegrationCommandWindow {
  const previous = (win as any)._instantCiteCommandWindow as IntegrationCommandWindow | undefined;
  if (previous) previous.closed = true;

  const commandWindow: IntegrationCommandWindow = {
    closed: false,
    isPristine: true,
    _instantCiteDialogWindow: win,
    focus: () => {
      try { win.focus(); } catch { /* ignore */ }
    },
    close: () => {
      commandWindow.closed = true;
      clearDialogTimers();
      clearZoteroIntegrationWindow(commandWindow);
      clearPersistentDialogWindow(win);
      try {
        if (!(win as any).closed) win.close();
      } catch { /* ignore */ }
    },
    cancel: () => {
      if (!commandWindow.closed) commandWindow.closed = true;
      cancelIntegrationOf(win);
      clearDialogTimers();
      clearZoteroIntegrationWindow(commandWindow);
      clearPersistentDialogWindow(win);
      try {
        if (!(win as any).closed) win.close();
      } catch { /* ignore */ }
    },
  };

  (win as any)._instantCiteCommandWindow = commandWindow;
  (win as any).cancel = commandWindow.cancel;
  return commandWindow;
}

function registerZoteroIntegrationWindow(win: Window) {
  const integration = (Zotero as any).Integration;
  if (!integration) return;

  const commandWindow = createIntegrationCommandWindow(win);
  integration.currentWindow = commandWindow;
  integration.currentWindowType = "citation";
  (win as any).isPristine = true;
}

function attachCitationSession(win: Window, existingItems: any[]) {
  bulk?.close();
  const doc = win.document;
  const wasPreparedForPendingCitation = (win as any)._instantCitePendingCitation === true;
  (win as any)._instantCitePendingCitation = false;
  clearExistingCitationLoadTimer();

  if (!wasPreparedForPendingCitation) {
    currentResults = null;
    selectedPapers = new Map();
    citationPropsMap = new Map();
    givenPage = null;
    pastedText = null;
    fullQuery = "";
    originalCitationItems = new Map();
    selectSource(doc, "all");
    isFullSearchDone = false;
    resetCitationDialogSurface(doc, { clearResults, updateSourceTabs });
  }

  setCiteButton(doc, citeLabel(existingItems.length));

  if (existingItems.length > 0) {
    const sessionIO = integrationIO;
    existingCitationLoadTimer = setTimeout(() => {
      existingCitationLoadTimer = null;
      if (!sessionIO || integrationIO !== sessionIO) return;
      loadExistingCitationItems(win, doc, sessionIO, existingItems);
    }, 0);
  } else {
    updateSelectionCount(doc);
  }

  followDocumentContext(win);

  const searchInput = doc.getElementById("search-input") as HTMLInputElement | null;
  searchInput?.focus();
}

function resetDialogAfterSuccessfulCitation(win: Window) {
  (win as any)._instantCitePendingCitation = false;
  clearDialogTimers();
  currentResults = null;
  selectedPapers = new Map();
  citationPropsMap = new Map();
  givenPage = null;
  pastedText = null;
  fullQuery = "";
  originalCitationItems = new Map();
  selectSource(win.document, "all");
  isFullSearchDone = false;
  resetCitationDialogSurface(win.document, { clearResults, updateSourceTabs });
  updateSelectionCount(win.document);
}

/** A citation needs the search window: true when the user would rather keep what is selected there */
function keepsStandaloneSelection(): boolean {
  const win = getPersistentDialogWindow();
  if (!win || !(win as any)._instantCiteInitialized || integrationCancelCb || selectedPapers.size === 0) return false;
  // Nothing the user chose
  if (selectedPapers.size === 1 && autoPick && selectedPapers.has(autoPick.id)) return false;

  const count = selectedPapers.size + (selectedPapers.size === 1 ? " selected reference" : " selected references");
  let discard = false;
  try {
    bringToForeground(win);
    const ps = Services.prompt as PromptService;
    // Escape and the window X answer with button 1
    discard = ps.confirmEx(
      win as any,
      "InstantCite: " + count,
      "The search window holds " + count + " not yet added to the document. The citation command needs this window.",
      ps.BUTTON_POS_0 * ps.BUTTON_TITLE_IS_STRING + ps.BUTTON_POS_1 * ps.BUTTON_TITLE_IS_STRING + ps.BUTTON_POS_1_DEFAULT,
      "Discard selection and continue", "Keep selection", null as any, null as any, {} as any,
    ) === 0;
  } catch (err) {
    Zotero.log("[InstantCite] Could not ask about the selection, keeping it: " + err);
  }
  // The add-on was disabled meanwhile: the question kept the window from closing
  if (getPersistentDialogWindow() !== win) win.close();
  else if (!discard) focusAfterCommand(win);
  return !discard;
}

/** Zotero brings the document to the front when the command ends, so the search window follows it */
function focusAfterCommand(win: Window, triesLeft = 50) {
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    if (win.closed) return;
    if ((Zotero as any).Integration?.currentDoc && triesLeft > 0) focusAfterCommand(win, triesLeft - 1);
    else bringToForeground(win);
  }, 100);
}

/** "kept" when the command must end, because the user keeps the selection of the open search */
export function prepareSearchDialogForPendingCitation(): boolean | "kept" {
  const win = getPersistentDialogWindow();
  if (!win) return false;
  if (keepsStandaloneSelection()) return "kept";

  closeDialogWindow(win);
  return true;
}

/** The add-on is being disabled: end an open citation as Cancel does and leave nothing running */
export function closeDialogForShutdown(): void {
  fullSearchSeq++;
  clearDialogTimers();
  const open = new Set([integrationWindow, getPersistentDialogWindow()]);
  try {
    cancelActiveIntegration();
  } catch (err) {
    Zotero.log("[InstantCite] Could not cancel the citation at shutdown: " + err);
  }
  for (const win of open) {
    if (!win) continue;
    try { closeDialogWindow(win); } catch { /* already gone */ }
  }
}

/** Open dialog in standalone mode (from Zotero menu / keyboard shortcut) */
export function openSearchDialog() {
  const mainWindow = Zotero.getMainWindow();
  if (!mainWindow) return;

  // A citation is waiting in the dialog: show it, Word would wait forever if it were taken over
  if (integrationCancelCb && integrationWindow && !integrationWindow.closed) {
    bringToForeground(integrationWindow);
    return;
  }
  cancelActiveIntegration();

  const win = openOrReuseDialogWindow(mainWindow as MainWindowWithOpenDialog, initDialogEvents);
  if ((win as any)._instantCiteInitialized) {
    setCiteButton(win.document, citeLabel());
    updateSelectionCount(win.document);
  }
}

/**
 * Open dialog for Word citation integration.
 * Called from integration-patch instead of opening a dialog directly.
 */
export function openSearchDialogForCitation(
  io: any,
  existingItems: any[],
  onAccept: (items: Array<Record<string, any>>) => void,
  onCancel: () => void,
) {
  const mainWindow = Zotero.getMainWindow();
  if (!mainWindow) throw new Error("no main window");

  const searchWindow = getPersistentDialogWindow();
  if (keepsStandaloneSelection()) {
    onCancel();
    return;
  }
  // Disabled while the question was open: the caller shows Zotero's own dialog
  if (getPersistentDialogWindow() !== searchWindow) throw new Error("the add-on was disabled");

  // Zotero allows one citation at a time, but one must never be left waiting
  cancelActiveIntegration();

  const win = openFreshDialogWindow(mainWindow as MainWindowWithOpenDialog, initDialogEvents);

  // Set integration state
  integrationIO = io;
  integrationAcceptCb = onAccept;
  integrationCancelCb = onCancel;
  integrationWindow = win;

  try {
    registerZoteroIntegrationWindow(win);
    (win as any)._instantCiteExistingItems = existingItems;
    cancelWhenClosedBeforeReady(win);
    if ((win as any)._instantCiteInitialized) attachCitationSession(win, existingItems);
  } catch (err) {
    // The caller shows Zotero's own dialog with the same citation, so it is not cancelled here
    clearIntegrationState();
    try { closeDialogWindow(win); } catch { /* ignore */ }
    throw err;
  }
}

/** Closed while loading, the window has none of its own handlers yet */
function cancelWhenClosedBeforeReady(win: Window) {
  const end = () => {
    cancelIntegrationOf(win);
    clearZoteroIntegrationWindow(win);
  };
  win.addEventListener("unload", () => {
    // The blank page also unloads when the dialog page replaces it
    if (win.location?.toString() === "about:blank") setTimeout(() => { if (win.closed) end(); }, 0);
    else end();
  });
}

function initDialogEvents(win: Window) {
  (win as any)._instantCiteInitialized = true;
  const doc = win.document;

  // Reset state
  currentResults = null;
  selectedPapers = new Map();
  citationPropsMap = new Map();
  givenPage = null;
  pastedText = null;
  fullQuery = "";
  originalCitationItems = new Map();
  activeFilter = "all";
  autoPick = null;
  declined = [];
  isFullSearchDone = false;
  if (localSearchTimer) { clearTimeout(localSearchTimer); localSearchTimer = null; }
  clearExistingCitationLoadTimer();
  updateSelectionCount(doc);

  // Restore saved source checkbox selections from preferences
  restoreSourceSelections(doc);
  setYearPresets(doc);
  openFilters(doc, getPref<boolean>("filtersOpen"));
  doc.getElementById("filters-toggle")?.addEventListener("click", () => toggleFilters(doc));
  rememberSize(win);

  // Apply default sort from preferences
  currentSortField = getDefaultSort();
  currentSortDir = getDefaultSortDir();
  doc.querySelectorAll(".sort-btn").forEach(btn => {
    btn.classList.toggle("active", (btn as HTMLElement).dataset.sort === currentSortField);
  });
  const dirBtn = doc.getElementById("sort-dir-btn") as HTMLElement;
  if (dirBtn) {
    dirBtn.dataset.dir = currentSortDir;
    dirBtn.textContent = currentSortDir === "desc" ? "\u25BC" : "\u25B2";
    dirBtn.title = currentSortDir === "desc" ? "Descending" : "Ascending";
  }

  // If the dialog was opened by the Word integration, attach that active session.
  if (integrationIO) {
    const existingItems = (win as any)._instantCiteExistingItems ?? [];
    attachCitationSession(win, existingItems);
  }

  // Safety net: if the window is closed externally (X button, Alt+F4),
  // ensure integration callbacks are cleaned up so Zotero doesn't hang.
  win.addEventListener("unload", () => {
    if (win.location?.toString() === "about:blank") return;
    cancelIntegrationOf(win);
    clearPersistentDialogWindow(win);
    clearZoteroIntegrationWindow(win);
  });

  // Search — focus input immediately for fast UX
  const searchInput = doc.getElementById("search-input") as HTMLInputElement;
  searchInput?.focus();
  doc.getElementById("search-btn")?.addEventListener("click", () => performFullSearch(win));
  searchInput?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.ctrlKey) return;
    performFullSearch(win);
    // The list took the focus: the same key would press the button that has it now, "Back to search"
    if (doc.activeElement !== searchInput) e.preventDefault();
  });
  setupAdvancedSearch(win);
  bulk = setupBulk(win, bulkHost(win));

  searchInput?.addEventListener("beforeinput", e => noteReplacement(searchInput, e));

  // Debounced local search — instant results from My Library as user types
  searchInput?.addEventListener("change", () => syncPage(doc));
  searchInput?.addEventListener("input", (e) => {
    notePastedPage(searchInput.value, (e as InputEvent).inputType);
    // Another search begins: the page stays with the reference that has it
    if (replacesAll || !searchInput.value.trim()) givenPage = null;
    isFullSearchDone = false; // New typing resets full search state
    fullSearchSeq++;
    hideLoading(doc); // the results of a search under way will not be shown
    declined = [];
    followTyping(doc, "search-input");
    showPage(doc);
    clearRefusal(doc);
    if (!isLocalSearchEnabled()) return; // Disabled in settings
    if (localSearchTimer) clearTimeout(localSearchTimer);
    localSearchTimer = setTimeout(() => {
      if (!searchInput.value.trim() && onlyDocument(doc)) showCitedWorks(doc);
      else performLocalSearch(win);
    }, 500);
  });

  // Close / Cancel
  const closeDialog = () => {
    closeDialogWindow(win);
  };
  doc.getElementById("close-btn")?.addEventListener("click", closeDialog);
  doc.getElementById("cancel-btn")?.addEventListener("click", closeDialog);

  // Add to Library only (no cite) — works in both modes
  doc.getElementById("add-library-btn")?.addEventListener("click", () => {
    addSelectedToLibrary(doc);
  });

  // Merge selected references: library items and online results
  doc.getElementById("merge-btn")?.addEventListener("click", () => {
    handleMergeSelected(win, doc).catch((err) => {
      Zotero.log("[InstantCite] Merge could not be prepared: " + err);
      showMergeNote(doc, "Merge failed");
    });
  });

  // Add & Cite — in integration mode: cite in Word; in standalone: just add to library
  doc.getElementById("add-cite-btn")?.addEventListener("click", () => insertSelection(win, "button"));

  // Source tabs
  doc.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", (e) => {
      const source = (e.currentTarget as HTMLElement).dataset.source ?? "all";
      filterBySource(win, source);
    });
  });
  setupTabKeys(doc.querySelector(".source-tabs"));

  // Sort buttons (preference values already loaded above)
  doc.querySelectorAll(".sort-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const field = (btn as HTMLElement).dataset.sort ?? "relevance";
      doc.querySelectorAll(".sort-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      currentSortField = field;
      sortResults(win);
    });
  });

  // Sort direction toggle
  doc.getElementById("sort-dir-btn")?.addEventListener("click", () => {
    const dirBtn = doc.getElementById("sort-dir-btn") as HTMLElement;
    if (!dirBtn) return;
    currentSortDir = currentSortDir === "desc" ? "asc" : "desc";
    dirBtn.dataset.dir = currentSortDir;
    dirBtn.textContent = currentSortDir === "desc" ? "\u25BC" : "\u25B2";
    dirBtn.title = currentSortDir === "desc" ? "Descending" : "Ascending";
    sortResults(win);
  });

  // Year filter buttons (Google Scholar style) — filter results client-side
  doc.querySelectorAll(".year-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wasActive = btn.classList.contains("active");
      doc.querySelectorAll(".year-btn").forEach(b => b.classList.remove("active"));
      if (!wasActive) btn.classList.add("active");
      // Clear custom inputs when clicking a preset
      const fromInput = doc.getElementById("year-from") as HTMLInputElement;
      const toInput = doc.getElementById("year-to") as HTMLInputElement;
      if (fromInput) fromInput.value = "";
      if (toInput) toInput.value = "";
      markYearPresets(doc);
      // Re-filter displayed results
      applyFiltersAndRender(doc);
    });
  });

  // Set dynamic max year on custom range inputs
  const currentYear = String(new Date().getFullYear());
  const yearFrom = doc.getElementById("year-from") as HTMLInputElement;
  const yearTo = doc.getElementById("year-to") as HTMLInputElement;
  if (yearFrom) yearFrom.max = currentYear;
  if (yearTo) yearTo.max = currentYear;
  const onYearInputChange = () => {
    // Clear preset buttons when typing custom range
    doc.querySelectorAll(".year-btn").forEach(b => b.classList.remove("active"));
    markYearPresets(doc);
    applyFiltersAndRender(doc);
  };
  yearFrom?.addEventListener("input", onYearInputChange);
  yearTo?.addEventListener("input", onYearInputChange);

  // Source checkboxes — re-filter results client-side when toggled + persist selection
  doc.querySelectorAll(".source-checkbox").forEach((cb) => {
    cb.addEventListener("change", () => {
      saveSourceSelections(doc);
      applyFiltersAndRender(doc);
    });
  });

  // Open Access filter — re-filter on toggle
  doc.getElementById("oa-filter")?.addEventListener("change", () => {
    describeFilters(doc);
    applyFiltersAndRender(doc);
  });

  // Only the works the document cites; without a text, all of them
  doc.getElementById("document-filter")?.addEventListener("change", () => {
    if (!searchInput?.value.trim() && (onlyDocument(doc) || !resultsQuery)) {
      if (onlyDocument(doc)) return showCitedWorks(doc);
      currentResults = null;
      clearResults(doc);
      const el = doc.getElementById("results-count");
      if (el) el.textContent = "";
      return;
    }
    if (currentResults) applyFiltersAndRender(doc);
    else void performLocalSearch(win);
  });

  // Settings button (gear icon in footer)
  doc.getElementById("settings-btn")?.addEventListener("click", () => {
    openSettingsDialog(doc, () => {
      const { width, height } = getSearchDialogWindowSize();
      try { (win as any).resizeTo(width, height); } catch { /* ignore */ }
      // After settings saved, re-apply source selections
      restoreSourceSelections(doc);
      // Re-apply sort if changed
      currentSortField = getDefaultSort();
      currentSortDir = getDefaultSortDir();
      doc.querySelectorAll(".sort-btn").forEach(btn => {
        btn.classList.toggle("active", (btn as HTMLElement).dataset.sort === currentSortField);
      });
      const dirBtnEl = doc.getElementById("sort-dir-btn") as HTMLElement;
      if (dirBtnEl) {
        dirBtnEl.dataset.dir = currentSortDir;
        dirBtnEl.textContent = currentSortDir === "desc" ? "\u25BC" : "\u25B2";
      }
      if (currentResults) sortResults(win);
    });
  });

  // Keyboard shortcuts
  setupDialogKeys(win, {
    insert: () => insertSelection(win, "shift-enter"),
    remove: key => removeSelected(doc, key),
    move: (key, step) => reorderSelected(doc, key, step),
    restore: () => restoreRemoved(doc),
    documentFilter: () => toggleDocumentFilter(doc),
    filters: () => toggleFilters(doc, true),
    help: () => toggleShortcutHelp(doc),
  });
  doc.getElementById("help-btn")?.addEventListener("click", () => toggleShortcutHelp(doc));
  win.addEventListener("keydown", (e) => {
    // Handled by a panel open over the dialog, which may have closed itself already
    if (e.defaultPrevented || doc.querySelector(PANELS)) return;
    if (e.key === "Escape" && !e.repeat && !isComposing(e)) closeOnEscape(win);
    if (e.ctrlKey && e.key === "Enter") {
      e.preventDefault(); // Not also a press of the focused button
      if (!e.repeat && !isComposing(e)) insertSelection(win, "ctrl-enter");
    }
  });

  searchInput?.focus();
}

/** What the list mode needs of this dialog */
function bulkHost(win: Window): Parameters<typeof setupBulk>[1] {
  const doc = win.document;
  const search = () => doc.getElementById("search-input") as HTMLInputElement;
  return {
    isSelected: paper => [...selectedPapers.values()].some(p => sameWork(p, paper)),
    select(paper, on, page) {
      if (on) {
        const props = getCitationProps(paper.id);
        if (page && !props.locator && !originalCitationItems.has(paper.id)) setSearchedPage(paper.id, page);
        return setTicked(doc, paper.id, paper);
      }
      for (const [key, chosen] of [...selectedPapers]) {
        if (originalCitationItems.has(key) || !sameWork(chosen, paper)) continue;
        const props = getCitationProps(key);
        if (page && props.label === "page" && props.locator === page) props.locator = "";
        setTicked(doc, key);
      }
    },
    givePage: (paper, page) => { pageForChosen(doc, p => sameRecord(p, paper), page); },
    batch(change) {
      batching = true;
      try {
        change();
      } finally {
        batching = false;
        keepDetailFocus(doc, () => updateSelectionCount(doc));
      }
    },
    order(papers) {
      if (userOrdered.has(selectedPapers)) return;
      const rank = new Map(papers.map((p, i) => [p.id, i]));
      const entries = [...selectedPapers];
      const listed = ([key, p]: [string, PaperResult]) => rank.has(p.id) && !originalCitationItems.has(key);
      const sorted = entries.filter(listed).sort((a, b) => rank.get(a[1].id)! - rank.get(b[1].id)!);
      let next = 0;
      // The same Map: its identity says which citation it belongs to
      selectedPapers.clear();
      for (const entry of entries) {
        const [key, paper] = listed(entry) ? sorted[next++] : entry;
        selectedPapers.set(key, paper);
      }
    },
    searchText(text) {
      bulk?.close();
      // Pasted over the whole text, this is another search: the page stays with the reference that has it
      givenPage = null;
      search().value = text;
      pastedText = pastedReference(text);
      search().focus();
      void performFullSearch(win);
    },
    editText(text) {
      bulk?.close();
      search().value = text;
      pastedText = pastedReference(text);
      search().focus();
      search().select();
      const el = doc.getElementById("results-count");
      if (el) el.textContent = "Edit the text, then press Enter to search with it";
    },
    showBulk(on) {
      if (localSearchTimer) { clearTimeout(localSearchTimer); localSearchTimer = null; }
      // A search under way must not draw over the list, nor the list be left under a spinner
      fullSearchSeq++;
      hideLoading(doc);
      doc.querySelector(".dialog")?.classList.toggle("bulk-mode", on);
    },
    sources: () => [...getEnabledSources(doc)],
  };
}

/** The citations of the document arrive after the window opens: rank what is on screen again */
function followDocumentContext(win: Window) {
  const doc = win.document;
  stopFollowingContext?.();
  const update = () => {
    if ((win as any).closed) return;
    showContextStatus(doc);
    if (currentDocumentContext().status === "none") return;
    if (currentResults) renderCurrentResults(doc);
    else if (onlyDocument(doc)) showCitedWorks(doc);
    else void performLocalSearch(win);
  };
  stopFollowingContext = onDocumentContextChange(update);
  update();
}

const onlyDocument = (doc: Document) => !!(doc.getElementById("document-filter") as HTMLInputElement | null)?.checked;

/** What the filter of cited works can do now, in a word next to it */
function showContextStatus(doc: Document) {
  const { status, works } = currentDocumentContext();
  const box = doc.getElementById("document-filter") as HTMLInputElement | null;
  const note = doc.getElementById("document-status");
  const chip = doc.getElementById("document-chip");
  if (chip) chip.hidden = status === "none";
  if (box) {
    box.disabled = status !== "ready" || works.length === 0;
    if (box.disabled && status !== "loading") box.checked = false;
  }
  if (note) {
    note.textContent = status === "loading" ? "reading citations\u2026"
      : status === "unavailable" ? "citations not available"
      : status === "ready" ? String(works.length) : "";
  }
}

/** The filter without a text: everything the document cites, last cited first */
function showCitedWorks(doc: Document) {
  const papers = citedPapers();
  resultsQuery = "";
  currentResults = { papers, totalCount: papers.length, sourceCounts: {}, searchTimeMs: 0, errors: [] };
  selectSource(doc, "all");
  renderCurrentResults(doc);
  const el = doc.getElementById("results-count");
  if (el) el.textContent = papers.length + (papers.length === 1 ? " work" : " works") + " cited in this document";
}

function toggleDocumentFilter(doc: Document) {
  const box = doc.getElementById("document-filter") as HTMLInputElement | null;
  if (!box || box.disabled) return;
  box.click();
  announce(doc, box.checked ? "Only references cited in this document" : "All references");
}

/** Said to a screen reader; nothing moves */
function announce(doc: Document, text: string) {
  const el = doc.getElementById("announce");
  if (el) el.textContent = text;
}

/** This year, the two before it, and 5, 10 and 15 years back */
function setYearPresets(doc: Document) {
  const year = new Date().getFullYear();
  const back = [0, 1, 2, 5, 10, 15];
  doc.querySelectorAll<HTMLElement>(".year-btn").forEach((btn, i) => {
    btn.dataset.year = String(year - back[i]);
    btn.textContent = "Since " + (year - back[i]);
  });
  markYearPresets(doc);
}

function markYearPresets(doc: Document) {
  doc.querySelectorAll(".year-btn").forEach(b => b.setAttribute("aria-pressed", String(b.classList.contains("active"))));
  describeFilters(doc);
}

/** Folded away, the filters still say what they leave out */
function describeFilters(doc: Document) {
  const button = doc.getElementById("filters-toggle");
  if (!button) return;
  const boxes = doc.querySelectorAll(".source-checkbox");
  const on = getEnabledSources(doc).size;
  const { from, to } = getYearFilter(doc);
  const limits = [
    from && to ? (from === to ? String(from) : from + "\u2013" + to) : from ? "since " + from : to ? "until " + to : "",
    (doc.getElementById("oa-filter") as HTMLInputElement | null)?.checked ? "open access" : "",
  ].filter(Boolean);
  const open = button.getAttribute("aria-expanded") === "true";
  button.textContent = [on === boxes.length ? "All sources" : on + " of " + boxes.length + " sources", ...limits].join(" \u00b7 ")
    + (open ? " \u25b4" : " \u25be");
  // These hide results: seen also when folded
  button.classList.toggle("active", limits.length > 0 || on === 0);
}

function openFilters(doc: Document, open: boolean) {
  const panel = doc.getElementById("filters-panel");
  if (!panel) return;
  panel.hidden = !open;
  doc.getElementById("filters-toggle")?.setAttribute("aria-expanded", String(open));
  describeFilters(doc);
}

function toggleFilters(doc: Document, byKey = false) {
  const panel = doc.getElementById("filters-panel");
  // The list mode does not use them
  if (!panel || doc.querySelector(".dialog.bulk-mode")) return;
  const open = panel.hidden;
  const inside = panel.contains(doc.activeElement);
  openFilters(doc, open);
  setPref("filtersOpen", open);
  if (open && byKey) (panel.querySelector("input, button") as HTMLElement | null)?.focus();
  else if (!open && inside) (doc.getElementById(byKey ? "search-input" : "filters-toggle"))?.focus();
}

/** A window resized by hand opens at that size the next time */
function rememberSize(win: Window) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const save = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    // Maximized or full screen is not a size to come back to
    const state = (win as any).windowState;
    if (state === 1 || state === 4 || !win.innerWidth || !win.innerHeight) return;
    setPref("searchDialogWidth", win.innerWidth);
    setPref("searchDialogHeight", win.innerHeight);
  };
  win.addEventListener("resize", () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, 400);
  });
  win.addEventListener("unload", () => { if (timer) save(); });
}

export type InsertTrigger = "button" | "ctrl-enter" | "shift-enter";

/** The one way the selection goes into the document, or into the library when there is no citation */
function insertSelection(win: Window, trigger: InsertTrigger) {
  const doc = win.document;
  const session = integrationIO;
  if (win.closed || (session && citingIO === session)) return;
  Zotero.log("[InstantCite] Insert by " + trigger + ": integrationIO=" + !!session + " selected=" + selectedPapers.size);
  if ((win as any)._instantCitePendingCitation && (!session || !integrationAcceptCb)) {
    Zotero.log("[InstantCite] Insert blocked: Word citation IO is not attached yet");
    setPendingCitationUi(doc);
    return;
  }
  // The citation being edited is not in the selection yet: sending it now would drop its references
  if (existingCitationLoadTimer) return;
  syncPage(doc);
  // The button outside a citation also closes an empty dialog; Shift+Enter never does
  if (selectedPapers.size === 0 && (session || trigger === "shift-enter")) {
    showNothingSelected(doc);
    return;
  }
  // What is still being looked up is not part of this insertion
  bulk?.cancel();
  const failed = (err: unknown) => {
    Zotero.log("[InstantCite] Insert error: " + err);
    setCiteButton(doc, "Retry", { color: "#d32f2f" });
  };
  if (session && integrationAcceptCb) addAndCiteSelected(win, integrationAcceptCb).catch(failed);
  else addSelectedAndClose(win).catch(failed);
}

/** A short message where the number of selected references stands */
function footerNote(doc: Document, text: string) {
  const el = doc.getElementById("selection-count");
  if (!el) return;
  el.textContent = text;
  if (noteTimer) clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    noteTimer = null;
    escapeWarned = null;
    el.textContent = selectedPapers.size + " selected";
  }, 4000);
}

/** Two or more references the user chose are not thrown away by one key */
function closeOnEscape(win: Window) {
  const chosen = [...selectedPapers.keys()].filter(k => !originalCitationItems.has(k));
  const state = JSON.stringify([...selectedPapers.keys()]);
  if (chosen.length >= 2 && escapeWarned !== state) {
    escapeWarned = state;
    footerNote(win.document, "Press Esc again to discard " + chosen.length + " references");
    return;
  }
  closeDialogWindow(win);
}

function reorderSelected(doc: Document, key: string, step: -1 | 1) {
  if (selectionInUse(doc)) return;
  // A citation already in the document stays sorted by its style unless it was not sorted before
  if (originalCitationItems.size > 0 && integrationIO?.sortable && !integrationIO.citation?.properties?.unsorted) {
    footerNote(doc, "This citation is sorted by its style");
    return;
  }
  if (!moveSelected(selectedPapers, key, step, k => originalCitationItems.has(k))) return;
  userOrdered.add(selectedPapers);
  markCitationChanged();
  updateSelectionCount(doc);
  announce(doc, "Moved to position " + ([...selectedPapers.keys()].indexOf(key) + 1) + " of " + selectedPapers.size);
}

function restoreRemoved(doc: Document) {
  if (selectionInUse(doc)) return;
  let last = removed.pop();
  while (last && (last.selection !== selectedPapers || selectedPapers.has(last.key))) last = removed.pop();
  if (!last) return;
  const { key, paper, index } = last;
  declined = declined.filter(p => p !== paper);
  const entries = [...selectedPapers];
  entries.splice(index, 0, [key, paper]);
  selectedPapers.clear();
  for (const [k, p] of entries) selectedPapers.set(k, p);
  setTicked(doc, key, paper);
  syncExistingCards(doc);
  const row = Array.from(doc.querySelectorAll<HTMLElement>(".citation-detail-row")).find(r => r.dataset.paperKey === key);
  row?.querySelector<HTMLElement>(".citation-detail-remove")?.focus();
}

/** Load existing citation items when editing an existing citation in Word.
 *  Creates a SEPARATE persistent container above results-container so existing
 *  items remain visible even after the user performs a search. */
function loadExistingCitationItems(win: Window, doc: Document, io: any, existingItemsArg?: any[]) {
  const existingItems = existingItemsArg ?? (win as any)._instantCiteExistingItems ?? io?.citation?.citationItems ?? [];
  Zotero.log("[InstantCite] Existing citation items: " + existingItems.length);
  if (existingItems.length === 0) return;

  const resultsContainer = doc.getElementById("results-container");
  if (!resultsContainer) return;

  // Create a persistent container ABOVE results-container that won't be cleared by searches
  let container = doc.getElementById("existing-items-container");
  if (!container) {
    container = doc.createElement("div");
    container.id = "existing-items-container";
    container.className = "existing-items-container";
    resultsContainer.parentNode!.insertBefore(container, resultsContainer);
  }
  container.textContent = "";

  const header = doc.createElement("div");
  header.className = "existing-citation-header";
  header.textContent = "Current citation (" + existingItems.length + " reference" + (existingItems.length > 1 ? "s" : "") + ") \u2014 uncheck to remove:";
  container.appendChild(header);

  for (const [index, citItem] of existingItems.entries()) {
    const itemId = citItem.id ?? citItem.itemID;
    const zoteroItem = getLibraryItem(itemId);
    const paperKey = occurrenceKey(zoteroItem ? "zotero:" + itemId : "document:" + index);
    originalCitationItems.set(paperKey, { item: citItem, index });
    citationPropsMap.set(paperKey, citationPropsFromItem(citItem));

    // Not in this library (cited by a co-author, or deleted): Zotero keeps it in
    // the document, so it stays in the citation too.
    if (!zoteroItem) {
      Zotero.log("[InstantCite] Reference kept from the document, id=" + itemId);
      container.appendChild(createDocumentReferenceCard(doc, paperKey, citItem));
      continue;
    }

    try {
      const card = doc.createElement("div");
      card.className = "result-card selected existing-item-card";

      const checkbox = doc.createElement("input") as HTMLInputElement;
      checkbox.type = "checkbox";
      checkbox.className = "result-checkbox";
      checkbox.checked = true;
      card.appendChild(checkbox);

      const content = doc.createElement("div");
      content.className = "result-content";

      const itemType = zoteroItem.itemType as string;
      const isBook = itemType === "book" || itemType === "bookSection";

      // --- Title ---
      const titleVal = (zoteroItem.getField("title") as string) || "";
      const titleDiv = doc.createElement("div");
      titleDiv.className = "result-title";
      titleDiv.textContent = titleVal || "Untitled";
      content.appendChild(titleDiv);

      // --- Authors (full list) ---
      const creators = zoteroItem.getCreators();
      const authorNames = (creators || [])
        .filter((c: any) => {
          const authorTypeID = Zotero.CreatorTypes.getID("author");
          return c.creatorTypeID === authorTypeID || !c.creatorTypeID;
        })
        .map((c: any) => c.fieldMode === 1 ? c.lastName : (c.firstName ? c.firstName + " " + c.lastName : c.lastName))
        .filter((n: string) => n && n.trim() !== "");
      if (authorNames.length > 0) {
        const authorsDiv = doc.createElement("div");
        authorsDiv.className = "result-authors";
        authorsDiv.textContent = authorNames.join(", ");
        content.appendChild(authorsDiv);
      }

      // --- Full citation fields (read-only display, type-aware) ---
      const date = (zoteroItem.getField("date") as string) || "";
      content.appendChild(renderCitationFieldsBlock(doc, buildCitationFieldsDisplay(zoteroItem)));

      // --- Abstract (visible preview + expandable) ---
      const abstractVal = (zoteroItem.getField("abstractNote") as string) || "";
      if (abstractVal) {
        const PREVIEW_LEN = 200;
        const isLong = abstractVal.length > PREVIEW_LEN;

        const abstractDiv = doc.createElement("div");
        abstractDiv.className = "result-abstract";
        abstractDiv.textContent = isLong
          ? abstractVal.slice(0, PREVIEW_LEN) + "..."
          : abstractVal;
        content.appendChild(abstractDiv);

        if (isLong) {
          const toggle = doc.createElement("button");
          toggle.className = "abstract-toggle";
          toggle.textContent = "Show full abstract";
          let expanded = false;
          toggle.addEventListener("click", (e) => {
            e.stopPropagation();
            expanded = !expanded;
            abstractDiv.textContent = expanded ? abstractVal : abstractVal.slice(0, PREVIEW_LEN) + "...";
            toggle.textContent = expanded ? "Show less" : "Show full abstract";
          });
          content.appendChild(toggle);
        }
      }

      // --- Extra field (PMID, etc.) ---
      const extraVal = (zoteroItem.getField("extra") as string) || "";
      if (extraVal) {
        const extraDiv = doc.createElement("div");
        extraDiv.className = "result-identifiers";
        extraDiv.textContent = extraVal.replace(/\n/g, " \u2022 ");
        content.appendChild(extraDiv);
      }

      // --- Action buttons ---
      const actions = doc.createElement("div");
      actions.className = "result-actions";

      const editBtn = doc.createElement("button");
      editBtn.className = "action-btn";
      editBtn.textContent = "Edit";
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        try {
          openEditDialog(doc, zoteroItem, card);
        } catch (err) {
          Zotero.log("[InstantCite] openEditDialog error: " + err);
        }
      });
      actions.appendChild(editBtn);

      const autoUpdateBtn = doc.createElement("button");
      autoUpdateBtn.className = "action-btn";
      autoUpdateBtn.textContent = "AutoUpdate";
      actions.appendChild(autoUpdateBtn);

      const doiVal = (zoteroItem.getField("DOI") as string) || "";
      if (doiVal) {
        const openBtn = doc.createElement("button");
        openBtn.className = "action-btn";
        openBtn.textContent = "Open in Browser";
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          Zotero.launchURL("https://doi.org/" + doiVal);
        });
        actions.appendChild(openBtn);
      }

      content.appendChild(actions);

      // --- Source tag ---
      const tag = doc.createElement("div");
      tag.className = "result-sources";
      tag.textContent = "Already in citation \u2022 " + itemType;
      content.appendChild(tag);

      card.appendChild(content);

      // Pre-select this item — build a complete PaperResult from Zotero data
      const journalVal = isBook
        ? ((zoteroItem.getField("publisher") as string) || "")
        : ((zoteroItem.getField("publicationTitle") as string) || "");
      const isbnVal = (zoteroItem.getField("ISBN") as string) || "";
      const abstractVal2 = (zoteroItem.getField("abstractNote") as string) || "";
      const extraForPaper = (zoteroItem.getField("extra") as string) || "";
      const pmidMatch = extraForPaper.match(/PMID:\s*(\d+)/);
      const fakePaper: PaperResult = {
        id: paperKey,
        title: titleVal,
        authors: authorNames.map((n: string) => ({ name: n })),
        year: parseInt(date?.match(/\b\d{4}\b/)?.[0] || "0", 10),
        doi: (zoteroItem.getField("DOI") as string) || undefined,
        journal: journalVal || undefined,
        isbn: isbnVal || undefined,
        pmid: pmidMatch ? pmidMatch[1] : undefined,
        abstract: abstractVal2 || undefined,
        isOpenAccess: false,
        sources: ["Zotero"],
        _zoteroItemId: itemId,
      } as any;

      // Wire up AutoUpdate button (needs fakePaper)
      autoUpdateBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleAutoUpdate(fakePaper, card);
      });

      wireExistingCard(doc, card, checkbox, paperKey, fakePaper);
      container.appendChild(card);
    } catch (err) {
      Zotero.log("[InstantCite] Error loading citation item: " + err);
      container.appendChild(createDocumentReferenceCard(doc, paperKey, citItem));
    }
  }

  updateSelectionCount(doc);
}

/** The library item with this id, or null when Zotero has none or cannot give it */
function getLibraryItem(id: unknown): any {
  if (!id) return null;
  try {
    return Zotero.Items.get(id as number) || null;
  } catch (err) {
    Zotero.log("[InstantCite] Item " + id + " could not be read: " + err);
    return null;
  }
}

/** The first occurrence keeps the plain key, the following ones get a number */
function occurrenceKey(base: string): string {
  let key = base;
  for (let n = 2; originalCitationItems.has(key); n++) key = base + "#" + n;
  return key;
}

function citationPropsFromItem(item: Record<string, any>): CitationProps {
  return {
    locator: item.locator || "",
    label: item.label || "page",
    prefix: item.prefix || "",
    suffix: item.suffix || "",
    suppressAuthor: !!(item["suppress-author"] || item.suppressAuthor),
  };
}

/** The original item with only the properties the user changed, so nothing else in it is lost */
function applyCitationProps(item: Record<string, any>, props: CitationProps): Record<string, any> {
  const before = citationPropsFromItem(item);
  const result = { ...item };
  if (props.locator !== before.locator || props.label !== before.label) {
    if (props.locator) {
      result.locator = props.locator;
      result.label = props.label || "page";
    } else {
      delete result.locator;
      delete result.label;
    }
  }
  for (const name of ["prefix", "suffix"] as const) {
    if (props[name] === before[name]) continue;
    if (props[name]) result[name] = props[name];
    else delete result[name];
  }
  if (props.suppressAuthor !== before.suppressAuthor) {
    delete result.suppressAuthor;
    delete result["suppress-author"];
    if (props.suppressAuthor) result["suppress-author"] = true;
  }
  return result;
}

/** What sets apart two citations of the same work; empty when there is nothing */
function citationPropsSignature(props?: CitationProps): string {
  if (!props) return "";
  const parts = [props.locator && props.label + " " + props.locator, props.prefix, props.suffix, props.suppressAuthor];
  return parts.some(Boolean) ? JSON.stringify(parts) : "";
}

/** The same for a selected entry, with the properties the panel does not show */
function occurrenceSignature(key: string): string {
  const item = originalCitationItems.get(key)?.item ?? {};
  const hidden = ["author-only", "locator-date", "infix"].map(name => item[name] || "");
  const shown = citationPropsSignature(citationPropsMap.get(key));
  return shown || hidden.some(Boolean) ? JSON.stringify([shown, ...hidden]) : "";
}

/** Checkbox and card clicks of a reference already in the citation; it starts selected */
function wireExistingCard(
  doc: Document, card: HTMLElement, checkbox: HTMLInputElement, paperKey: string, paper: PaperResult,
) {
  card.dataset.paperKey = paperKey;
  checkbox.setAttribute("aria-label", "Keep in the citation: " + paper.title);
  selectedPapers.set(paperKey, paper);
  const update = () => {
    card.classList.toggle("selected", checkbox.checked);
    if (checkbox.checked) selectedPapers.set(paperKey, paper);
    else {
      selectedPapers.delete(paperKey);
      declined.push(paper);
    }
    markCitationChanged();
    updateSelectionCount(doc);
  };
  checkbox.addEventListener("click", (e) => {
    e.stopPropagation();
    update();
  });
  // Single click on card toggles checkbox (but not on buttons/inputs)
  card.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "BUTTON" || target.tagName === "INPUT") return;
    checkbox.checked = !checkbox.checked;
    update();
  });
}

/** Card of a reference that exists only in the document: it can be kept or removed, not edited or imported */
function createDocumentReferenceCard(doc: Document, paperKey: string, citItem: Record<string, any>): HTMLElement {
  const data = citItem.itemData ?? citItem.cslItemData ?? {};
  const authors = (Array.isArray(data.author) ? data.author : [])
    .map((a: any) => a?.literal || [a?.given, a?.family].filter(Boolean).join(" "))
    .filter(Boolean) as string[];
  const year = String(data.issued?.["date-parts"]?.[0]?.[0] ?? data.issued?.raw ?? "");
  const title = String(data.title || "Reference without details in the document");

  const card = doc.createElement("div");
  card.className = "result-card selected existing-item-card";
  const checkbox = doc.createElement("input") as HTMLInputElement;
  checkbox.type = "checkbox";
  checkbox.className = "result-checkbox";
  checkbox.checked = true;
  card.appendChild(checkbox);

  const content = doc.createElement("div");
  content.className = "result-content";
  const addLine = (className: string, text: string) => {
    const div = doc.createElement("div");
    div.className = className;
    div.textContent = text;
    content.appendChild(div);
  };
  addLine("result-title", title);
  if (authors.length > 0) addLine("result-authors", authors.join(", "));
  content.appendChild(renderCitationFieldsBlock(doc, [
    { label: "Date", value: year },
    { label: "Published in", value: String(data["container-title"] || data.publisher || "") },
    { label: "DOI", value: String(data.DOI || "") },
  ]));
  addLine("result-sources", "Already in citation \u2022 reference from the document, not in your library");
  card.appendChild(content);

  wireExistingCard(doc, card, checkbox, paperKey, {
    id: paperKey,
    title,
    authors: authors.map(name => ({ name })),
    year: parseInt(year.match(/\b\d{4}\b/)?.[0] || "0", 10),
    isOpenAccess: false,
    sources: [],
    doi: data.DOI ? String(data.DOI) : undefined,
    pmid: data.PMID ? String(data.PMID) : undefined,
    isbn: data.ISBN ? String(data.ISBN) : undefined,
    _documentReference: true,
  } as any);
  return card;
}

// ──────────────────────────────────────────────────────────────────────────
// Edit-dialog helpers (item types, field maps, author parsing)
// ──────────────────────────────────────────────────────────────────────────

/**
 * Common Zotero item types — pinned to the top of the dropdown so the most-
 * used choices stay one click away. The rest of Zotero's types (bill, hearing,
 * presentation, dataset, audioRecording, etc.) are appended dynamically by
 * `getItemTypeOptions()` so we never silently drop a type the user might need.
 */
const COMMON_ITEM_TYPES: Array<{ value: string; label: string }> = [
  { value: "journalArticle", label: "Journal Article" },
  { value: "book", label: "Book" },
  { value: "bookSection", label: "Book Section" },
  { value: "conferencePaper", label: "Conference Paper" },
  { value: "report", label: "Report" },
  { value: "thesis", label: "Thesis" },
  { value: "webpage", label: "Web Page" },
  { value: "document", label: "Document" },
  { value: "letter", label: "Letter" },
  { value: "newspaperArticle", label: "Newspaper Article" },
  { value: "magazineArticle", label: "Magazine Article" },
  { value: "encyclopediaArticle", label: "Encyclopedia Article" },
  { value: "preprint", label: "Preprint" },
  { value: "patent", label: "Patent" },
  { value: "statute", label: "Statute" },
  { value: "bill", label: "Bill" },
  { value: "case", label: "Case" },
  { value: "hearing", label: "Hearing" },
];

/**
 * Build the full list of item types: COMMON_ITEM_TYPES first (pinned),
 * followed by every other Zotero type alphabetically by localized label.
 * Falls back to just the common list in test environments where Zotero is unavailable.
 */
function getItemTypeOptions(): Array<{ value: string; label: string }> {
  const result: Array<{ value: string; label: string }> = [...COMMON_ITEM_TYPES];
  const pinned = new Set(COMMON_ITEM_TYPES.map(t => t.value));

  try {
    if (typeof Zotero === "undefined" || !Zotero.ItemTypes?.getTypes) return result;
    const allTypes = Zotero.ItemTypes.getTypes() as Array<{ id: number; name: string }>;
    const extras: Array<{ value: string; label: string }> = [];
    for (const t of allTypes) {
      if (pinned.has(t.name)) continue;
      // Skip the "attachment" / "note" / "annotation" pseudo-types — they
      // aren't user-creatable references, just internal child item kinds.
      if (t.name === "attachment" || t.name === "note" || t.name === "annotation") continue;
      let label = t.name;
      try { label = Zotero.ItemTypes.getLocalizedString(t.id) || t.name; } catch { /* fallback to raw */ }
      extras.push({ value: t.name, label });
    }
    extras.sort((a, b) => a.label.localeCompare(b.label));
    result.push(...extras);
  } catch (err) {
    if (typeof Zotero !== "undefined") {
      Zotero.log("[InstantCite] getItemTypeOptions dynamic lookup failed: " + err);
    }
  }

  return result;
}

/** Field definition for the dynamic part of the edit form */
interface EditableField {
  label: string;
  zoteroField: string;
  isMultiline?: boolean;
}

/** Fields to skip in dynamic field generation (handled separately in the edit dialog) */
const SKIP_FIELDS = new Set(["title", "date", "abstractNote"]);

/** Fields that should use a multiline textarea */
const MULTILINE_FIELDS = new Set(["abstractNote", "extra"]);

/** Priority order for common fields (lower = earlier in the form). Unlisted fields default to 50. */
const FIELD_PRIORITY: Record<string, number> = {
  publicationTitle: 1, bookTitle: 1, publisher: 2, place: 3,
  volume: 5, issue: 6, pages: 7, numPages: 7,
  edition: 8, series: 9, section: 10,
  DOI: 20, ISBN: 21, ISSN: 22,
  language: 30, url: 35, accessDate: 36,
  rights: 40, extra: 45,
  abstractNote: 99,
};

/**
 * Return the editable fields appropriate for a given item type.
 * Uses Zotero.ItemFields API to dynamically get valid fields for ANY item type,
 * so we never miss types like bill, hearing, presentation, etc.
 */
function getFieldsForType(itemType: string): EditableField[] {
  try {
    const typeID = Zotero.ItemFields ? Zotero.ItemTypes.getID(itemType) : null;
    if (typeID && Zotero.ItemFields.getItemTypeFields) {
      const fieldIDs: number[] = Zotero.ItemFields.getItemTypeFields(typeID);
      const fields: EditableField[] = [];
      for (const fid of fieldIDs) {
        const fieldName = Zotero.ItemFields.getName(fid);
        if (!fieldName || SKIP_FIELDS.has(fieldName)) continue;
        // Skip type-specific aliases of base fields already handled statically
        // (e.g. caseName→title, dateDecided→date, nameOfAct→title)
        try {
          const baseID = Zotero.ItemFields.getBaseIDFromTypeAndField(typeID, fid);
          if (baseID) {
            const baseName = Zotero.ItemFields.getName(baseID);
            if (baseName && SKIP_FIELDS.has(baseName)) continue;
          }
        } catch { /* getBaseIDFromTypeAndField may not exist — proceed */ }
        const localizedName = Zotero.ItemFields.getLocalizedString(fid) || fieldName;
        fields.push({
          label: localizedName,
          zoteroField: fieldName,
          isMultiline: MULTILINE_FIELDS.has(fieldName),
        });
      }
      // Sort fields by priority (publication info first, identifiers, then misc)
      fields.sort((a, b) => (FIELD_PRIORITY[a.zoteroField] ?? 50) - (FIELD_PRIORITY[b.zoteroField] ?? 50));
      // Always add abstractNote at the end
      fields.push({ label: "Abstract", zoteroField: "abstractNote", isMultiline: true });
      return fields;
    }
  } catch (err) {
    if (typeof Zotero !== "undefined") {
      Zotero.log("[InstantCite] getFieldsForType dynamic lookup failed: " + err);
    }
  }

  // Fallback for test environment or if API unavailable
  return getFieldsForTypeFallback(itemType);
}

/** Static fallback field lists (used in tests or if Zotero API unavailable) */
function getFieldsForTypeFallback(itemType: string): EditableField[] {
  switch (itemType) {
    case "book":
      return [
        { label: "Publisher", zoteroField: "publisher" },
        { label: "Place", zoteroField: "place" },
        { label: "ISBN", zoteroField: "ISBN" },
        { label: "Edition", zoteroField: "edition" },
        { label: "# of Pages", zoteroField: "numPages" },
        { label: "Series", zoteroField: "series" },
        { label: "Language", zoteroField: "language" },
        { label: "DOI", zoteroField: "DOI" },
        { label: "URL", zoteroField: "url" },
        { label: "Abstract", zoteroField: "abstractNote", isMultiline: true },
      ];
    case "bookSection":
      return [
        { label: "Book Title", zoteroField: "bookTitle" },
        { label: "Publisher", zoteroField: "publisher" },
        { label: "Place", zoteroField: "place" },
        { label: "Pages", zoteroField: "pages" },
        { label: "ISBN", zoteroField: "ISBN" },
        { label: "Language", zoteroField: "language" },
        { label: "DOI", zoteroField: "DOI" },
        { label: "URL", zoteroField: "url" },
        { label: "Abstract", zoteroField: "abstractNote", isMultiline: true },
      ];
    default:
      return [
        { label: "Journal / Publication", zoteroField: "publicationTitle" },
        { label: "Volume", zoteroField: "volume" },
        { label: "Issue", zoteroField: "issue" },
        { label: "Pages", zoteroField: "pages" },
        { label: "Language", zoteroField: "language" },
        { label: "DOI", zoteroField: "DOI" },
        { label: "URL", zoteroField: "url" },
        { label: "Abstract", zoteroField: "abstractNote", isMultiline: true },
      ];
  }
}

/** Safely read a Zotero item field (returns "" on error) */
function safeGetField(zoteroItem: any, field: string): string {
  try {
    return (zoteroItem.getField(field) as string) || "";
  } catch {
    return "";
  }
}

/** Append a label + input row to a form container */
function appendFieldRow(
  doc: Document,
  container: HTMLElement,
  inputMap: Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
  label: string,
  field: string,
  value: string,
) {
  const row = doc.createElement("div");
  row.className = "edit-modal-row";
  const lbl = doc.createElement("label");
  lbl.className = "edit-modal-label";
  lbl.textContent = label;
  row.appendChild(lbl);
  const input = doc.createElement("input") as HTMLInputElement;
  input.type = "text";
  input.className = "edit-modal-input";
  input.value = value;
  row.appendChild(input);
  container.appendChild(row);
  inputMap.set(field, input);
}

/**
 * Serialize Zotero creators array to a comma-separated string.
 * Corporate authors (fieldMode === 1) are wrapped in {braces}.
 */
function creatorsToString(creators: any[]): string {
  if (!creators || creators.length === 0) return "";
  return creators
    .map((c: any) => {
      if (c.fieldMode === 1) {
        // Corporate/institutional author
        return "{" + (c.lastName || "") + "}";
      }
      // Personal author: "LastName, FirstName"
      const first = c.firstName || "";
      const last = c.lastName || "";
      return first ? last + ", " + first : last;
    })
    .filter((n: string) => n.trim() !== "" && n !== "{}")
    .join("; ");
}

/**
 * Filter creators array to a specific type (e.g., "author", "editor").
 * Handles both creatorType (string) and creatorTypeID (number) formats.
 */
function creatorsOfType(creators: any[], type: string): any[] {
  return creators.filter((c: any) => {
    try {
      if (c.creatorType === type) return true;
      if (c.creatorTypeID !== undefined) {
        return Zotero.CreatorTypes.getName(c.creatorTypeID) === type;
      }
      return type === "author"; // default to author if no type info
    } catch {
      return type === "author";
    }
  });
}

/**
 * Parse a semicolon-separated creator string into structured objects.
 * Format: "LastName, FirstName; LastName, FirstName; {Corporate Name}"
 * Names in {braces} become corporate creators (fieldMode=1).
 */
function parseCreatorString(str: string): Array<{ firstName: string; lastName: string; fieldMode?: number }> {
  if (!str.trim()) return [];

  const parts: string[] = [];
  let current = "";
  let braceDepth = 0;
  for (const ch of str) {
    if (ch === "{") { braceDepth++; current += ch; }
    else if (ch === "}") { braceDepth = Math.max(0, braceDepth - 1); current += ch; }
    else if (ch === ";" && braceDepth === 0) { parts.push(current.trim()); current = ""; }
    else { current += ch; }
  }
  if (current.trim()) parts.push(current.trim());

  const results: Array<{ firstName: string; lastName: string; fieldMode?: number }> = [];
  for (const part of parts) {
    if (!part) continue;
    const corpMatch = part.match(/^\{(.+)\}$/);
    if (corpMatch) {
      results.push({ firstName: "", lastName: corpMatch[1].trim(), fieldMode: 1 });
    } else if (part.includes(",")) {
      const commaIdx = part.indexOf(",");
      results.push({ firstName: part.substring(commaIdx + 1).trim(), lastName: part.substring(0, commaIdx).trim() });
    } else {
      results.push({ firstName: "", lastName: part.trim() });
    }
  }
  return results;
}

/**
 * Clear all creators on a Zotero item and rebuild from authors + editors strings.
 * Preserves corporate author syntax ({braces}).
 */
function parseAndSetAllCreators(zoteroItem: any, authorsStr: string, editorsStr: string) {
  // Translators, contributors and other roles are not in the form: keep them.
  const old = zoteroItem.getCreators();
  const shown = new Set([...creatorsOfType(old, "author"), ...creatorsOfType(old, "editor")]);
  const others = old.filter((c: any) => !shown.has(c));
  const oldCount = old.length;
  for (let i = oldCount - 1; i >= 0; i--) {
    zoteroItem.removeCreator(i);
  }

  const authorTypeID = Zotero.CreatorTypes.getID("author");
  const editorTypeID = Zotero.CreatorTypes.getID("editor");

  let idx = 0;
  for (const c of parseCreatorString(authorsStr)) {
    zoteroItem.setCreator(idx++, { ...c, creatorTypeID: authorTypeID });
  }
  for (const c of parseCreatorString(editorsStr)) {
    zoteroItem.setCreator(idx++, { ...c, creatorTypeID: editorTypeID });
  }
  for (const c of others) zoteroItem.setCreator(idx++, c);
}

/**
 * Open a modal edit dialog for a Zotero item.
 * All citation fields are shown as a form. Enter/OK saves, Escape cancels.
 * After saving, the card in the parent dialog is refreshed.
 */
function openEditDialog(doc: Document, zoteroItem: any, card: HTMLElement) {
  let currentItemType = zoteroItem.itemType as string;

  // Separate authors from editors — corporate names wrapped in {braces}
  const creators = zoteroItem.getCreators();
  const authorStr = creatorsToString(creatorsOfType(creators, "author"));
  const editorStr = creatorsToString(creatorsOfType(creators, "editor"));

  // --- Build modal overlay ---
  const overlay = doc.createElement("div");
  overlay.className = "edit-overlay";

  const modal = doc.createElement("div");
  modal.className = "edit-modal";

  // Header
  const modalHeader = doc.createElement("div");
  modalHeader.className = "edit-modal-header";
  modalHeader.textContent = "Edit Reference";
  modal.appendChild(modalHeader);

  // Form
  const form = doc.createElement("div");
  form.className = "edit-modal-form";
  const inputMap = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();

  // --- Item type selector (custom dropdown — native <select> popup broken in Gecko 140 XHTML dialogs) ---
  const typeRow = doc.createElement("div");
  typeRow.className = "edit-modal-row";
  const typeLabel = doc.createElement("label");
  typeLabel.className = "edit-modal-label";
  typeLabel.textContent = "Item Type";
  typeRow.appendChild(typeLabel);

  let typeUserChanged = false;

  // Build options list: pinned common types + every other Zotero type alphabetically.
  // If the current item's type isn't in either list (custom/legacy type), prepend it
  // so it doesn't silently disappear from the dropdown.
  const dynamicTypes = getItemTypeOptions();
  const knownTypes = new Set(dynamicTypes.map(t => t.value));
  const allTypeOptions: Array<{ value: string; label: string }> = [];
  if (!knownTypes.has(currentItemType)) {
    let label = currentItemType;
    try {
      const typeId = Zotero.ItemTypes.getID(currentItemType) as number;
      label = Zotero.ItemTypes.getLocalizedString(typeId) || currentItemType;
    } catch { /* fallback */ }
    allTypeOptions.push({ value: currentItemType, label });
  }
  allTypeOptions.push(...dynamicTypes);

  // Custom dropdown wrapper
  const typeDropdown = doc.createElement("div");
  typeDropdown.className = "custom-select";

  const typeTrigger = doc.createElement("button");
  typeTrigger.type = "button";
  typeTrigger.className = "custom-select-trigger";
  const currentOpt = allTypeOptions.find(t => t.value === currentItemType);
  typeTrigger.textContent = currentOpt?.label ?? currentItemType;
  typeDropdown.appendChild(typeTrigger);

  const typeList = doc.createElement("div");
  typeList.className = "custom-select-options";
  typeList.style.display = "none";

  // Fake select to keep the same interface for save logic
  const typeSelect = { value: currentItemType } as { value: string; _listeners: Array<() => void> };
  (typeSelect as any)._listeners = [] as Array<() => void>;
  const typeSelectAddListener = (_: string, fn: () => void) => { (typeSelect as any)._listeners.push(fn); };
  const fireTypeChange = () => { for (const fn of (typeSelect as any)._listeners) fn(); };

  for (const t of allTypeOptions) {
    const optBtn = doc.createElement("button");
    optBtn.type = "button";
    optBtn.className = "custom-select-option" + (t.value === currentItemType ? " selected" : "");
    optBtn.textContent = t.label;
    optBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      typeSelect.value = t.value;
      typeTrigger.textContent = t.label;
      typeList.style.display = "none";
      typeList.querySelectorAll(".custom-select-option").forEach(o => o.classList.remove("selected"));
      optBtn.classList.add("selected");
      typeUserChanged = true;
      fireTypeChange();
    });
    typeList.appendChild(optBtn);
  }

  typeTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = typeList.style.display !== "none";
    typeList.style.display = isOpen ? "none" : "block";
  });

  // Close dropdown on outside click
  overlay.addEventListener("click", () => { typeList.style.display = "none"; });

  typeDropdown.appendChild(typeList);
  typeRow.appendChild(typeDropdown);
  form.appendChild(typeRow);

  // --- Title ---
  appendFieldRow(doc, form, inputMap, "Title", "title", (zoteroItem.getField("title") as string) || "");

  // --- Authors ---
  const authorsRow = doc.createElement("div");
  authorsRow.className = "edit-modal-row";
  const authorsLabel = doc.createElement("label");
  authorsLabel.className = "edit-modal-label";
  authorsLabel.textContent = "Authors";
  authorsRow.appendChild(authorsLabel);
  const authorsInput = doc.createElement("input") as HTMLInputElement;
  authorsInput.type = "text";
  authorsInput.className = "edit-modal-input";
  authorsInput.value = authorStr;
  authorsInput.placeholder = "Nume, Prenume; Nume, Prenume; {Autor Instituțional}";
  authorsRow.appendChild(authorsInput);
  const authorsHint = doc.createElement("div");
  authorsHint.className = "edit-modal-hint";
  authorsHint.textContent = "Format: Nume, Prenume; Nume, Prenume — {acolade} pentru autori instituționali";
  authorsRow.appendChild(authorsHint);
  form.appendChild(authorsRow);
  inputMap.set("_authors", authorsInput);

  // --- Editors ---
  const editorsRow = doc.createElement("div");
  editorsRow.className = "edit-modal-row";
  const editorsLabel = doc.createElement("label");
  editorsLabel.className = "edit-modal-label";
  editorsLabel.textContent = "Editors";
  editorsRow.appendChild(editorsLabel);
  const editorsInput = doc.createElement("input") as HTMLInputElement;
  editorsInput.type = "text";
  editorsInput.className = "edit-modal-input";
  editorsInput.value = editorStr;
  editorsInput.placeholder = "Nume, Prenume; Nume, Prenume";
  editorsRow.appendChild(editorsInput);
  form.appendChild(editorsRow);
  inputMap.set("_editors", editorsInput);

  // --- Date ---
  appendFieldRow(doc, form, inputMap, "Date", "date", (zoteroItem.getField("date") as string) || "");

  // --- Dynamic fields container (changes based on item type) ---
  const dynamicFieldsContainer = doc.createElement("div");
  dynamicFieldsContainer.id = "edit-dynamic-fields";
  form.appendChild(dynamicFieldsContainer);

  /** Rebuild dynamic fields based on item type */
  const rebuildDynamicFields = (itemType: string) => {
    dynamicFieldsContainer.textContent = "";
    const dynFields = getFieldsForType(itemType);
    for (const f of dynFields) {
      const val = safeGetField(zoteroItem, f.zoteroField);
      if (f.isMultiline) {
        const row = doc.createElement("div");
        row.className = "edit-modal-row";
        const label = doc.createElement("label");
        label.className = "edit-modal-label";
        label.textContent = f.label;
        row.appendChild(label);
        const textarea = doc.createElement("textarea") as HTMLTextAreaElement;
        textarea.className = "edit-modal-textarea";
        textarea.value = val;
        textarea.rows = 4;
        row.appendChild(textarea);
        dynamicFieldsContainer.appendChild(row);
        inputMap.set(f.zoteroField, textarea);
      } else {
        appendFieldRow(doc, dynamicFieldsContainer, inputMap, f.label, f.zoteroField, val);
      }
    }
  };

  rebuildDynamicFields(currentItemType);

  // When item type changes, rebuild fields
  typeSelectAddListener("change", () => {
    // Remove old dynamic field keys from inputMap
    const dynFields = getFieldsForType(currentItemType);
    for (const f of dynFields) inputMap.delete(f.zoteroField);
    currentItemType = typeSelect.value;
    rebuildDynamicFields(currentItemType);
  });

  modal.appendChild(form);

  // Footer with buttons
  const footer = doc.createElement("div");
  footer.className = "edit-modal-footer";

  const cancelBtn = doc.createElement("button");
  cancelBtn.className = "footer-btn";
  cancelBtn.textContent = "Cancel";
  footer.appendChild(cancelBtn);

  const saveBtn = doc.createElement("button");
  saveBtn.className = "footer-btn primary";
  saveBtn.textContent = "Save";
  footer.appendChild(saveBtn);

  modal.appendChild(footer);
  overlay.appendChild(modal);
  doc.body.appendChild(overlay);

  // Focus title field
  const titleInput = inputMap.get("title");
  if (titleInput) {
    titleInput.focus();
    if (titleInput.tagName === "INPUT") (titleInput as HTMLInputElement).select();
  }

  // --- Event handlers ---
  let saving = false;
  const closeModal = () => {
    overlay.remove();
  };

  const saveAndClose = async () => {
    if (saving) return;
    saving = true;

    // Diagnostics — surfaced to the user if anything fails so silent drops
    // can no longer hide. Each entry includes the field, value attempted,
    // and the exact Zotero error message.
    const failedFields: Array<{ field: string; value: string; error: string }> = [];
    let saveTxError: string | null = null;
    let savedOk = false;

    try {
      // Change item type ONLY if user explicitly changed it in the dropdown.
      // setType MUST run before setField — Zotero clears fields not valid for
      // the new type when type changes, so any field set under the old type
      // would be lost otherwise.
      const newType = typeSelect.value;
      const oldType = zoteroItem.itemType as string;
      if (typeUserChanged && newType !== oldType) {
        try {
          zoteroItem.setType(Zotero.ItemTypes.getID(newType));
          Zotero.log("[InstantCite] Changed item type from " + oldType + " to " + newType);
        } catch (err) {
          saveTxError = "setType('" + newType + "') failed: " +
            (err instanceof Error ? err.message : String(err));
          Zotero.log("[InstantCite] " + saveTxError);
        }
      }

      const finalType = zoteroItem.itemType as string;

      // Save regular fields (skip creator fields)
      for (const [fieldName, input] of inputMap.entries()) {
        if (fieldName === "_authors" || fieldName === "_editors") continue;
        const newVal = input.value.trim();
        let oldVal = "";
        let oldValReadable = true;
        try {
          oldVal = (zoteroItem.getField(fieldName) as string) || "";
        } catch (err) {
          oldValReadable = false;
          Zotero.log("[InstantCite] getField('" + fieldName + "') failed on type '" + finalType + "': " + err);
        }
        // If we couldn't read the field AND the user didn't enter anything,
        // skip silently — the field genuinely doesn't apply here.
        if (!oldValReadable && !newVal) continue;
        if (oldValReadable && newVal === oldVal) continue;
        try {
          zoteroItem.setField(fieldName, newVal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failedFields.push({ field: fieldName, value: newVal, error: msg });
          Zotero.log("[InstantCite] setField('" + fieldName + "', " +
            JSON.stringify(newVal) + ") failed on type '" + finalType + "': " + msg);
        }
      }

      // Save creators (authors + editors)
      const newAuthors = authorsInput.value.trim();
      const newEditors = editorsInput.value.trim();
      if (newAuthors !== authorStr || newEditors !== editorStr) {
        try {
          parseAndSetAllCreators(zoteroItem, newAuthors, newEditors);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failedFields.push({ field: "creators", value: newAuthors + " | " + newEditors, error: msg });
          Zotero.log("[InstantCite] setCreators failed on type '" + finalType + "': " + msg);
        }
      }

      try {
        await zoteroItem.saveTx();
        savedOk = true;
        Zotero.log("[InstantCite] Saved edits for item " + zoteroItem.id +
          " (type=" + finalType + ", failed=" + failedFields.length + ")");
      } catch (err) {
        saveTxError = err instanceof Error ? err.message : String(err);
        Zotero.log("[InstantCite] saveTx failed for item " + zoteroItem.id + ": " + saveTxError);
      }
    } catch (err) {
      saveTxError = "Unexpected: " + (err instanceof Error ? err.message : String(err));
      Zotero.log("[InstantCite] Unexpected save error: " + saveTxError);
    }

    saving = false;

    // Surface failures to the user. ps.alert is Zotero's standard prompt.
    if (saveTxError || failedFields.length > 0) {
      try {
        const ps = Services.prompt as PromptService;
        const mainWin = Zotero.getMainWindow();
        const finalType = zoteroItem.itemType as string;

        let body = "";
        if (saveTxError) {
          body += "Salvarea a eșuat: " + saveTxError + "\n\n";
        }
        if (failedFields.length > 0) {
          body += "Următoarele câmpuri NU au putut fi salvate pentru tipul \"" +
            finalType + "\":\n\n";
          for (const f of failedFields) {
            const valShort = f.value.length > 60 ? f.value.slice(0, 60) + "…" : f.value;
            body += "• " + f.field + " = " + JSON.stringify(valShort) + "\n  → " + f.error + "\n";
          }
          if (savedOk) {
            body += "\nRestul modificărilor au fost salvate.";
          }
        }
        ps.alert(mainWin, "InstantCite — Salvare incompletă", body);
      } catch (alertErr) {
        Zotero.log("[InstantCite] Failed to show save-error alert: " + alertErr);
      }
    }

    if (savedOk) {
      refreshExistingCard(doc, zoteroItem, card);
    }
    closeModal();
  };

  cancelBtn.addEventListener("click", (e) => { e.stopPropagation(); closeModal(); });
  saveBtn.addEventListener("click", (e) => { e.stopPropagation(); saveAndClose(); });
  overlay.addEventListener("click", (e) => { if (e.target === overlay) closeModal(); });

  // Keyboard: Escape cancels, Enter saves (except in textarea where Enter adds newline)
  // CRITICAL: stopPropagation prevents Escape from reaching the window-level handler
  // which would cancel the entire integration session and close the dialog
  const keyHandler = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); closeModal(); }
    if (e.key === "Enter" && (e.target as HTMLElement)?.localName !== "textarea") {
      e.preventDefault();
      saveAndClose();
    }
  };
  overlay.addEventListener("keydown", keyHandler);
}

/**
 * Build the list of rows to render under a card's .citation-fields block
 * for ANY item type. Uses getFieldsForType so type-specific fields
 * (court, reporter, codeNumber, institution, etc.) are shown, not just
 * journal/volume/issue hardcoded for articles.
 */
function buildCitationFieldsDisplay(zoteroItem: any): Array<{ label: string; value: string }> {
  const fields: Array<{ label: string; value: string }> = [];

  const date = (zoteroItem.getField("date") as string) || "";
  if (date) fields.push({ label: "Date", value: date });

  const skipInCard = new Set(["abstractNote", "extra", "url", "accessDate", "language", "rights"]);
  const itemType = zoteroItem.itemType as string;
  try {
    const dynFields = getFieldsForType(itemType);
    let added = 0;
    for (const f of dynFields) {
      if (skipInCard.has(f.zoteroField)) continue;
      const val = safeGetField(zoteroItem, f.zoteroField);
      if (!val) continue;
      fields.push({ label: f.label, value: val });
      if (++added >= 6) break;
    }
  } catch (err) {
    Zotero.log("[InstantCite] buildCitationFieldsDisplay failed: " + err);
  }

  const doi = (zoteroItem.getField("DOI") as string) || "";
  if (doi && !fields.some(f => f.label === "DOI")) {
    fields.push({ label: "DOI", value: doi });
  }
  return fields;
}

/** Render a citation-fields block (used by both initial load and refresh) */
function renderCitationFieldsBlock(doc: Document, displayFields: Array<{ label: string; value: string }>): HTMLElement {
  const fieldRows = doc.createElement("div");
  fieldRows.className = "citation-fields";
  for (const f of displayFields) {
    if (!f.value) continue;
    const row = doc.createElement("div");
    row.className = "citation-field-row";
    const label = doc.createElement("span");
    label.className = "citation-field-label";
    label.textContent = f.label + ":";
    row.appendChild(label);
    const valueSpan = doc.createElement("span");
    valueSpan.className = "citation-field-value";
    valueSpan.textContent = f.value;
    row.appendChild(valueSpan);
    fieldRows.appendChild(row);
  }
  return fieldRows;
}

/** Refresh a card's displayed content after editing */
function refreshExistingCard(doc: Document, zoteroItem: any, card: HTMLElement) {
  const content = card.querySelector(".result-content");
  if (!content) return;

  const itemType = zoteroItem.itemType as string;

  // Update title
  const titleEl = content.querySelector(".result-title");
  if (titleEl) titleEl.textContent = (zoteroItem.getField("title") as string) || "Untitled";

  // Update authors
  let authorsEl = content.querySelector(".result-authors");
  const creators = zoteroItem.getCreators();
  const authorNames = (creators || [])
    .filter((c: any) => {
      const authorTypeID = Zotero.CreatorTypes.getID("author");
      return c.creatorTypeID === authorTypeID || !c.creatorTypeID;
    })
    .map((c: any) => c.fieldMode === 1 ? c.lastName : (c.firstName ? c.firstName + " " + c.lastName : c.lastName))
    .filter((n: string) => n && n.trim() !== "");
  if (authorsEl) {
    authorsEl.textContent = authorNames.join(", ");
  } else if (authorNames.length > 0) {
    authorsEl = doc.createElement("div");
    authorsEl.className = "result-authors";
    authorsEl.textContent = authorNames.join(", ");
    const titleDiv = content.querySelector(".result-title");
    if (titleDiv && titleDiv.nextSibling) {
      content.insertBefore(authorsEl, titleDiv.nextSibling);
    } else {
      content.appendChild(authorsEl);
    }
  }

  // Rebuild citation fields (type-aware)
  const oldFields = content.querySelector(".citation-fields");
  if (oldFields) {
    oldFields.replaceWith(renderCitationFieldsBlock(doc, buildCitationFieldsDisplay(zoteroItem)));
  }

  // Update the itemType tag at the bottom so it reflects a type change from the dropdown
  const tag = content.querySelector(".result-sources");
  if (tag) tag.textContent = "Already in citation \u2022 " + itemType;
}

/** Phase 1: Instant local search — triggered by debounced typing (500ms) */
async function performLocalSearch(win: Window) {
  const doc = win.document;
  const query = searchText(doc);
  if (!query || query.length < 2) return;

  // Only a page was added to the text, or it was typed again: the complete results still answer it
  if (fullQuery === query && resultsQuery === query) isFullSearchDone = true;

  // Don't overwrite full results with local-only results
  if (isFullSearchDone) return;

  // Check if Zotero source is enabled
  const zoteroCheckbox = doc.getElementById("src-zotero") as HTMLInputElement;
  if (zoteroCheckbox && !zoteroCheckbox.checked) return;

  const seq = fullSearchSeq;
  try {
    const localResult = await searchZoteroLocal({ query, documentContext: currentDocumentContext() });
    // A full search started or finished meanwhile, or the text changed: these results are stale
    if (isFullSearchDone || seq !== fullSearchSeq) return;
    if (searchText(doc) !== query) return;

    if (localResult.results.length > 0 || citedPapers(query).length > 0) {
      resultsQuery = query;
      currentResults = {
        papers: localResult.results,
        totalCount: localResult.results.length,
        sourceCounts: { Zotero: localResult.results.length },
        searchTimeMs: localResult.searchTimeMs,
        errors: [],
      };
      selectSource(doc, "all");
      updateSourceTabs(doc, currentResults.sourceCounts, currentResults.totalCount);
      renderCurrentResults(doc);

      const el = doc.getElementById("results-count");
      if (el) {
        el.textContent = shownCount + " from My Library — press Search for online results";
      }
      selectObviousResult(doc, query, undefined, true);
    }
  } catch (err) {
    // Silent fail for local search — user hasn't explicitly requested it
    if (typeof Zotero !== "undefined") {
      Zotero.log("[InstantCite] Local search error: " + err);
    }
  }
}

/** Phase 2: Full search — triggered by Search button or Enter */
/** Advanced panel: toggle, Enter to search from any field, Clear. */
/** A refusal answers the query it was asked for, not the one being typed. */
function clearRefusal(doc: Document) {
  const count = doc.getElementById("results-count");
  if (currentResults?.refused && count) count.textContent = "";
}

function setupAdvancedSearch(win: Window) {
  const doc = win.document;
  const toggle = doc.getElementById("advanced-toggle") as HTMLButtonElement | null;
  const panel = doc.getElementById("advanced-panel") as HTMLElement | null;
  if (!toggle || !panel) return;

  const refreshToggle = () => {
    toggle.classList.toggle("active", hasAdvancedFields(readAdvancedFields(doc).fields) ||
      !!(doc.getElementById("adv-year") as HTMLInputElement | null)?.value.trim());
    describeFilters(doc);
  };

  toggle.addEventListener("click", () => {
    const open = panel.style.display === "none";
    panel.style.display = open ? "" : "none";
    toggle.setAttribute("aria-expanded", String(open));
    if (open) (doc.getElementById("adv-title") as HTMLInputElement | null)?.focus();
  });

  for (const id of ADVANCED_FIELD_IDS) {
    const el = doc.getElementById(id);
    el?.addEventListener("keydown", (e: Event) => {
      if ((e as KeyboardEvent).key !== "Enter" || (e as KeyboardEvent).ctrlKey) return;
      performFullSearch(win);
      if (win.document.activeElement !== e.target) e.preventDefault();
    });
    el?.addEventListener("input", refreshToggle);
    el?.addEventListener("input", () => {
      clearRefusal(doc);
      declined = [];
      if (id === "adv-identifier") followTyping(doc, id);
    });
    if (id === "adv-identifier") el?.addEventListener("beforeinput", e => noteReplacement(el as HTMLInputElement, e as InputEvent));
    el?.addEventListener("change", refreshToggle);
  }

  doc.getElementById("adv-clear")?.addEventListener("click", () => {
    clearAdvancedFields(doc);
    describeFilters(doc);
    (doc.getElementById("adv-title") as HTMLInputElement | null)?.focus();
  });
}

/** Fielded constraints and the year range typed in the advanced panel. */
function readAdvancedFields(doc: Document): {
  fields?: AdvancedFields;
  years: { yearFrom?: number; yearTo?: number } | null;
} {
  const value = (id: string) =>
    ((doc.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value ?? "").trim();
  const fields: AdvancedFields = {
    title: value("adv-title") || undefined,
    author: value("adv-author") || undefined,
    identifier: value("adv-identifier") || undefined,
    itemType: (value("adv-type") || undefined) as AdvancedItemType | undefined,
  };
  return {
    fields: hasAdvancedFields(fields) ? fields : undefined,
    years: parseYearRange(value("adv-year")),
  };
}

async function performFullSearch(win: Window, autoSelect = true) {
  const doc = win.document;
  const input = doc.getElementById("search-input") as HTMLInputElement | null;
  const page = typedPage(doc);
  const typed = searchText(doc);
  // Several identifiers or references are a list, not one query
  if (!readAdvancedFields(doc).fields && bulk?.takeQuery(typed, page?.locator)) return;
  // The list mode may have left only the identifier in the field
  if (page && input && !typedPage(doc)) input.value += " " + page.tail;
  const query = searchText(doc);
  syncPage(doc);
  const advanced = readAdvancedFields(doc);
  // A type or year alone is a filter, not a search: something must name the work.
  const f = advanced.fields;
  if (!query && !f?.title && !f?.author && !f?.identifier) return;

  // Cancel any pending local search
  if (localSearchTimer) {
    clearTimeout(localSearchTimer);
    localSearchTimer = null;
  }

  const seq = ++fullSearchSeq;
  selectSource(doc, "all");
  showLoading(doc);
  const status = doc.getElementById("results-count");
  if (status) status.textContent = "Searching\u2026";

  const options: SearchOptions = { query, maxResults: getMaxResults(), documentContext: currentDocumentContext() };
  if (advanced.fields) options.fields = advanced.fields;

  const plainQuery = f ? "" : query;

  const years = getYearFilter(doc);
  if (years.from) options.yearFrom = years.from;
  if (years.to) options.yearTo = years.to;

  const oaCheckbox = doc.getElementById("oa-filter") as HTMLInputElement;
  if (oaCheckbox?.checked) options.openAccessOnly = true;

  // Selected sources
  const sourceCheckboxes = doc.querySelectorAll(".source-checkbox") as NodeListOf<HTMLInputElement>;
  const selectedSources: string[] = [];
  for (const cb of sourceCheckboxes) {
    if (cb.checked) selectedSources.push(cb.dataset.source ?? "");
  }
  // Restrict to the checked sources whenever the user has deselected at least
  // one. (Previously hard-coded to "< 6", so unchecking a source had no effect
  // once six or more stayed checked.)
  // None checked means none, not all
  if (selectedSources.length < sourceCheckboxes.length) {
    options.sources = selectedSources;
  }

  try {
    const finalResults = await orchestrateSearch(options, (progress) => {
      if (seq !== fullSearchSeq) return;
      resultsQuery = plainQuery;
      showPartialResults(doc, progress);
    }, (operation, needs) => askUser(operation, needs, win),
      () => win.closed || seq !== fullSearchSeq ||
        searchText(doc) !== query);
    if (seq !== fullSearchSeq) return;
    currentResults = finalResults;
    resultsQuery = plainQuery;
    fullQuery = plainQuery;
    isFullSearchDone = true;
    selectSource(doc, "all");
    // Don't clear selectedPapers — keep existing citation selections
    renderCurrentResults(doc);

    // Update results count with contextual info
    const el = doc.getElementById("results-count");
    if (el) {
      const timeStr = (currentResults.searchTimeMs / 1000).toFixed(1) + "s";
      // The note about a missing token must not hide a source that failed
      const outcome = describeOutcome(currentResults.errors.length ? { ...currentResults, unconfigured: undefined } : currentResults);
      const onlyRefused = currentResults.refused && !currentResults.doiFallback && currentResults.papers.length === 0;
      if (currentResults.invalid || onlyRefused || currentResults.noSource) {
        el.textContent = outcome;
      } else if (currentResults.doiFallback) {
        // The DOI itself did not match; what is listed comes from a text search
        el.textContent = (outcome ?? "DOI not found in CrossRef or PubMed") + " \u2014 showing " +
          shownCount + " text-search result" + (shownCount === 1 ? "" : "s") + " in " + timeStr;
      } else if (outcome) {
        el.textContent = outcome + " \u2014 " + resultsText(shownCount) + " in " + timeStr;
      } else if (currentResults.errors.length > 0) {
        const errInfo = currentResults.errors.map(e => e.source + ": " + describeError(e.error)).join("; ");
        el.textContent = "Incomplete search (" + errInfo + ") \u2014 " + resultsText(shownCount) + " in " + timeStr;
      } else if (currentResults.localSufficient) {
        el.textContent = shownCount + " found in My Library \u2014 " + timeStr;
      }
    }
    if (!win.closed && autoSelect) {
      selectObviousResult(doc, query, f);
      // Ticked for the user: the next reference can be typed over this text
      const input = doc.getElementById("search-input") as HTMLInputElement | null;
      if (autoPick?.field === "search-input" && autoPick.text === query && doc.activeElement === input) input?.select();
    }
  } catch (err) {
    if (seq !== fullSearchSeq || win.closed) return;
    clearResults(doc);
    showError(doc, err instanceof Error ? err.message : "Search failed");
  } finally {
    // A newer search has its own indicator
    if (seq === fullSearchSeq) hideLoading(doc);
  }
}

/**
 * Put the sources that already answered on screen while the rest are still
 * out, keeping the scroll position so the list does not jump under the user.
 */
function showPartialResults(doc: Document, progress: SearchProgress) {
  // Nothing yet: leave the spinner rather than a premature "No results found".
  if (progress.papers.length === 0 && progress.pending.length > 0) {
    const status = doc.getElementById("results-count");
    if (status) status.textContent = progress.notice ?? "still searching: " + progress.pending.join(", ");
    updateSourceTabs(doc, progress.sourceCounts, 0, progress.pending, progress.unconfigured);
    return;
  }

  currentResults = progress;
  updateSourceTabs(doc, progress.sourceCounts, progress.totalCount, progress.pending, progress.unconfigured);
  keepRow(doc, () => renderCurrentResults(doc), true);

  const el = doc.getElementById("results-count");
  if (el && progress.pending.length > 0) {
    el.textContent = resultsText(shownCount) + " so far • " +
      (progress.notice ?? "still searching: " + progress.pending.join(", "));
  }
}

const resultsText = (n: number) => n + (n === 1 ? " result" : " results");

/** Get the active year filter range from UI state */
function getYearFilter(doc: Document): { from?: number; to?: number } {
  // The advanced year is the more specific request, so it replaces the bar.
  const advanced = readAdvancedFields(doc).years;
  if (advanced) return { from: advanced.yearFrom, to: advanced.yearTo };

  const activeYearBtn = doc.querySelector(".year-btn.active") as HTMLElement;
  // Either limit counts on its own
  const year = (id: string) =>
    parseInt((doc.getElementById(id) as HTMLInputElement | null)?.value ?? "", 10) || undefined;
  const from = year("year-from");
  // A half-typed upper limit ("20") would hide everything
  const typed = (doc.getElementById("year-to") as HTMLInputElement | null)?.value.trim() ?? "";
  const to = typed.length >= 4 ? year("year-to") : undefined;
  if (from || to) return { from, to };
  return { from: parseInt(activeYearBtn?.dataset.year ?? "", 10) || undefined };
}

/** Get enabled sources from checkboxes */
function getEnabledSources(doc: Document): Set<string> {
  const enabled = new Set<string>();
  doc.querySelectorAll(".source-checkbox").forEach((cb) => {
    const checkbox = cb as HTMLInputElement;
    if (checkbox.checked) {
      enabled.add(checkbox.dataset.source ?? "");
    }
  });
  return enabled;
}

/** Apply all filters (source tab, source checkboxes, year, OA) and re-render */
function applyFiltersAndRender(doc: Document) {
  if (!currentResults) return;

  const enabledSources = getEnabledSources(doc);
  // Allowed for the search on screen: shown like ticked sources, boxes unchanged
  for (const source of currentResults.consented ?? []) enabledSources.add(source);
  const yearFilter = getYearFilter(doc);
  const oaOnly = (doc.getElementById("oa-filter") as HTMLInputElement)?.checked ?? false;

  // A pasted web link and a work only the document holds have no checkbox, so nothing could turn them back on.
  enabledSources.add("Web");
  enabledSources.add("Document");

  const context = currentDocumentContext();
  const papers = withCitedMatches(currentResults.papers, resultsQuery);
  let filtered = sortPapers(papers);
  if (onlyDocument(doc)) filtered = filtered.filter(p => context.find(p));

  // Filter by source checkboxes
  filtered = filtered.filter(p => p.sources.some(s => enabledSources.has(s)));

  // Filter by active source tab
  if (activeFilter !== "all") {
    filtered = filtered.filter(p => p.sources.includes(activeFilter));
  }

  // Filter by year
  if (yearFilter.from) {
    filtered = filtered.filter(p => p.year >= yearFilter.from!);
  }
  if (yearFilter.to) {
    filtered = filtered.filter(p => p.year <= yearFilter.to!);
  }

  // Filter by Open Access
  if (oaOnly) {
    filtered = filtered.filter(p => p.isOpenAccess);
  }

  // Update source tab counts based on checkbox-enabled + year-filtered results
  const filteredForCounts = papers.filter(p => {
    if (!p.sources.some(s => enabledSources.has(s))) return false;
    if (yearFilter.from && p.year < yearFilter.from) return false;
    if (yearFilter.to && p.year > yearFilter.to) return false;
    if (oaOnly && !p.isOpenAccess) return false;
    return true;
  });
  const newCounts: Record<string, number> = {};
  for (const p of filteredForCounts) {
    for (const s of p.sources) {
      if (enabledSources.has(s)) {
        newCounts[s] = (newCounts[s] || 0) + 1;
      }
    }
  }
  const { pending } = currentResults as Partial<SearchProgress>;
  updateSourceTabs(doc, newCounts, filteredForCounts.length, pending, currentResults.unconfigured);
  // Reset counts for disabled sources to 0
  doc.querySelectorAll(".source-checkbox").forEach((cb) => {
    const checkbox = cb as HTMLInputElement;
    const source = checkbox.dataset.source ?? "";
    if (!enabledSources.has(source) && source) {
      const badge = doc.querySelector('.tab[data-source="' + source + '"] .badge');
      if (badge) badge.textContent = "0";
    }
  });

  // Update results count
  const el = doc.getElementById("results-count");
  if (el) {
    const total = papers.length;
    if (filtered.length < total) {
      el.textContent = filtered.length + " of " + resultsText(total) + " (filtered)";
    } else {
      el.textContent = resultsText(total);
    }
  }

  // Re-assert the tiers after filtering and after any manual sort: the identifier
  // searched for, cited in the document, the local library, the internet.
  filtered = sortByProvenance(filtered, context, exactMatcher(readAdvancedFields(doc).fields?.identifier || resultsQuery));
  shownCount = filtered.length;
  shownPapers = filtered;

  const selectedIds = new Set(selectedPapers.keys());
  keepRow(doc, () => renderResults(doc, filtered, createSelectHandler(doc), onCardAction, selectedIds,
    paper => context.find(paper)?.count ?? false));
}

function renderCurrentResults(doc: Document) {
  if (!currentResults) return;
  applyFiltersAndRender(doc);
}

/** The ISBNs of a field that may hold several, the 10 and 13 digit forms of one alike */
function isbnsOf(field?: string | null): string[] {
  const text = field ?? "";
  const whole = normalizeISBN(text);
  return (whole ? [whole] : text.split(/[\s,;]+/).map(normalizeISBN))
    .filter((n): n is string => !!n)
    .map(n => n.length === 10 ? n.slice(0, 9) : n.startsWith("978") ? n.slice(3, 12) : n);
}

/** The same work under another result id; a doubt only means that nothing is ticked */
function sameWork(a: PaperResult, b: PaperResult): boolean {
  const itemId = (a as any)._zoteroItemId;
  if (a.id === b.id || (!!itemId && itemId === (b as any)._zoteroItemId)) return true;
  // Chapters share the ISBN of their book, not its DOI
  if (a.doi && b.doi) return sameDoi(a.doi, b.doi);
  const isbns = isbnsOf(b.isbn);
  return (!!a.pmid && a.pmid === b.pmid) || isbnsOf(a.isbn).some(n => isbns.includes(n));
}

/** Surely the one that is meant: a chapter or another volume under the same ISBN is not */
function sameRecord(a: PaperResult, b: PaperResult): boolean {
  if (!sameWork(a, b)) return false;
  const itemId = (a as any)._zoteroItemId;
  return a.id === b.id || (!!itemId && itemId === (b as any)._zoteroItemId)
    || (!!a.doi && !!b.doi) || (!!a.pmid && a.pmid === b.pmid)
    || [a, b].every(p => ISBN_TYPES.includes(p.itemType ?? "")) && sameBook(a.title, b.title) && !otherEdition(a, b)
      && (a.volume ?? "") === (b.volume ?? "");
}

/** The DOI, PMID, ISBN or OpenAlex ID a text stands for, or the one its link carries; for any other link only what tells it from the next */
function identifierOf(text: string): { type?: "DOI" | "PMID" | "ISBN" | "OPENALEX_ID"; value: string; ref?: string } {
  let { type, value } = detectQueryType(text);
  if (type === "URL") {
    const { doi, pmid, openalexId } = identifiersFromURL(value);
    if (doi) [type, value] = ["DOI", doi];
    else if (pmid) [type, value] = ["PMID", pmid];
    else if (openalexId) [type, value] = ["OPENALEX_ID", openalexId];
  }
  // Words in common make no link a refinement of another: ".../a/b" is not ".../a" searched more closely
  if (type === "URL") return { value, ref: "URL:" + urlMatchKey(value) };
  if (type === "KEYWORD") return { value };
  return { type, value, ref: type + ":" + value.toLowerCase() };
}

/** What an ISBN can name; chapters carry the ISBN of their book */
const ISBN_TYPES = ["book", "thesis", "report"];

function hasIdentifier(p: PaperResult, type: string, value: string): boolean {
  return type === "DOI" ? sameDoi(p.doi, value)
    : type === "PMID" ? p.pmid === value
    : type === "ISBN" ? ISBN_TYPES.includes(p.itemType ?? "") && isbnsOf(p.isbn).includes(isbnsOf(value)[0])
    : p.openalexId?.toLowerCase() === value.toLowerCase();
}

/** The result with exactly this identifier; none when it fits works that differ */
function exactResult(type: string, value: string): PaperResult | undefined {
  const exact = shownPapers.filter(p => hasIdentifier(p, type, value));
  const best = exact.find(p => (p as any)._zoteroItemId) ?? exact[0];
  // Volumes and packages share an ISBN under titles that look alike
  const doubt = exact.some(p => p.conflicting || otherEdition(best, p)
    || (type === "ISBN" ? exact.some(o => !sameBook(o.title, p.title)) : !titlesAgree(best.title, p.title))
    // One of the numbers of a volume can be that of the whole set
    || (type === "ISBN" && !!p.volume && isbnsOf(p.isbn).length > 1));
  return doubt ? undefined : best;
}

const wordsOf = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** What is being cited, added, merged or edited must not change underneath */
function selectionInUse(doc: Document): boolean {
  return !!citingIO || !!adding || preparingMerge === doc
    || !!doc.querySelector(PANELS);
}

/**
 * Tick the result the user can only have meant: the work with exactly the
 * identifier searched for, or the only result of a search that every source
 * answered. While typing, a DOI only.
 */
function selectObviousResult(doc: Document, query: string, fields?: AdvancedFields, typing = false) {
  if (selectionInUse(doc)) return;

  // Changed while the search ran: the results answer a question no longer asked
  if (JSON.stringify(readAdvancedFields(doc).fields) !== JSON.stringify(fields) && !typing) return;

  const field = fields?.identifier ? "adv-identifier" : "search-input";
  const text = fields?.identifier || query;
  const { type, value, ref } = identifierOf(text);
  const words = ref ? undefined : wordsOf([text, fields?.title, fields?.author].filter(Boolean).join(" "));
  dropSupersededPick(doc, field, ref, words);

  let pick: PaperResult | undefined;
  if (type && (!typing || type === "DOI")) {
    pick = exactResult(type, value);
    // The sources showed that the item ticked while typing may be another work
    if (!pick && shownPapers.some(p => p.conflicting && p.id === autoPick?.id)) dropPick(doc);
  } else if (!type && !typing && currentResults?.papers.length === 1 && currentResults.errors.length === 0) {
    // Works the document cites may have joined the list: then it is not the only one
    const [only] = shownPapers;
    if (shownPapers.length === 1 && only.id === currentResults.papers[0].id && !only.conflicting) pick = only;
  }
  if (!pick) return;
  if ([...selectedPapers.values(), ...declined].some(p => sameWork(p, pick!))) {
    const page = typedPage(doc);
    if (type && !typing && field === "search-input" && page) pageForChosen(doc, p => sameRecord(p, pick!), page.locator, page.query);
    return;
  }

  autoPick = { id: pick.id, field, text, ref, edited: false, words };
  givePage(doc, pick.id);
  setTicked(doc, pick.id, pick);
}

/** A corrected identifier or a refined text search replaces what was ticked for the one before; another search adds to it. */
function dropSupersededPick(doc: Document, field: string, ref?: string, words?: string[]) {
  const pick = autoPick;
  if (!pick) return;
  const replaced = pick.ref
    ? pick.edited && pick.field === field && !!ref && ref !== pick.ref
    : !!words && !!pick.words &&
      (words.every(w => pick.words!.includes(w)) || pick.words.every(w => words.includes(w)));
  if (replaced) dropPick(doc);
}

function noteReplacement(input: HTMLInputElement, event: InputEvent) {
  const { value, selectionStart, selectionEnd } = input;
  // Undo takes back what was typed or pasted, also when the text is still selected after a search
  replacesAll = !/^history/.test(event.inputType ?? "") && value.slice(selectionStart ?? 0, selectionEnd ?? 0).trim() === value.trim();
}

/**
 * Changing a part of an identifier, by keys or by pasting, corrects it; what was
 * ticked for it goes as soon as the text is another identifier. Emptying the
 * field or replacing all of its text starts another search.
 */
function followTyping(doc: Document, field: string) {
  const announced = replacesAll;
  replacesAll = null;
  const pick = autoPick;
  const text = field === "search-input" ? searchText(doc) : (doc.getElementById(field) as HTMLInputElement | null)?.value.trim() ?? "";
  if (!pick?.ref || pick.field !== field || text === pick.text) return;
  const shortened = pick.text.startsWith(text);
  if (!text || (announced ?? !(shortened || text.startsWith(pick.text)))) {
    pick.field = ""; // Kept, whatever is searched for next
    return;
  }
  pick.text = text;
  pick.edited = true;
  const { ref } = identifierOf(text);
  // Not while it is being cited: the next search sees that it was corrected
  if (!shortened && ref && ref !== pick.ref && !selectionInUse(doc)) dropPick(doc);
}

/** The page typed after the search text, if it was typed */
function typedPage(doc: Document): TypedLocator | null {
  const found = splitLocator((doc.getElementById("search-input") as HTMLInputElement | null)?.value ?? "");
  return found && !(pastedText && comesFrom(pastedText, found.tail)) ? found : null;
}

/** What the search field asks for, without the page */
function searchText(doc: Document): string {
  return typedPage(doc)?.query ?? (doc.getElementById("search-input") as HTMLInputElement | null)?.value.trim() ?? "";
}

/** Call at every change of the search field, before the text is read */
function notePastedPage(text: string, inputType = "") {
  // What Undo brings back may have been pasted
  if (/^(insertFrom|insertReplacement|history)/.test(inputType)) pastedText = pastedReference(text);
  else if (replacesAll || !text.trim()) pastedText = null;
  // Shortened, it is still the pasted text: "pp. 45-67." may become "pp. 45-6"
  else if (/^delete/.test(inputType) && pastedText?.includes(text.trim())) pastedText = text;
}

/** The page belongs to one reference: the first one chosen from the results of its search, unless that has a page */
function givePage(doc: Document, key: string) {
  const page = typedPage(doc);
  // "p. 45" for one result, then erased for another: the first keeps its page
  if (!page && givenPage && givenPage.key !== key && givenPage.query === searchText(doc)) {
    if (givenPage.before !== undefined && selectedPapers.has(givenPage.key) && holdsGivenPage()) {
      setSearchedPage(givenPage.key, givenPage.before);
    }
    givenPage = null;
  }
  if (!page || originalCitationItems.has(key) || (resultsQuery && resultsQuery !== page.query)) return;
  const props = getCitationProps(key);
  if (props.locator) return;
  if (givenPage?.query === page.query && selectedPapers.has(givenPage.key)) {
    // "p. 45" for one result, then "p. 12" for another: the first keeps its page
    const { before, locator } = givenPage;
    if ((before ?? locator) === page.locator) {
      // The text is again what the first was chosen with
      if (holdsGivenPage()) setSearchedPage(givenPage.key, page.locator);
      givenPage = { ...givenPage, locator: page.locator, before: undefined };
      return;
    }
    if (before !== undefined && holdsGivenPage()) setSearchedPage(givenPage.key, before);
  }
  setSearchedPage(key, page.locator);
  givenPage = { key, query: page.query, locator: page.locator };
}

function setSearchedPage(key: string, locator: string) {
  const props = Object.assign(getCitationProps(key), { locator, label: "page" });
  searchedPages.set(props, locator);
}

/**
 * An identifier with a page names a work that is chosen already: the page goes there, or
 * replaces the one that came the same way. What the user typed in the list stays.
 */
function pageForChosen(doc: Document, matches: (paper: PaperResult) => boolean, locator: string, query?: string): boolean {
  const keys = [...selectedPapers].filter(([, paper]) => matches(paper)).map(([key]) => key);
  // Two volumes under one ISBN, or the same work cited twice: nobody can say which
  if (keys.length !== 1) return false;
  const [key] = keys;
  const props = getCitationProps(key);
  const previous = props.locator;
  if (previous !== locator) {
    if (previous && (props.label !== "page" || searchedPages.get(props) !== previous)) return true;
    setSearchedPage(key, locator);
    markCitationChanged();
    keepDetailFocus(doc, () => updateSelectionCount(doc));
  }
  if (query !== undefined && searchedPages.get(props) === locator
    && !(givenPage?.key === key && givenPage.query === query && givenPage.locator === locator)) {
    givenPage = { key, query, locator, previous };
  }
  showPage(doc);
  return true;
}

/** Still the page from the search field, not one the user changed in the list */
const holdsGivenPage = () => !!givenPage && getCitationProps(givenPage.key).label === "page"
  && getCitationProps(givenPage.key).locator === givenPage.locator;

function takePageBack(key: string) {
  if (givenPage?.key !== key) return;
  if (holdsGivenPage()) getCitationProps(key).locator = "";
  givenPage = null;
}

/**
 * The page in the search field was added, changed or removed after its reference was
 * chosen. Not while typing: "p. 45" being erased would leave page 4 behind.
 */
function syncPage(doc: Document) {
  if (selectionInUse(doc)) return;
  const page = typedPage(doc);
  const query = searchText(doc);
  if (givenPage?.query === query && selectedPapers.has(givenPage.key)) {
    // Erased from the text, it gives way to the one it replaced
    const locator = page?.locator ?? givenPage.previous ?? "";
    if (!holdsGivenPage() || locator === givenPage.locator) return;
    setSearchedPage(givenPage.key, locator);
    givenPage = { ...givenPage, locator, before: givenPage.before ?? givenPage.locator };
  } else {
    if (!page) return;
    const { type, value } = identifierOf(query);
    // An ISBN may also name another volume: the results tell
    if (type && type !== "ISBN" && pageForChosen(doc, p => hasIdentifier(p, type, value), page.locator, query)) return;
    if (autoPick?.text !== query || !selectedPapers.has(autoPick.id)) return;
    givePage(doc, autoPick.id);
    if (!givenPage) return;
  }
  markCitationChanged();
  keepDetailFocus(doc, () => updateSelectionCount(doc));
}

/** Says where the typed page goes, until it stands beside its reference */
function showPage(doc: Document) {
  const chip = doc.getElementById("page-chip");
  if (!chip) return;
  const page = integrationIO ? typedPage(doc) : null;
  let text = "";
  if (page) {
    const given = givenPage?.query === page.query && selectedPapers.has(givenPage.key) ? givenPage : null;
    const waiting = !given && autoPick?.text === page.query && selectedPapers.has(autoPick.id)
      && !getCitationProps(autoPick.id).locator ? autoPick.id : given?.key;
    if (!waiting) text = "Page " + page.locator + ": for the next reference you choose";
    else if (given?.locator !== page.locator && (!given || holdsGivenPage())) {
      text = "Page " + page.locator + ": for \u201c" + (selectedPapers.get(waiting)?.title ?? "") + "\u201d";
    }
  }
  if (chip.textContent !== text) chip.textContent = text;
  chip.title = text;
  chip.hidden = !text;
}

/** Untick the last automatic choice, unless the user gave it a page or other details */
function dropPick(doc: Document) {
  const id = autoPick?.id;
  autoPick = null;
  if (id) takePageBack(id);
  if (id && selectedPapers.has(id) && !occurrenceSignature(id)) setTicked(doc, id);
}

/** Select a result, or without `paper` unselect it, also when its card is not on screen */
function setTicked(doc: Document, id: string, paper?: PaperResult) {
  if (paper) selectedPapers.set(id, paper);
  else selectedPapers.delete(id);
  const card = Array.from(doc.querySelectorAll("#results-container .result-card"))
    .find(c => (c as HTMLElement).dataset.paperId === id);
  const box = card?.querySelector(".result-checkbox") as HTMLInputElement | null | undefined;
  if (box) box.checked = !!paper;
  card?.classList.toggle("selected", !!paper);
  markCitationChanged();
  keepDetailFocus(doc, () => updateSelectionCount(doc));
}

/** The details panel is drawn anew: leave the user in the field being typed in */
function keepDetailFocus(doc: Document, redraw: () => void) {
  const active = doc.activeElement as HTMLInputElement | null;
  const row = active?.closest?.(".citation-detail-row") as HTMLElement | null | undefined;
  const controls = (el: Element) => Array.from(el.querySelectorAll("input, select")) as HTMLInputElement[];
  const index = row ? controls(row).indexOf(active!) : -1;
  const range = index >= 0 && active!.type === "text" ? [active!.selectionStart, active!.selectionEnd] : null;
  redraw();
  if (!row || index < 0) return;
  const same = (Array.from(doc.querySelectorAll(".citation-detail-row")) as HTMLElement[])
    .find(r => r.dataset.paperKey === row.dataset.paperKey);
  const field = same && controls(same)[index];
  field?.focus();
  if (field && range) field.setSelectionRange(range[0], range[1]);
}

function createSelectHandler(doc: Document) {
  return (paper: PaperResult, selected: boolean) => {
    if (selected) {
      selectedPapers.set(paper.id, paper);
      givePage(doc, paper.id);
    } else {
      selectedPapers.delete(paper.id);
      takePageBack(paper.id);
      declined.push(paper);
    }
    if (autoPick?.id === paper.id) autoPick = null; // The user's choice from now on
    markCitationChanged();
    updateSelectionCount(doc);
  };
}

function onCardAction(paper: PaperResult, action: "addLibrary" | "addCite" | "downloadPdf" | "edit" | "autoUpdate" | "openBrowser", card?: HTMLElement) {
  if (action === "addLibrary") {
    return addSingleToLibrary(paper, card?.ownerDocument.defaultView ?? null);
  } else if (action === "downloadPdf") {
    downloadPdfForPaper(paper, card);
  } else if (action === "openBrowser") {
    openPaperInBrowser(paper);
  } else if (action === "edit") {
    if (card) handleEditAction(paper, card);
  } else if (action === "autoUpdate") {
    if (card) handleAutoUpdate(paper, card);
  }
}

/**
 * Papers found in the library without authors get them only through here: one
 * question for the whole operation, written with a journal. Only a single paper
 * in silent mode is not asked about, and only when the record is certain.
 */
async function offerAuthors(win: Window | null, fills: ItemPlan[], wanted = () => true): Promise<void> {
  if (fills.length === 0 || !win || win.closed || isShutDown() || !wanted()) return;
  const tool = "Missing Authors";
  const op = beginOperation();
  const { body } = win.document;
  try {
    const entry = fills.length === 1 && getAutoUpdateMode() === "silent" ? resolvePlan(fills[0], c => c.certain) : null;
    if (entry) {
      const { journal } = await applyEntries(tool, [entry], op);
      Zotero.log("[InstantCite] Missing authors added. Original values: " + journal.path);
      return;
    }
    // The selection behind the question must not change before the answer
    body.inert = true;
    await askInReview({
      tool, parent: win,
      scan: () => ({ plans: fills, intro: "Already in your library, without authors." }),
    }, () => !win.closed && wanted());
  } catch (err) {
    // The papers are in the library either way
    Zotero.log("[InstantCite] Missing authors not added: " + err);
  } finally {
    endOperation(op);
    try { body.inert = false; } catch { /* window gone */ }
  }
}

/** Whether the paper was saved. The question about missing authors comes after that. */
async function addSingleToLibrary(paper: PaperResult, win: Window | null): Promise<boolean> {
  try {
    const fills: ItemPlan[] = [];
    await addToZotero(paper, false, fills);
    Zotero.log("[InstantCite] Added to library: " + paper.title);
    void offerAuthors(win, fills);
    return true;
  } catch (err) {
    Zotero.log("[InstantCite] Error adding paper: " + err);
    return false;
  }
}

/** Force-download PDF (regardless of auto-download preference) and open it */
async function downloadPdfForPaper(paper: PaperResult, card?: HTMLElement) {
  // Find the download button in the card to update its text after completion
  const downloadBtn = card ? findActionButton(card, "Downloading...") : null;

  try {
    const fills: ItemPlan[] = [];
    const item = await addToZotero(paper, true, fills); // add to library without auto-PDF
    const result = await downloadAndOpenPDF(item, paper);

    if (downloadBtn) {
      if (result === "downloaded") {
        downloadBtn.textContent = "PDF Downloaded";
        downloadBtn.style.color = "#388e3c";
      } else if (result === "opened") {
        downloadBtn.textContent = "PDF Opened";
        downloadBtn.style.color = "#388e3c";
      } else {
        downloadBtn.textContent = "No PDF Found";
        downloadBtn.style.color = "#c62828";
        downloadBtn.style.pointerEvents = "";
      }
    }
    await offerAuthors(card?.ownerDocument.defaultView ?? null, fills);
  } catch (err) {
    Zotero.log("[InstantCite] Download PDF failed: " + err);
    if (downloadBtn) {
      downloadBtn.textContent = "Download Failed";
      downloadBtn.style.color = "#c62828";
      downloadBtn.style.pointerEvents = "";
    }
  }
}

/** Find an action button by its current text content */
function findActionButton(card: HTMLElement, text: string): HTMLElement | null {
  const buttons = card.querySelectorAll(".action-btn");
  for (const btn of buttons) {
    if (btn.textContent === text) return btn as HTMLElement;
  }
  return null;
}

/** Open paper: if PDF exists locally, open it; otherwise open in browser */
async function openPaperInBrowser(paper: PaperResult) {
  try {
    await openPaperOrPDF(paper);
  } catch (err) {
    Zotero.log("[InstantCite] Failed to open paper: " + err);
    // Fallback: try browser directly
    const url = paper.doi ? "https://doi.org/" + paper.doi : (paper.pdfUrl || null);
    if (url) {
      try { Zotero.launchURL(url); } catch { /* ignore */ }
    }
  }
}

/** Save paper to Zotero, then open the existing edit modal dialog */
async function handleEditAction(paper: PaperResult, card: HTMLElement) {
  const doc = card.ownerDocument;
  const editBtn = card.querySelector('.action-btn:nth-child(2)') as HTMLElement | null;
  if (editBtn) {
    editBtn.textContent = "Saving...";
    editBtn.style.pointerEvents = "none";
  }

  try {
    // Use existing Zotero item directly if known
    let zoteroItem;
    if ((paper as any)._zoteroItemId) {
      zoteroItem = Zotero.Items.get((paper as any)._zoteroItemId);
    }
    if (!zoteroItem) {
      const fills: ItemPlan[] = [];
      zoteroItem = await addToZotero(paper, true, fills);
      await offerAuthors(doc.defaultView, fills);
    }
    if (editBtn) {
      editBtn.textContent = "Edit";
      editBtn.style.pointerEvents = "";
    }
    // Open the full edit modal with {braces} support for corporate authors
    openEditDialog(doc, zoteroItem, card);
  } catch (err) {
    Zotero.log("[InstantCite] Error preparing edit: " + err);
    if (editBtn) {
      editBtn.textContent = "Edit failed";
      editBtn.style.color = "#d32f2f";
      editBtn.style.pointerEvents = "";
    }
  }
}

async function handleAutoUpdate(paper: PaperResult, card: HTMLElement) {
  const doc = card.ownerDocument;
  const buttons = card.querySelectorAll(".action-btn");
  // Match by text OR dataset marker — survives prior clicks that changed the label
  let autoBtn = Array.from(buttons).find(b => b.textContent === "AutoUpdate") as HTMLElement | null;
  if (!autoBtn) autoBtn = card.querySelector('.action-btn[data-role="autoupdate"]') as HTMLElement | null;
  if (autoBtn) {
    autoBtn.dataset.role = "autoupdate";
    autoBtn.textContent = "Updating...";
    autoBtn.style.pointerEvents = "none";
  }

  // Safety: always restore the button, even on unexpected throw/hang paths
  const resetBtn = (text: string, color: string) => {
    if (!autoBtn) return;
    autoBtn.textContent = text;
    autoBtn.style.color = color;
    autoBtn.style.pointerEvents = "";
  };

  // Closing the window is a Cancel: a reply that comes later must not be saved.
  const op = beginOperation();
  const cancelOp = () => { op.cancelled = true; };
  doc.defaultView?.addEventListener?.("unload", cancelOp, { once: true });

  // Watchdog — if nothing resolves in 60s, flip button to a visible failure state
  // so the user is never left staring at "Updating..." forever.
  const watchdog = setTimeout(() => {
    Zotero.log("[InstantCite] AutoUpdate watchdog fired (60s elapsed with no result) for: " + paper.title);
    op.cancelled = true;
    resetBtn("Timed out", "#d32f2f");
  }, 60000);

  let handledByEarlyReturn = false;
  try {
    Zotero.log("[InstantCite] AutoUpdate start: " + paper.title +
      " | doi=" + (paper.doi ?? "-") + " pmid=" + (paper.pmid ?? "-") + " isbn=" + (paper.isbn ?? "-"));

    const mode = getAutoUpdateMode();
    const done = await runSingleUpdate(paper, doc, mode, op, () => clearTimeout(watchdog));
    if (autoBtn) autoBtn.title = done.lines.join("\n");
    if (done.status !== "updated") {
      handledByEarlyReturn = true;
      resetBtn({ none: "No changes", cancelled: "Cancelled", skipped: "Not changed" }[done.status], "#888");
      return;
    }

    refreshExistingCard(doc, done.item, card);
    resetBtn(done.heldBack ? `Updated, ${done.heldBack} held back` : "Updated!", "#388e3c");
    Zotero.log("[InstantCite] AutoUpdate complete: " + paper.title + " (" + done.applied + " changes, mode=" + mode + ")");
  } catch (err) {
    Zotero.log("[InstantCite] AutoUpdate error: " + err + " | stack: " + ((err as any)?.stack ?? "-"));
    try {
      const leftover = doc.getElementById("instantcite-autoupdate-overlay");
      if (leftover) leftover.remove();
    } catch { /* ignore */ }
    if (isShutDown()) return;
    if (!op.cancelled) {
      resetBtn("Update failed", "#d32f2f");
      if (autoBtn) autoBtn.title = String((err as any)?.message ?? err);
    }
  } finally {
    clearTimeout(watchdog);
    endOperation(op);
    doc.defaultView?.removeEventListener?.("unload", cancelOp);
    // Final safety: if no branch above reset the button, reset it now so the UI
    // is never stuck at "Updating...".
    if (autoBtn && autoBtn.textContent === "Updating..." && !handledByEarlyReturn) {
      resetBtn("Finished", "#888");
    }
  }
}

function filterBySource(win: Window, source: string) {
  if (!currentResults) return;
  selectSource(win.document, source);
  renderCurrentResults(win.document);
}

/** Which source's results are shown; its tab says so, also when a new search goes back to all. */
function selectSource(doc: Document, source: string) {
  activeFilter = source;
  doc.querySelectorAll(".tab").forEach((tab) => {
    const chosen = (tab as HTMLElement).dataset.source === source;
    tab.classList.toggle("active", chosen);
    tab.setAttribute("aria-selected", String(chosen));
    tab.setAttribute("tabindex", chosen ? "0" : "-1");
  });
}

/** The papers in the chosen order. The list itself keeps the search's relevance order. */
function sortPapers(papers: PaperResult[]): PaperResult[] {
  const dir = currentSortDir === "asc" ? 1 : -1;
  switch (currentSortField) {
    case "citations":
      return [...papers].sort((a, b) => dir * ((a.citationCount ?? 0) - (b.citationCount ?? 0)));
    case "date":
      return [...papers].sort((a, b) => dir * ((a.year || 0) - (b.year || 0)));
    default:
      return currentSortDir === "asc" ? [...papers].reverse() : papers;
  }
}

function sortResults(win: Window) {
  renderCurrentResults(win.document);
}

/** The running "add selected" of a window, so that a repeated click does not add or ask twice */
let adding: { doc: Document; run: Promise<number> } | null = null;

/** Add the selected papers to the library. Resolves with the number that could not be added. */
function addSelectedToLibrary(doc: Document): Promise<number> {
  if (adding?.doc === doc) return adding.run;
  const run = addSelected(doc).finally(() => { if (adding?.run === run) adding = null; });
  adding = { doc, run };
  return run;
}

async function addSelected(doc: Document): Promise<number> {
  let failed = 0;
  const fills: ItemPlan[] = [];
  for (const paper of selectedPapers.values()) {
    if ((paper as any)._zoteroItemId) continue; // Already in library
    if ((paper as any)._documentReference) continue; // Belongs to the document, never imported
    try {
      await addToZotero(paper, false, fills);
    } catch (err) {
      failed++;
      Zotero.log("[InstantCite] Error adding: " + err);
    }
  }
  updateSelectionCount(doc);
  await offerAuthors(doc.defaultView, fills);
  return failed;
}

function showAddFailure(btn: HTMLElement | null, failed: number) {
  if (!btn) return;
  setCiteButton(btn.ownerDocument, failed + (failed === 1 ? " paper" : " papers") + " not added. Retry", { color: "#d32f2f" });
}

/** Outside a citation: add the selected papers and close, or stay open when some failed. */
async function addSelectedAndClose(win: Window) {
  const btn = win.document.getElementById("add-cite-btn") as HTMLElement | null;
  if (btn) btn.style.pointerEvents = "none";
  const failed = await addSelectedToLibrary(win.document);
  if (win.closed) return;
  if (btn) btn.style.pointerEvents = "";
  if (failed > 0) showAddFailure(btn, failed);
  else closeDialogWindow(win);
}

/** A short answer on the Merge button itself */
function showMergeNote(doc: Document, text: string) {
  const btn = doc.getElementById("merge-btn");
  if (!btn) return;
  btn.textContent = text;
  setTimeout(() => updateMergeButton(doc), 2500);
}

/** The merge that is being prepared, so that a repeated click does not open it twice */
let preparingMerge: Document | null = null;

/** Open the merge dialog with the selected references. */
async function handleMergeSelected(win: Window, doc: Document) {
  if (preparingMerge === doc || doc.getElementById("merge-fills")) return;
  const selection = selectedPapers;
  const online = Array.from(selection.values()).filter(p => !(p as any)._zoteroItemId && !(p as any)._documentReference);
  // Online records as unsaved items. One that the library already holds stands for that item.
  const drafts = new Map<PaperResult, Zotero.Item>();
  if (online.length > 0) {
    preparingMerge = doc;
    try {
      if (adding?.doc === doc) await adding.run; // The same papers may be on their way into the library
      const local = Array.from(selection.values()).map(p => (p as any)._zoteroItemId && getLibraryItem((p as any)._zoteroItemId)).find(Boolean);
      const libraryID = local?.libraryID ?? Zotero.Libraries.userLibraryID;
      for (const paper of online) {
        const existing = await findExisting(paper, libraryID);
        if (existing) (paper as any)._zoteroItemId = existing.id;
        else drafts.set(paper, await buildItem(paper, libraryID));
      }
    } finally {
      preparingMerge = null;
    }
    if (win.closed || selection !== selectedPapers) return; // Another citation took over the window
  }

  const items: Zotero.Item[] = [];
  const paperKeysToRemove: string[] = [];

  for (const [key, paper] of selectedPapers.entries()) {
    const draft = drafts.get(paper);
    if (draft) {
      items.push(draft);
      paperKeysToRemove.push(key);
      continue;
    }
    const id = (paper as any)._zoteroItemId;
    if (!id) continue;
    const item = getLibraryItem(id);
    if (item) {
      // Several occurrences of one work are a single item to merge
      if (!items.some(other => other.id === item.id)) items.push(item);
      paperKeysToRemove.push(key);
    }
  }

  if (items.length < 2) {
    Zotero.log("[InstantCite] Merge requested for fewer than 2 different items");
    if (online.length > 0) showMergeNote(doc, "Already one library item");
    return;
  }

  openMergeDialog(doc, {
    items,
    check: () => {
      if ([...drafts.keys()].some(p => (p as any)._zoteroItemId)) {
        throw new Error("One of the online results has been added to the library meanwhile. Close this window and choose Merge again.");
      }
    },
    onMerged: (master) => {
      autoPick = null; // The user has decided about it
      Zotero.log("[InstantCite] Merge succeeded, master id=" + master.id);
      for (const [paper, draft] of drafts) {
        if (draft !== master) continue;
        (paper as any)._zoteroItemId = master.id;
        // As for any other added paper: outside a citation its PDF is looked for
        if (!integrationIO) addToZotero(paper).catch(err => Zotero.log("[InstantCite] After the merge: " + err));
      }
      // Outside a citation the merged items leave the selection (secondaries are
      // trashed). While citing, all of them point to the master, and only an
      // entry that would now repeat another one goes. References the citation
      // already held come first, so that none loses its position.
      const isMaster = (key: string) => (selectedPapers.get(key) as any)?._zoteroItemId === master.id;
      const rank = (key: string) => (originalCitationItems.has(key) ? 0 : 2) + (isMaster(key) ? 0 : 1);
      const entries = paperKeysToRemove
        .filter(key => selectedPapers.has(key))
        .map(key => ({ key, rank: rank(key), signature: occurrenceSignature(key), work: (selectedPapers.get(key) as any)._zoteroItemId }))
        .sort((x, y) => x.rank - y.rank);
      const kept = new Set<string>();
      // A plain entry next to others of its own work was cited on purpose
      const citedAgain = (work: number) => entries.filter(e => e.work === work && e.rank < 2).length > 1;
      for (const { key, rank, signature, work } of entries) {
        (selectedPapers.get(key) as any)._zoteroItemId = master.id;
        // Rank 0: the master as the citation already had it, never a result of the merge
        const repeats = rank > 0 && kept.size > 0 && (kept.has(signature) || (!signature && !(rank < 2 && citedAgain(work))));
        if (!integrationIO || repeats) selectedPapers.delete(key);
        else kept.add(signature);
      }
      markCitationChanged();
      syncExistingCards(doc);
      updateSelectionCount(doc);
      // Re-run the current search so the results list reflects the new state
      // (master appears once, secondaries gone from local search results).
      const searchInput = doc.getElementById("search-input") as HTMLInputElement | null;
      if (searchInput && searchInput.value.trim()) {
        performFullSearch(win, false); // What the merge left selected is what counts
      }
    },
  });
}

function showNothingSelected(doc: Document) {
  setCiteButton(doc, "No papers selected!", { color: "#d32f2f" });
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    setCiteButton(doc, citeLabel());
  }, 2000);
}

async function addAndCiteSelected(
  win: Window,
  acceptCitation: (items: Array<Record<string, any>>) => void,
) {
  const session = integrationIO;
  if (session && citingIO === session) return;
  citingIO = session;
  try {
    await citeSelected(win, acceptCitation);
  } finally {
    if (citingIO === session) citingIO = null;
  }
}

async function citeSelected(
  win: Window,
  acceptCitation: (items: Array<Record<string, any>>) => void,
) {
  const doc = win.document;
  const citeBtn = doc.getElementById("add-cite-btn") as HTMLElement | null;

  // Guard: verify integration state is still valid (could be cleared by race condition)
  if (!integrationIO || !integrationAcceptCb) {
    Zotero.log("[InstantCite] addAndCiteSelected: integration state already cleared (race condition?)");
    setCiteButton(doc, "Integration lost — retry", { color: "#d32f2f" });
    return;
  }

  if (selectedPapers.size === 0) {
    Zotero.log("[InstantCite] addAndCiteSelected: no papers selected, nothing to cite");
    showNothingSelected(doc);
    return;
  }

  const session = integrationIO;
  // A closed window may tell of it only later: until then the session still looks open
  const wanted = () => integrationIO === session && !win.closed;
  if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }

  // Visual feedback + block double-clicks
  setCiteButton(doc, "Citing...", { busy: true });

  Zotero.log("[InstantCite] Citing " + selectedPapers.size + " selected papers");
  const existing: Array<{ index: number; item: Record<string, any> }> = [];
  const added: Array<{ signature: string; item: Record<string, any> }> = [];
  const fills: ItemPlan[] = [];
  let failed = 0;

  for (const [key, paper] of [...selectedPapers.entries()]) {
    const props = citationPropsMap.get(key);
    const original = originalCitationItems.get(key);

    // Already in the citation: it goes back as it was, with the user's changes only
    if (original) {
      let item = props ? applyCitationProps(original.item, props) : { ...original.item };
      const libraryId = (paper as any)._zoteroItemId;
      if (libraryId && item.id == null) item.id = item.itemID;
      if (libraryId && String(libraryId) !== String(item.id ?? item.itemID)) {
        // Merged into another item meanwhile: the stored data describes the old one
        item = { ...item, id: libraryId };
        for (const name of ["itemID", "uris", "uri", "itemData"]) delete item[name];
      }
      existing.push({ index: original.index, item });
      continue;
    }

    // Cited elsewhere in the document: the same way, or the bibliography would list it twice
    const cited = citationItemFor(paper);
    if (cited) {
      added.push({ signature: citationPropsSignature(props), item: props ? applyCitationProps(cited, props) : cited });
      continue;
    }
    // Without an address and its data Zotero could not store it, and it is never imported
    if ((paper as any)._documentReference) { failed++; continue; }

    let itemId: number;
    if ((paper as any)._zoteroItemId) {
      itemId = (paper as any)._zoteroItemId;
      Zotero.log("[InstantCite] Existing item: " + key + " → id=" + itemId);
    } else {
      try {
        const item = await addToZotero(paper, true, fills); // skipPDF for speed during cite
        itemId = item.id;
        Zotero.log("[InstantCite] Added/found item: " + key + " → id=" + itemId);
      } catch (err) {
        Zotero.log("[InstantCite] FAILED to add paper " + key + ": " + err);
        failed++;
        continue;
      }
      if (!wanted()) break; // Cancelled meanwhile: add no more papers
    }
    added.push({
      signature: citationPropsSignature(props),
      item: props ? applyCitationProps({ id: itemId }, props) : { id: itemId },
    });
  }

  // What the citation already held keeps its order, new papers follow
  existing.sort((a, b) => a.index - b.index);
  const uniqueItems = existing.map(e => e.item);

  // The same paper can be chosen from two sources, or be in the citation already:
  // it counts once, unless the user gave the new one its own locator or prefix.
  const sameItem = (a: Record<string, any>, b: Record<string, any>) => String(a.id) === String(b.id);
  added.forEach(({ signature, item }, i) => {
    const repeated = signature
      ? added.slice(0, i).some(o => o.signature === signature && sameItem(o.item, item))
      : uniqueItems.some(o => sameItem(o, item)) || added.slice(i + 1).some(o => o.signature && sameItem(o.item, item));
    if (!repeated) uniqueItems.push(item);
  });

  Zotero.log("[InstantCite] Citation items: " + uniqueItems.length + " ids: " + uniqueItems.map(i => i.id).join(","));

  // Before the citation is sent, so that it shows the authors
  await offerAuthors(win, fills, wanted);

  // Re-check integration state hasn't been cancelled during async addToZotero calls
  // and that no other citation has taken its place
  if (!wanted() || !integrationAcceptCb) {
    Zotero.log("[InstantCite] WARNING: integration state cleared during async cite! Citation may not be inserted.");
    setCiteButton(doc, "Integration lost", { color: "#d32f2f" });
    return;
  }

  // A citation with papers silently missing is worse than none: stay open for a retry.
  if (failed > 0) {
    showAddFailure(citeBtn, failed);
    return;
  }

  if (uniqueItems.length > 0) {
    // An order the user chose must not be undone by a style that sorts
    const ordered = userOrdered.has(selectedPapers) && session.sortable ? session.citation : null;
    const properties = ordered?.properties;
    if (ordered) ordered.properties = { ...properties, unsorted: true };
    // When Zotero does not take it, the error reaches the button as "Retry" and the citation stays open
    try {
      acceptCitation(uniqueItems);
    } catch (err) {
      if (ordered) ordered.properties = properties;
      throw err;
    }
    Zotero.log("[InstantCite] acceptCitation completed successfully");
    clearIntegrationState();
  } else {
    Zotero.log("[InstantCite] No unique items to cite after dedup");
  }

  closeDialogWindow(win);
}

/** Bring the cards of the current citation in line with the selection */
function syncExistingCards(doc: Document) {
  doc.querySelectorAll(".existing-item-card").forEach((el) => {
    const card = el as HTMLElement;
    const checkbox = card.querySelector(".result-checkbox") as HTMLInputElement | null;
    const selected = selectedPapers.has(card.dataset.paperKey ?? "");
    if (checkbox) checkbox.checked = selected;
    card.classList.toggle("selected", selected);
  });
}

function updateSelectionCount(doc: Document) {
  if (batching) return;
  const el = doc.getElementById("selection-count");
  if (el) el.textContent = selectedPapers.size + " selected";

  // Update citation details panel (integration mode only)
  const panel = doc.getElementById("citation-details-panel");
  if (panel) {
    if (selectedPapers.size > 0) {
      panel.style.display = "";
      renderCitationDetailsPanel(doc);
    } else {
      panel.style.display = "none";
    }
  }

  updateMergeButton(doc);
  showPage(doc);
  bulk?.refresh();
}

/** Merge button: visible when 2+ different references are selected */
function updateMergeButton(doc: Document) {
  const mergeBtn = doc.getElementById("merge-btn") as HTMLButtonElement | null;
  if (mergeBtn) {
    const count = countMergeable();
    if (count >= 2) {
      mergeBtn.style.display = "";
      mergeBtn.textContent = "Merge " + count;
    } else {
      mergeBtn.style.display = "none";
    }
  }
}

/** Selected references, a work cited several times counted once; 0 when one belongs to the document only */
function countMergeable(): number {
  const ids = new Set<string>();
  for (const [key, paper] of selectedPapers.entries()) {
    if ((paper as any)._documentReference) return 0;
    ids.add(String((paper as any)._zoteroItemId || "online:" + key));
  }
  return ids.size;
}


function showError(doc: Document, message: string) {
  const container = doc.getElementById("results-container");
  if (!container) return;
  container.textContent = "";
  const div = doc.createElement("div");
  div.className = "empty-state";
  div.textContent = message;
  container.appendChild(div);
}

/** Locator label options matching Zotero's CSL locator types */
const LOCATOR_LABELS: Array<{ value: string; label: string }> = [
  { value: "page", label: "Page(s)" },
  { value: "paragraph", label: "Paragraph" },
  { value: "line", label: "Line" },
  { value: "chapter", label: "Chapter" },
  { value: "section", label: "Section" },
  { value: "figure", label: "Figure" },
  { value: "column", label: "Column" },
  { value: "verse", label: "Verse" },
  { value: "volume", label: "Volume" },
  { value: "issue", label: "Issue" },
  { value: "note", label: "Note" },
  { value: "folio", label: "Folio" },
  { value: "sub verbo", label: "Sub verbo" },
];

/** Get or create default citation props for a paper key */
function getCitationProps(key: string): CitationProps {
  let props = citationPropsMap.get(key);
  if (!props) {
    props = { locator: "", label: "page", prefix: "", suffix: "", suppressAuthor: false };
    citationPropsMap.set(key, props);
  }
  return props;
}

/** Take a reference out of the selection, also when no search shows it any more */
function removeSelected(doc: Document, key: string) {
  const paper = selectedPapers.get(key);
  if (!paper || selectionInUse(doc)) return;
  if (autoPick?.id === key) autoPick = null; // The user has decided about it
  declined.push(paper);
  const index = Array.from(selectedPapers.keys()).indexOf(key);
  removed.push({ selection: selectedPapers, key, paper, index });
  setTicked(doc, key);
  syncExistingCards(doc);
  // The button is gone: the keyboard goes on from its neighbour
  const buttons = selectedPapers.size > 0 ? doc.querySelectorAll(".citation-detail-remove") : [];
  ((buttons[Math.min(index, buttons.length - 1)] ?? doc.getElementById("search-input")) as HTMLElement | null)?.focus();
}

/** Render every selected paper, from whichever search, with its citation fields when there is a citation */
function renderCitationDetailsPanel(doc: Document) {
  const list = doc.getElementById("citation-details-list");
  if (!list) return;
  const shown = new Set((Array.from(list.children) as HTMLElement[]).map(r => r.dataset.paperKey));
  const panel = list.parentElement;
  const scrollTop = panel?.scrollTop ?? 0;
  list.textContent = "";
  const heading = doc.getElementById("citation-details-title");
  if (heading) heading.textContent = (integrationIO ? "Citation Details" : "Selected references") + " (" + selectedPapers.size + ")";
  const hint = doc.getElementById("citation-details-hint");
  if (hint) hint.style.display = integrationIO ? "" : "none";

  for (const [key, paper] of selectedPapers.entries()) {
    const props = getCitationProps(key);
    const row = doc.createElement("div");
    row.className = "citation-detail-row";
    row.setAttribute("role", "listitem");
    row.addEventListener("input", markCitationChanged);
    row.addEventListener("change", markCitationChanged);

    // Paper title (truncated)
    row.dataset.paperKey = key;
    const titleSpan = doc.createElement("span");
    titleSpan.className = "citation-detail-title";
    const shownTitle = (paper.shownTitle ?? paper.title) || "Untitled";
    titleSpan.textContent = shownTitle;
    const who = paper.authors?.[0]?.lastName || paper.authors?.[0]?.name;
    titleSpan.title = [who, paper.year || "", shownTitle].filter(Boolean).join(", ");

    const removeBtn = doc.createElement("button") as HTMLButtonElement;
    removeBtn.type = "button";
    removeBtn.className = "citation-detail-remove";
    removeBtn.textContent = "\u00d7";
    removeBtn.title = "Remove from the selection";
    removeBtn.setAttribute("aria-label", "Remove from the selection: " + shownTitle);
    removeBtn.addEventListener("click", () => removeSelected(doc, key));
    row.appendChild(removeBtn);
    row.appendChild(titleSpan);
    if (integrationIO && selectedPapers.size > 1 && !originalCitationItems.has(key)) {
      row.appendChild(moveButton(doc, key, -1, shownTitle));
      row.appendChild(moveButton(doc, key, 1, shownTitle));
    }
    if (!integrationIO) {
      row.classList.add("title-only");
      list.appendChild(row);
      continue;
    }

    // Prefix
    const prefixField = doc.createElement("div");
    prefixField.className = "citation-detail-field";
    const prefixLabel = doc.createElement("span");
    prefixLabel.className = "citation-detail-label";
    prefixLabel.textContent = "Prefix:";
    prefixField.appendChild(prefixLabel);
    const prefixInput = doc.createElement("input") as HTMLInputElement;
    prefixInput.type = "text";
    prefixInput.className = "citation-detail-input prefix-input";
    prefixInput.value = props.prefix;
    prefixInput.placeholder = "e.g. see ";
    prefixInput.setAttribute("aria-label", "Prefix for " + shownTitle);
    prefixInput.addEventListener("input", () => { props.prefix = prefixInput.value; });
    prefixField.appendChild(prefixInput);
    row.appendChild(prefixField);

    // Locator type (dropdown)
    const locTypeField = doc.createElement("div");
    locTypeField.className = "citation-detail-field";
    const locSelect = doc.createElement("select");
    locSelect.className = "citation-detail-select";
    locSelect.setAttribute("aria-label", "Kind of locator for " + shownTitle);
    const labels = LOCATOR_LABELS.some(opt => opt.value === props.label)
      ? LOCATOR_LABELS
      : [{ value: props.label, label: props.label }, ...LOCATOR_LABELS]; // Set elsewhere, shown as it is
    for (const opt of labels) {
      const option = doc.createElement("option");
      option.value = opt.value;
      option.textContent = opt.label;
      if (opt.value === props.label) option.selected = true;
      locSelect.appendChild(option);
    }
    locSelect.addEventListener("change", () => { props.label = locSelect.value; });
    locTypeField.appendChild(locSelect);
    row.appendChild(locTypeField);

    // Locator value
    const locField = doc.createElement("div");
    locField.className = "citation-detail-field";
    const locInput = doc.createElement("input") as HTMLInputElement;
    locInput.type = "text";
    locInput.className = "citation-detail-input locator-input";
    locInput.value = props.locator;
    locInput.placeholder = "e.g. 23-45";
    locInput.setAttribute("aria-label", "Page or other locator for " + shownTitle);
    locInput.addEventListener("input", () => { props.locator = locInput.value; });
    locField.appendChild(locInput);
    row.appendChild(locField);

    // Suffix
    const suffixField = doc.createElement("div");
    suffixField.className = "citation-detail-field";
    const suffixLabel = doc.createElement("span");
    suffixLabel.className = "citation-detail-label";
    suffixLabel.textContent = "Suffix:";
    suffixField.appendChild(suffixLabel);
    const suffixInput = doc.createElement("input") as HTMLInputElement;
    suffixInput.type = "text";
    suffixInput.className = "citation-detail-input suffix-input";
    suffixInput.value = props.suffix;
    suffixInput.placeholder = "e.g. , table 3";
    suffixInput.setAttribute("aria-label", "Suffix for " + shownTitle);
    suffixInput.addEventListener("input", () => { props.suffix = suffixInput.value; });
    suffixField.appendChild(suffixInput);
    row.appendChild(suffixField);

    // Suppress author
    const suppressField = doc.createElement("div");
    suppressField.className = "citation-detail-suppress";
    const suppressCheck = doc.createElement("input") as HTMLInputElement;
    suppressCheck.type = "checkbox";
    suppressCheck.checked = props.suppressAuthor;
    suppressCheck.setAttribute("aria-label", "Omit author for " + shownTitle);
    suppressCheck.addEventListener("change", () => { props.suppressAuthor = suppressCheck.checked; });
    suppressField.appendChild(suppressCheck);
    const suppressLabel = doc.createElement("span");
    suppressLabel.textContent = "Omit author";
    suppressField.appendChild(suppressLabel);
    row.appendChild(suppressField);

    list.appendChild(row);
  }

  // The list is low: bring what was just added into view, else leave it where it was
  if (panel) {
    const added = (Array.from(list.children) as HTMLElement[]).some(r => !shown.has(r.dataset.paperKey));
    panel.scrollTop = added ? panel.scrollHeight : scrollTop;
  }
}

/** Up or down among the new references; Alt+arrows do the same, so Tab passes these by */
function moveButton(doc: Document, key: string, step: -1 | 1, title: string): HTMLElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "citation-detail-move";
  button.dataset.step = String(step);
  button.tabIndex = -1;
  button.textContent = step < 0 ? "\u25B2" : "\u25BC";
  button.title = step < 0 ? "Move up (Alt+Up)" : "Move down (Alt+Down)";
  button.setAttribute("aria-label", (step < 0 ? "Move up: " : "Move down: ") + title);
  const keys = [...selectedPapers.keys()];
  const beyond = step < 0 ? keys.slice(0, keys.indexOf(key)) : keys.slice(keys.indexOf(key) + 1);
  if (!beyond.some(k => !originalCitationItems.has(k))) button.setAttribute("aria-disabled", "true");
  button.addEventListener("click", () => {
    reorderSelected(doc, key, step);
    const row = Array.from(doc.querySelectorAll<HTMLElement>(".citation-detail-row")).find(r => r.dataset.paperKey === key);
    row?.querySelector<HTMLElement>(`.citation-detail-move[data-step="${step}"]`)?.focus();
  });
  return button;
}

/** Save current source checkbox states to preferences */
function saveSourceSelections(doc: Document) {
  const disabled: string[] = [];
  doc.querySelectorAll(".source-checkbox").forEach((cb) => {
    const checkbox = cb as HTMLInputElement;
    const source = checkbox.dataset.source ?? "";
    if (!checkbox.checked && source) disabled.push(source);
  });
  setDisabledSources(disabled);
  describeFilters(doc);
}

/** Restore source checkbox states from preferences */
function restoreSourceSelections(doc: Document) {
  const disabledSet = new Set(getDisabledSources());
  doc.querySelectorAll(".source-checkbox").forEach((cb) => {
    const checkbox = cb as HTMLInputElement;
    const source = checkbox.dataset.source ?? "";
    if (source) {
      checkbox.checked = !disabledSet.has(source);
    }
  });
  describeFilters(doc);
}
