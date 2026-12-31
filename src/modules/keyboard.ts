/**
 * The keyboard of the search dialog: Shift+Enter inserts from anywhere, and the
 * arrows, F6 and a few plain keys reach the results and the selected references.
 */

/** Panels drawn over the dialog: the keys are theirs while one is open */
export const PANELS = ".edit-overlay, #instantcite-autoupdate-overlay";

export type ShortcutAction =
  | "insert" | "insertAlso" | "close" | "next" | "previous" | "first" | "last" | "toggle" | "remove"
  | "moveUp" | "moveDown" | "nextArea" | "previousArea" | "search" | "locator" | "locatorAnywhere"
  | "restore" | "documentFilter" | "filters" | "help";

export interface Shortcut {
  action: ShortcutAction;
  /** "Modifier+key", as in KeyboardEvent.key; "Space" is the space bar */
  keys: string[];
  /** Where it works, for the interface to show */
  where: string;
  label: string;
}

/** The only list of the dialog's keys: change them here */
export const SHORTCUTS: Shortcut[] = [
  { action: "insert", keys: ["Shift+Enter"], where: "Anywhere", label: "Insert the selected references" },
  { action: "insertAlso", keys: ["Ctrl+Enter"], where: "Anywhere", label: "Insert the selected references" },
  { action: "close", keys: ["Escape"], where: "Anywhere", label: "Close without inserting; twice with two or more references chosen" },
  { action: "next", keys: ["ArrowDown"], where: "Search field and lists", label: "Next reference" },
  { action: "previous", keys: ["ArrowUp"], where: "Lists", label: "Previous reference, or back to the search field" },
  { action: "first", keys: ["Home"], where: "Lists", label: "First reference" },
  { action: "last", keys: ["End"], where: "Lists", label: "Last reference" },
  { action: "toggle", keys: ["Space", "Enter"], where: "Results", label: "Select or unselect" },
  { action: "remove", keys: ["Delete", "Backspace"], where: "Lists", label: "Remove from the selection" },
  { action: "moveUp", keys: ["Alt+ArrowUp"], where: "Selected references", label: "Move a new reference up" },
  { action: "moveDown", keys: ["Alt+ArrowDown"], where: "Selected references", label: "Move a new reference down" },
  { action: "nextArea", keys: ["F6"], where: "Anywhere", label: "Search field, results, selected references" },
  { action: "previousArea", keys: ["Shift+F6"], where: "Anywhere", label: "The same, backwards" },
  { action: "search", keys: ["/"], where: "Lists", label: "Search field" },
  { action: "locator", keys: ["p"], where: "Lists", label: "Page of this reference" },
  { action: "locatorAnywhere", keys: ["F2", "Alt+p"], where: "Anywhere", label: "Page of this or of the last selected reference" },
  { action: "restore", keys: ["Ctrl+z", "Meta+z"], where: "Outside text fields", label: "Bring back the reference just removed" },
  { action: "documentFilter", keys: ["Alt+d"], where: "Anywhere", label: "Only references cited in this document" },
  { action: "filters", keys: ["Alt+f"], where: "Anywhere", label: "Show or hide the filters: sources, years, open access" },
  { action: "help", keys: ["F1", "?"], where: "F1 anywhere, ? outside text fields", label: "Show or hide these shortcuts" },
];

export function matchesShortcut(e: KeyboardEvent, action: ShortcutAction): boolean {
  // With Alt (Option on macOS) a letter key types another character: its place on the keyboard tells
  const key = e.altKey && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase()
    : e.key === " " ? "Space" : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  return SHORTCUTS.find(s => s.action === action)!.keys.some((combo) => {
    const parts = combo.split("+");
    const wanted = parts.pop()!;
    // "/" and "?" need Shift on many keyboard layouts
    return key === wanted && e.ctrlKey === parts.includes("Ctrl") && e.altKey === parts.includes("Alt")
      && e.metaKey === parts.includes("Meta") && (wanted === "/" || wanted === "?" || e.shiftKey === parts.includes("Shift"));
  });
}

/** An input method is still putting characters together */
export const isComposing = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

export interface KeyboardHost {
  insert(): void;
  /** Take a selected reference out */
  remove(key: string): void;
  /** Move a selected reference one place among the new ones */
  move(key: string, step: -1 | 1): void;
  /** Bring back the reference removed last */
  restore(): void;
  /** Filled in by the interface; without them the keys are left alone */
  documentFilter?(): void;
  filters?(): void;
  help?(): void;
}

/**
 * Swap `key` with its nearest neighbour that may move. References already in the
 * citation keep their place there, so they neither move nor are passed over.
 */
export function moveSelected<V>(map: Map<string, V>, key: string, step: -1 | 1, fixed: (key: string) => boolean): boolean {
  if (!map.has(key) || fixed(key)) return false;
  const entries = [...map];
  const from = entries.findIndex(([k]) => k === key);
  let to = from + step;
  while (entries[to] && fixed(entries[to][0])) to += step;
  if (!entries[to]) return false;
  [entries[from], entries[to]] = [entries[to], entries[from]];
  // The same Map: its identity says which citation it belongs to
  map.clear();
  for (const [k, v] of entries) map.set(k, v);
  return true;
}

/**
 * Redraw the results without moving the card the user is on. With `keepScroll`
 * the list also stays where it was when no card has the focus.
 */
export function keepRow(doc: Document, redraw: () => void, keepScroll = false) {
  const list = doc.getElementById("results-container");
  if (!list) return redraw();
  const top = list.scrollTop;
  const card = doc.activeElement?.closest?.("#results-container .result-card") as HTMLElement | null | undefined;
  const offset = card?.offsetTop ?? 0;
  redraw();
  const now = card && (Array.from(list.children) as HTMLElement[]).find(c => c.dataset.paperId === card.dataset.paperId);
  if (now) list.scrollTop = top + now.offsetTop - offset;
  else if (keepScroll) list.scrollTop = top;
}

const all = (doc: Document, selector: string) => Array.from(doc.querySelectorAll<HTMLElement>(selector));
const cards = (doc: Document) => all(doc, "#existing-items-container .result-card, #results-container .result-card");
const rows = (doc: Document) => all(doc, "#citation-details-list .citation-detail-row");
const rowControl = (row: HTMLElement) => row.querySelector<HTMLElement>(".citation-detail-remove")!;
const checkboxOf = (card: HTMLElement) => card.querySelector<HTMLInputElement>(".result-checkbox")!;
const keyOf = (el: HTMLElement) => el.dataset.paperKey ?? el.dataset.paperId!;
const searchField = (doc: Document) => doc.getElementById("search-input") as HTMLInputElement | null;

function focusOn(el?: HTMLElement | null) {
  if (!el) return;
  el.focus();
  el.scrollIntoView?.({ block: "nearest" });
}

/** A field where plain keys and arrows mean text. localName: the page is XHTML, where tagName is lower case. */
function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  if (el.localName === "textarea" || el.localName === "select") return true;
  return el.localName === "input" && !["checkbox", "radio", "button"].includes((el as HTMLInputElement).type);
}

/** Search field, results, selected references: go to the next one that has something */
function cycleArea(doc: Document, at: Element | null, step: 1 | -1) {
  const current = at?.closest("#citation-details-panel") ? 2 : at?.closest(".result-card") ? 1 : 0;
  const targets = [
    () => searchField(doc),
    () => { const card = cards(doc)[0]; return card && checkboxOf(card); },
    () => { const row = rows(doc)[0]; return row && rowControl(row); },
  ];
  for (let i = 1; i < 3; i++) {
    const target = targets[(current + i * step + 3) % 3]();
    if (target) return focusOn(target);
  }
}

/** The page field of a selected reference; nothing outside a citation */
function focusLocator(doc: Document, at: Element | null, anywhere: boolean) {
  const own = at?.closest<HTMLElement>(".result-card, .citation-detail-row");
  const list = rows(doc);
  const row = own ? list.find(r => r.dataset.paperKey === keyOf(own)) : anywhere ? list[list.length - 1] : undefined;
  const field = row?.querySelector<HTMLInputElement>(".locator-input");
  focusOn(field);
  field?.select();
}

function move(doc: Document, row: HTMLElement, step: -1 | 1, host: KeyboardHost) {
  const controls = (r: HTMLElement) => all(doc, "#citation-details-list button, #citation-details-list input, #citation-details-list select")
    .filter(c => r.contains(c));
  const index = controls(row).indexOf(doc.activeElement as HTMLElement);
  const key = row.dataset.paperKey!;
  host.move(key, step);
  const now = rows(doc).find(r => r.dataset.paperKey === key);
  if (now) focusOn(controls(now)[index]);
}

function navigate(e: KeyboardEvent, doc: Document, host: KeyboardHost): boolean {
  const at = doc.activeElement;
  const is = (action: ShortcutAction) => matchesShortcut(e, action);
  if (is("nextArea") || is("previousArea")) {
    cycleArea(doc, at, is("nextArea") ? 1 : -1);
    return true;
  }
  if (is("locatorAnywhere")) {
    focusLocator(doc, at, true);
    return true;
  }
  for (const action of ["help", "documentFilter", "filters"] as const) {
    if (!is(action) || !host[action] || (e.key === "?" && isTextEntry(at))) continue;
    host[action]!();
    return true;
  }
  if (is("restore") && !isTextEntry(at)) {
    if (!e.repeat) host.restore();
    return true;
  }

  const card = at?.closest<HTMLElement>(".result-card");
  const row = at?.closest<HTMLElement>(".citation-detail-row");
  if (row && (is("moveUp") || is("moveDown"))) {
    if (at!.localName === "select") return false;
    if (!e.repeat) move(doc, row, is("moveUp") ? -1 : 1, host);
    return true;
  }

  if (at === searchField(doc) || at === doc.body || !at) {
    const first = is("next") ? cards(doc)[0] : undefined;
    if (first) focusOn(checkboxOf(first));
    return !!first;
  }
  if ((!card && !row) || isTextEntry(at)) return false;

  const list = card ? cards(doc) : rows(doc);
  const index = list.indexOf((card ?? row)!);
  const go = (i: number) => focusOn(card ? checkboxOf(list[i]) : rowControl(list[i]));
  if (is("next")) { if (index < list.length - 1) go(index + 1); }
  else if (is("previous")) { if (index > 0) go(index - 1); else if (card) focusOn(searchField(doc)); }
  else if (is("first")) go(0);
  else if (is("last")) go(list.length - 1);
  else if (is("search")) focusOn(searchField(doc));
  else if (is("locator")) focusLocator(doc, at, false);
  else if (is("remove")) {
    // A held key must not empty the selection
    if (e.repeat) return true;
    if (row) host.remove(row.dataset.paperKey!);
    else if (checkboxOf(card!).checked) checkboxOf(card!).click();
  } else if (card && e.key === "Enter" && is("toggle") && at === checkboxOf(card)) {
    // Space ticks a checkbox by itself; Enter does so here
    if (!e.repeat) {
      checkboxOf(card).click();
      card.scrollIntoView?.({ block: "nearest" });
    }
  } else return false;
  return true;
}

/** A list of the keys inside the window; not modal, and Escape gives the focus back */
export function toggleShortcutHelp(doc: Document) {
  if (closeShortcutHelp(doc)) return;
  const from = doc.activeElement as HTMLElement | null;
  const panel = doc.createElement("div");
  panel.id = "shortcut-help";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Keyboard shortcuts");
  panel.tabIndex = -1;
  const close = doc.createElement("button");
  close.type = "button";
  close.className = "footer-btn";
  close.textContent = "Close (Esc)";
  close.addEventListener("click", () => closeShortcutHelp(doc));
  const table = doc.createElement("table");
  // Insert and Ctrl+Enter do the same: one line for both
  for (const shortcut of SHORTCUTS.filter(s => s.action !== "insertAlso")) {
    const row = doc.createElement("tr");
    table.appendChild(row);
    const keys = shortcut.action === "insert" ? [...shortcut.keys, "Ctrl+Enter"] : shortcut.keys.filter(k => k !== "Meta+z");
    row.appendChild(doc.createElement("th")).textContent = keys.join(", ").replace(/Arrow/g, "");
    row.appendChild(doc.createElement("td")).textContent = shortcut.label;
    row.title = shortcut.where;
  }
  panel.append(table, close);
  (panel as any)._from = from;
  (doc.querySelector(".dialog") ?? doc.body).appendChild(panel);
  panel.focus();
}

/** False when it was not open */
export function closeShortcutHelp(doc: Document): boolean {
  const panel = doc.getElementById("shortcut-help");
  if (!panel) return false;
  const hadFocus = panel.contains(doc.activeElement);
  panel.remove();
  if (hadFocus) (panel as any)._from?.focus?.();
  return true;
}

export function setupDialogKeys(win: Window, host: KeyboardHost) {
  const doc = win.document;

  win.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "Escape" || isComposing(e) || !closeShortcutHelp(doc)) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // Before every other handler: a field must not start a search, nor a focused button be pressed
  win.addEventListener("keydown", (e: KeyboardEvent) => {
    if (!matchesShortcut(e, "insert")) return;
    if (isComposing(e)) return e.stopPropagation();
    const panel = doc.querySelector(PANELS);
    if (panel?.contains(e.target as Node)) return; // A new line in its text, or whatever the panel does
    e.preventDefault();
    e.stopPropagation();
    if (!panel && !e.repeat) host.insert();
  }, true);

  win.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.defaultPrevented || isComposing(e) || doc.querySelector(PANELS)) return;
    if (navigate(e, doc, host)) e.preventDefault();
  });
}
