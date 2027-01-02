/**
 * The list mode of the search dialog: a pasted text with several identifiers or
 * references becomes rows, resolved by `startBulk`. Exact records are ticked
 * into the ordinary selection, so inserting works as everywhere else.
 */
import type { PaperResult } from "./api/types";
import type { BulkEntry, BulkRun, BulkState, Extraction, IdentifierKind } from "./contracts";
import { localKey, startBulk, type BulkDeps, type Wanted } from "./bulk-resolver";
import { normalizeTitle } from "./utils/doi";
import { extractIdentifiers } from "./utils/identifier-extractor";
import { pastedPage } from "./utils/typed-locator";
import { urlMatchKey } from "./utils/url-identifiers";
import { detectQueryType, normalizeISBN } from "./utils/query-detector";
import { sortByProvenance } from "./utils/document-priority";
import { getSearchableLibraryIDs, zoteroItemToPaperResult } from "./api/zotero-local";
import { lookupIdentifiers, orchestrateSearch } from "./search-orchestrator";
import { currentDocumentContext, onDocumentContextChange } from "./document-context";
import { askUser, type AskConsent } from "./source-consent";
import { isComposing } from "./keyboard";

export interface BulkHost {
  /** The same work may be selected under another id */
  isSelected(paper: PaperResult): boolean;
  /** The same path as ticking a result card; `page` is the one typed after its identifier */
  select(paper: PaperResult, on: boolean, page?: string): void;
  /** The identifier of a work already selected was given with a page */
  givePage(paper: PaperResult, page: string): void;
  /** Several changes to the selection, drawn once */
  batch(change: () => void): void;
  /** Put these selected papers in this order */
  order(papers: PaperResult[]): void;
  /** Leave the list and search for this text */
  searchText(text: string): void;
  /** Leave the list with this text in the search field. It may be a sentence of the manuscript: the user sees it before it is sent. */
  editText(text: string): void;
  showBulk(on: boolean): void;
  /** The sources switched on */
  sources(): string[];
}

export interface BulkPanel {
  /** A search for text typed by hand, and the page typed after it: true when the list took it over */
  takeQuery(query: string, page?: string): boolean;
  /** The selection changed elsewhere */
  refresh(): void;
  /** Stop asking; the rows stay */
  cancel(): void;
  /** Stop and leave the list; the selection is not touched */
  close(): void;
}

/** Several identifiers or references, or one that the ordinary search cannot look up */
export function isList(extraction: Extraction): boolean {
  return extraction.ids.length + extraction.loose.length >= 2 || extraction.ids[0]?.kind === "PMCID"
    && detectQueryType(extraction.ids[0].raw).type === "KEYWORD";
}

/** One identifier with other words around it, which the ordinary search would read as words */
function identifierIn(text: string, extraction: Extraction): string | undefined {
  const [id] = extraction.ids;
  if (extraction.ids.length !== 1 || extraction.loose.length || detectQueryType(text.trim()).type !== "KEYWORD") return;
  return id.kind === "PMID" ? "PMID: " + id.value : id.value;
}

// ---------------------------------------------------------------------------
// The library, in one query for every identifier

const doiOf = (text: string) => text.match(/10\.\d{4,9}[.\d]*\/\S+/)?.[0].replace(/[.,;]+$/, "").toLowerCase();
const isbnCores = (text: string) => (normalizeISBN(text) ? [text] : text.split(/[\s,;]+/))
  .map(t => normalizeISBN(t))
  .filter((n): n is string => !!n)
  .map(n => n.length === 10 ? n.slice(0, 9) : n.startsWith("978") ? n.slice(3, 12) : n);

export async function findInLibrary(wanted: Wanted[]): Promise<Map<string, PaperResult[]>> {
  const keys = new Map<string, string[]>();
  for (const { kind, value } of wanted) {
    const match = kind === "ISBN" ? "ISBN:" + isbnCores(value)[0] : localKey(kind, value);
    keys.set(match, [...(keys.get(match) ?? []), localKey(kind, value)]);
  }
  const field = (name: string) => (Zotero.ItemFields as any).getID(name) as number;
  const [doi, isbn, extra, url] = ["DOI", "ISBN", "extra", "url"].map(field);
  const libraries = getSearchableLibraryIDs();
  const rows: any[] = (await (Zotero.DB as any).queryAsync(
    "SELECT itemID, fieldID, value FROM items JOIN itemData USING (itemID) JOIN itemDataValues USING (valueID) "
    + `WHERE libraryID IN (${libraries.map(() => "?").join()}) AND itemID NOT IN (SELECT itemID FROM deletedItems) `
    // Zotero's database layer takes no LIKE text in the statement itself
    + "AND (fieldID IN (?, ?) OR (fieldID = ? AND (value LIKE ? OR value LIKE ?)) "
    + "OR (fieldID = ? AND (value LIKE ? OR value LIKE ?)))",
    [...libraries, doi, isbn, extra, "%PM%", "%DOI%", url, "%doi.org/%", "%PMC%"],
  )) ?? [];

  const found = new Map<number, { keys: Set<string>; pmcid?: string }>();
  for (const row of rows) {
    const value = String(row.value);
    const names: string[] = [];
    let pmcid: string | undefined;
    if (row.fieldID === isbn) names.push(...isbnCores(value).map(core => "ISBN:" + core));
    else {
      const named = row.fieldID === doi ? doiOf(value)
        : row.fieldID === url ? (/doi\.org\//i.test(value) ? doiOf(value) : undefined)
        : doiOf(value.match(/^\s*DOI:\s*\S+/im)?.[0] ?? "");
      if (named) names.push("DOI:" + named);
      if (row.fieldID !== doi) {
        const pmid = value.match(/^\s*PMID:\s*0*(\d+)/im)?.[1];
        if (pmid) names.push("PMID:" + pmid);
        pmcid = value.match(/PMC\d+/i)?.[0].toUpperCase();
        if (pmcid) names.push("PMCID:" + pmcid.toLowerCase());
      }
    }
    for (const name of names.filter(n => keys.has(n))) {
      const hit = found.get(row.itemID) ?? { keys: new Set<string>() };
      hit.keys.add(name);
      if (name.startsWith("PMCID:")) hit.pmcid = pmcid;
      found.set(row.itemID, hit);
    }
  }

  const links = wanted.filter(w => w.kind === "URL");
  if (links.length) {
    const saved: any[] = (await (Zotero.DB as any).queryAsync(
      "SELECT itemID, value FROM items JOIN itemData USING (itemID) JOIN itemDataValues USING (valueID) "
      + `WHERE fieldID = ? AND libraryID IN (${libraries.map(() => "?").join()}) AND itemID NOT IN (SELECT itemID FROM deletedItems)`,
      [url, ...libraries],
    )) ?? [];
    for (const { kind, value } of links) {
      const key = localKey(kind, value);
      for (const row of saved.filter(r => urlMatchKey(String(r.value)) === urlMatchKey(value))) {
        const hit = found.get(row.itemID) ?? { keys: new Set<string>() };
        found.set(row.itemID, { ...hit, keys: hit.keys.add(key) });
      }
    }
  }

  const out = new Map<string, PaperResult[]>();
  if (found.size === 0) return out;
  const items = await Zotero.Items.getAsync([...found.keys()]);
  await (Zotero.Items as any).loadDataTypes(items);
  const papers: PaperResult[] = [];
  for (const item of items as any[]) {
    if (!item || item.isNote() || item.isAttachment()) continue;
    const paper = zoteroItemToPaperResult(item);
    paper.pmcid = found.get(item.id)!.pmcid;
    papers.push(paper);
  }
  // Of two copies, the one the document cites comes first
  for (const paper of sortByProvenance(papers, currentDocumentContext())) {
    for (const name of found.get((paper as any)._zoteroItemId)!.keys) {
      for (const key of keys.get(name)!) out.set(key, [...(out.get(key) ?? []), paper]);
    }
  }
  return out;
}

/** References in words: the items whose whole title stands in them */
async function titlesInLibrary(): Promise<(ref: string) => Promise<PaperResult[]>> {
  const libraries = getSearchableLibraryIDs();
  const rows: any[] = (await (Zotero.DB as any).queryAsync(
    "SELECT itemID, value FROM items JOIN itemData USING (itemID) JOIN itemDataValues USING (valueID) "
    + `WHERE fieldID = ? AND libraryID IN (${libraries.map(() => "?").join()}) AND itemID NOT IN (SELECT itemID FROM deletedItems)`,
    [(Zotero.ItemFields as any).getID("title"), ...libraries],
  )) ?? [];
  const titles = rows.map(r => ({ id: r.itemID as number, title: normalizeTitle(String(r.value)) }))
    .filter(t => t.title.split(" ").length >= 3);
  return async (ref) => {
    const text = " " + normalizeTitle(ref) + " ";
    const ids = titles.filter(t => text.includes(" " + t.title + " "))
      .sort((a, b) => b.title.length - a.title.length).slice(0, 5).map(t => t.id);
    if (!ids.length) return [];
    const items = await Zotero.Items.getAsync(ids) as any[];
    await (Zotero.Items as any).loadDataTypes(items);
    return items.filter(i => i?.isRegularItem?.()).map(zoteroItemToPaperResult);
  };
}

// ---------------------------------------------------------------------------

const STATES: Record<BulkState, [string, string]> = {
  waiting: ["\u2026", "Waiting"],
  searching: ["\u2026", "Searching"],
  library: ["\u2713", "In My Library"],
  online: ["\u2193", "Found online"],
  ambiguous: ["?", "Choose"],
  missing: ["\u2013", "Not found"],
  failed: ["!", "No answer"],
  cancelled: ["\u00d7", "Cancelled"],
};
const COUNTED: Array<[BulkState[], string]> = [
  [["library"], "in My Library"], [["online"], "found online"], [["ambiguous"], "ambiguous"],
  [["missing"], "missing"], [["failed"], "failed"], [["cancelled"], "cancelled"],
];

const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

export function setupBulk(win: Window, host: BulkHost): BulkPanel {
  const doc = win.document;
  const panel = doc.getElementById("bulk-panel") as HTMLElement;
  const input = doc.getElementById("search-input") as HTMLInputElement;
  let run: BulkRun | null = null;
  /** Another list, or none: what the one before still reports is dropped */
  let generation = 0;
  let text = "";
  /** Links left out of the list */
  let unused: string[] = [];
  /** The page typed after a single identifier */
  let page: string | undefined;
  /** What this list ticked, by entry: undone when the entry turns out otherwise */
  const ticked = new Map<string, PaperResult>();
  /** Entries already ticked once: the user's untick is not overruled */
  const offered = new Set<string>();
  /** The candidate chosen for an ambiguous entry */
  const chosen = new Map<string, PaperResult>();
  /** References in words may be sentences of the manuscript: only these, asked for by the user, leave the computer */
  const allowed = new Set<string>();
  let filter: BulkState[] | null = null;
  let syncing = false;
  let stopFollowing: (() => void) | null = null;
  const rows = new Map<string, { el: HTMLElement; signature: string }>();

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, content?: string) => {
    const node = doc.createElement(tag) as HTMLElementTagNameMap[K];
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  };
  const button = (label: string, onClick: () => void, className = "footer-btn") => {
    const b = el("button", className, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };

  const summary = el("div", "bulk-summary");
  summary.setAttribute("aria-live", "polite");
  const note = el("div", "bulk-note");
  note.setAttribute("role", "status");
  const stop = button("Cancel search", () => run?.cancel());
  const retry = button("Retry failed", () => run?.retry());
  const online = button("", () => searchOnline(notInLibrary()));
  const back = button("Back to search", () => { close(); input.focus(); });
  const actions = el("div", "bulk-actions");
  actions.append(stop, retry, online, back);
  const list = el("div", "bulk-list");
  // Has the focus until the user moves it: a second Enter must neither leave the list nor untick its first row
  list.tabIndex = -1;
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "References found");
  panel.append(summary, note, actions, list);

  const active = () => !panel.hidden;
  const busy = () => !!run?.entries.some(e => e.state === "waiting" || e.state === "searching");

  const notInLibrary = () => (run?.entries ?? []).filter(e => e.text && e.state === "missing" && !allowed.has(e.text));

  function searchOnline(entries: BulkEntry[]) {
    for (const e of entries) allowed.add(e.text!);
    run!.retry(entries.map(e => e.key));
    if (!list.contains(doc.activeElement)) list.focus();
  }

  function deps(): BulkDeps {
    const sources = host.sources();
    // One question for each service, however many calls need it
    const answers = new Map<string, boolean>();
    let titles: ReturnType<typeof titlesInLibrary> | undefined;
    const askConsent: AskConsent = (operation, needs) => {
      const unasked = needs.filter(n => !answers.has(n.source));
      if (unasked.length) {
        const yes = askUser(operation, unasked, win);
        for (const n of unasked) answers.set(n.source, yes);
      }
      return needs.every(n => answers.get(n.source));
    };
    return {
      text,
      findLocal: wanted => sources.includes("Zotero") ? findInLibrary(wanted) : Promise.resolve(new Map()),
      lookupOnline: (kind: IdentifierKind, values, signal, onAnswer) =>
        lookupIdentifiers(kind, values, { sources, signal, askConsent, onAnswer }),
      searchText: async (ref, signal) => {
        if (!allowed.has(ref)) return sources.includes("Zotero") ? (await (titles ??= titlesInLibrary()))(ref) : [];
        const query = ref.replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
        const result = await orchestrateSearch(
          { query, sources, maxResults: 5, documentContext: currentDocumentContext() },
          undefined, undefined, () => signal.aborted);
        if (!result.papers.length && result.errors.length) {
          throw new Error("No answer from " + result.errors.map(e => e.source).join(", "));
        }
        return result.papers;
      },
    };
  }

  function open(extraction: Extraction, from: string, locator?: string) {
    close();
    text = from;
    unused = extraction.unused ?? [];
    page = extraction.ids.length + extraction.loose.length === 1 ? locator : undefined;
    input.value = "";
    panel.hidden = false;
    host.showBulk(true);
    stopFollowing = onDocumentContextChange(() => { if (!(win as any).closed) update(); });
    const mine = generation;
    run = startBulk(extraction, deps(), (current) => {
      if (mine !== generation) return;
      run = current;
      if (!(win as any).closed) update();
    });
    update();
    list.focus();
  }

  function close() {
    generation++;
    const old = run;
    run = null;
    old?.cancel();
    stopFollowing?.();
    stopFollowing = null;
    ticked.clear();
    offered.clear();
    chosen.clear();
    allowed.clear();
    rows.clear();
    filter = null;
    list.textContent = "";
    if (!panel.hidden) {
      panel.hidden = true;
      host.showBulk(false);
    }
  }

  const paperOf = (entry: BulkEntry) => entry.state === "ambiguous" ? chosen.get(entry.key)
    : entry.state === "library" || entry.state === "online" ? entry.paper : undefined;

  /** Bring the selection in line with what the rows have become */
  function sync() {
    const entries = new Map(run!.entries.map(e => [e.key, e]));
    host.batch(() => {
      for (const [key, paper] of [...ticked]) {
        const entry = entries.get(key);
        if (entry && paperOf(entry) === paper) continue;
        ticked.delete(key);
        // Still wanted when another row ticked the same
        if (![...ticked.values()].includes(paper)) host.select(paper, false, page);
        if (entry) offered.delete(key);
      }
      for (const [key, entry] of entries) {
        if (entry.state !== "library" && entry.state !== "online") continue;
        if (offered.has(key) || !entry.paper) continue;
        offered.add(key);
        if (host.isSelected(entry.paper)) {
          if (page) host.givePage(entry.paper, page);
          continue;
        }
        host.select(entry.paper, true, page);
        ticked.set(key, entry.paper);
      }
      host.order(run!.entries.map(paperOf).filter((p): p is PaperResult => !!p));
    });
  }

  function update() {
    if (!run || syncing) return;
    syncing = true;
    try {
      sync();
    } finally {
      syncing = false;
    }
    draw();
  }

  function draw() {
    if (!run) return;
    const entries = run.entries;
    const identifiers = entries.filter(e => e.id).length;
    const counts: Array<[string, BulkState[] | null]> = [];
    if (identifiers) counts.push([plural(identifiers, "identifier"), null]);
    if (entries.length > identifiers) {
      counts.push([plural(entries.length - identifiers, "reference") + " without identifier", null]);
    }
    if (run.duplicates) counts.push([plural(run.duplicates, "duplicate") + " removed", null]);
    if (unused.length) counts.push([plural(unused.length, "link") + " not used", null]);
    for (const [states, label] of COUNTED) {
      const n = entries.filter(e => states.includes(e.state)).length;
      if (n || label === "failed" || label === "missing") counts.push([n + " " + label, states]);
    }
    // Drawn anew only when the words change, so that nothing is read out twice
    const signature = JSON.stringify([counts, filter]);
    if (summary.dataset.signature !== signature) {
      summary.dataset.signature = signature;
      const focused = [...summary.children].indexOf(doc.activeElement as Element);
      summary.textContent = "";
      for (const [label, states] of counts) {
        const chip = button(label, () => {
          filter = states && filter?.[0] !== states[0] ? states : null;
          draw();
        }, "bulk-count");
        if (label.endsWith("not used")) chip.title = "Under a reference that has its identifier. To cite one, leave an empty line above it:\n" + unused.join("\n");
        chip.setAttribute("aria-pressed", String(!!states && filter?.[0] === states[0]));
        summary.appendChild(chip);
      }
      (summary.children[focused] as HTMLElement | undefined)?.focus();
    }

    const pending = entries.filter(e => e.state === "waiting" || e.state === "searching").length;
    const message = pending
      ? `${pending} still searching. Shift+Enter inserts only the ticked references.`
      : "";
    if (note.textContent !== message) note.textContent = message;
    const failed = entries.filter(e => e.state === "failed" || e.state === "cancelled").length;
    stop.hidden = !pending;
    retry.hidden = !failed || !!pending;
    retry.textContent = `Retry failed (${failed})`;
    const words = notInLibrary().length;
    online.hidden = !words || !!pending || !host.sources().some(s => s !== "Zotero");
    online.textContent = `Search ${plural(words, "reference")} online`;

    for (const [key, row] of rows) {
      if (!entries.some(e => e.key === key)) {
        row.el.remove();
        rows.delete(key);
      }
    }
    entries.forEach((entry, i) => drawRow(entry, i));
  }

  /** A row is redrawn only when it shows something else, and keeps its place and the focus */
  function drawRow(entry: BulkEntry, index: number) {
    let row = rows.get(entry.key);
    if (!row) {
      row = { el: el("div", "bulk-row"), signature: "" };
      row.el.dataset.key = entry.key;
      rows.set(entry.key, row);
    }
    if (list.children[index] !== row.el) list.insertBefore(row.el, list.children[index] ?? null);
    row.el.hidden = !!filter && !filter.includes(entry.state);

    const paper = paperOf(entry);
    const selected = !!paper && host.isSelected(paper);
    const cited = !!paper && !!currentDocumentContext().find(paper);
    const signature = JSON.stringify([index, entry.state, paper?.id, selected, cited, entry.error,
      entry.candidates?.map(p => p.id), entry.id?.value, !!entry.text && allowed.has(entry.text)]);
    if (row.signature === signature) return;
    row.signature = signature;

    const node = row.el;
    const controls = () => [...node.querySelectorAll<HTMLElement>("input, button, summary")];
    const focused = controls().indexOf(doc.activeElement as HTMLElement);
    const wasOpen = !!node.querySelector("details")?.open;
    node.textContent = "";
    node.dataset.state = entry.state;

    const main = el("div", "bulk-main");
    const box = el("input", "bulk-checkbox");
    box.type = "checkbox";
    box.checked = selected;
    box.disabled = !paper;
    // Without a record there is nothing to tick
    box.style.visibility = entry.state === "missing" || entry.state === "failed" ? "hidden" : "";
    box.addEventListener("change", () => {
      ticked.delete(entry.key);
      host.batch(() => {
        host.select(paper!, box.checked, page);
        host.order(run!.entries.map(paperOf).filter((p): p is PaperResult => !!p));
      });
      draw();
    });
    const [symbol, label] = STATES[entry.state];
    const state = el("span", "bulk-state", symbol + " " + label);
    const what = el("span", "bulk-title", paper ? describe(paper)
      : entry.text ?? (entry.id!.kind === "URL" ? "" : entry.id!.kind + " ") + entry.id!.value);
    box.setAttribute("aria-label", `${index + 1}. ${label}: ${what.textContent}`);
    main.append(box, el("span", "bulk-number", index + 1 + "."), state, what);
    if (cited) main.append(el("span", "bulk-cited", "Cited in this document"));
    node.appendChild(main);

    const raw = entry.id ? entry.id.raw.replace(/\s+/g, " ") : "";
    const detail = [raw, entry.error].filter(Boolean).join(" \u2014 ");
    if (detail) node.appendChild(el("div", "bulk-detail", detail));

    if (entry.state === "ambiguous" && entry.candidates?.length) {
      const choices = el("details", "bulk-choices");
      choices.open = wasOpen;
      choices.appendChild(el("summary", undefined, "Choose from " + plural(entry.candidates.length, "record")));
      for (const candidate of entry.candidates) {
        const line = el("label", "bulk-choice");
        const radio = el("input");
        radio.type = "radio";
        radio.name = "bulk-" + entry.key;
        radio.checked = chosen.get(entry.key) === candidate;
        radio.addEventListener("change", () => {
          const before = chosen.get(entry.key);
          chosen.set(entry.key, candidate);
          ticked.delete(entry.key);
          host.batch(() => {
            if (before) host.select(before, false, page);
            host.select(candidate, true, page);
            host.order(run!.entries.map(paperOf).filter((p): p is PaperResult => !!p));
          });
          draw();
        });
        line.append(radio, el("span", undefined, describe(candidate)));
        choices.appendChild(line);
      }
      node.appendChild(choices);
    }

    if (entry.state === "missing" || entry.state === "failed" || entry.state === "cancelled") {
      const tools = el("div", "bulk-tools");
      const unsent = entry.text && entry.state === "missing" && !allowed.has(entry.text);
      if (!unsent) tools.append(button("Edit as a search", () => host.editText(referenceOf(entry)), "bulk-tool"));
      tools.append(button(unsent ? "Search online" : "Retry", () => {
        if (unsent) return searchOnline([entry]);
        offered.delete(entry.key);
        run!.retry([entry.key]);
      }, "bulk-tool"));
      node.appendChild(tools);
    }
    if (focused >= 0) (controls()[focused] ?? controls()[0])?.focus();
  }

  function describe(paper: PaperResult): string {
    const author = paper.authors?.[0]?.lastName || paper.authors?.[0]?.name;
    const who = author && paper.authors.length > 1 ? author + " et al." : author;
    return [who, paper.year || "", paper.shownTitle ?? paper.title].filter(Boolean).join(", ");
  }

  /** The words around an identifier that named nothing */
  function referenceOf(entry: BulkEntry): string {
    if (!entry.id) return entry.text!;
    const start = text.lastIndexOf("\n", entry.id.start) + 1;
    const end = text.indexOf("\n", entry.id.end);
    const around = (text.slice(start, entry.id.start) + " " + text.slice(entry.id.end, end < 0 ? text.length : end))
      .replace(/https?:\/\/\S*|\b(?:doi|pmid|pmcid|isbn)\b\s*:?/gi, " ").replace(/\s+/g, " ").trim();
    return around.length >= 25 ? around : entry.id.value;
  }

  /** A pasted list, or an identifier that is the whole query (`whole`); false for anything else */
  function takePaste(pasted: string, whole: boolean): boolean {
    const extraction = extractIdentifiers(pasted);
    const given = pastedPage(pasted);
    if (isList(extraction)) {
      open(extraction, pasted, given?.locator);
      return true;
    }
    if (!whole) return false;
    // An ISBN without a label is taken for one only when it is the whole text, here but for the page
    const identifier = identifierIn(pasted, extraction) ?? (given && detectQueryType(given.query).type === "ISBN" ? given.query : undefined);
    if (!identifier) return false;
    close();
    host.searchText(given ? identifier + " " + given.tail : identifier);
    return true;
  }

  /** Windows did not hand the clipboard over, held by another program just then; yet the text can reach the field */
  let unread: { whole: boolean } | null = null;

  input.addEventListener("paste", (e: ClipboardEvent) => {
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    const whole = (input.selectionEnd ?? 0) - (input.selectionStart ?? 0) === input.value.length;
    unread = pasted ? null : { whole };
    if (pasted && takePaste(pasted, whole)) e.preventDefault();
  });

  input.addEventListener("input", (e) => {
    const { inputType, data } = e as InputEvent;
    const late = inputType === "insertFromPaste" ? unread : null;
    unread = null;
    // `data` keeps the line breaks, which the field does not. Taken here, it is not a search typed in the field too
    if (late && takePaste(data || (late.whole ? input.value : ""), late.whole)) return e.stopImmediatePropagation();
    if (active()) close();
  });

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (!active() || e.key !== "ArrowDown") return;
    e.preventDefault();
    list.querySelector<HTMLElement>(".bulk-row:not([hidden]) input:not([disabled]), .bulk-row:not([hidden]) summary, .bulk-row:not([hidden]) button")?.focus();
  });

  list.addEventListener("keydown", (e: KeyboardEvent) => {
    const target = e.target as HTMLInputElement;
    if (e.key === "Enter" && !e.ctrlKey && !e.shiftKey && target.localName === "input") {
      e.preventDefault();
      if (!e.repeat) target.click();
      return;
    }
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.altKey || target.type === "radio") return;
    const first = (row: Element) => row.querySelector<HTMLElement>("input:not([disabled]), summary, button");
    const all = [...list.querySelectorAll<HTMLElement>(".bulk-row:not([hidden])")].filter(first);
    const at = all.findIndex(row => row.contains(target));
    const next = all[at + (e.key === "ArrowDown" ? 1 : -1)];
    e.preventDefault();
    if (next) first(next)!.focus();
    else if (e.key === "ArrowUp") input.focus();
  });

  // Enter still held from the search that opened the list
  panel.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter" && e.repeat) e.preventDefault();
  });

  // The first Escape stops the search, the next one closes as usual
  win.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.repeat || isComposing(e) || !active() || !busy()) return;
    e.preventDefault();
    e.stopPropagation();
    run!.cancel();
  }, true);

  return {
    takeQuery(query, locator) {
      const extraction = extractIdentifiers(query);
      if (isList(extraction)) {
        open(extraction, query, locator);
        return true;
      }
      const identifier = identifierIn(query, extraction);
      if (identifier) input.value = identifier;
      if (active()) close();
      return false;
    },
    refresh() {
      if (active() && !syncing) draw();
    },
    cancel() {
      if (busy()) run!.cancel();
    },
    close,
  };
}
