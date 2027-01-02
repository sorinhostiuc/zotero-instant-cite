/**
 * Many identifiers at once: the library first, for all of them together, then
 * the services for the rest. Nothing is written to the library.
 */
import type { PaperResult } from "./api/types";
import type { BulkEntry, BulkRun, ExtractedId, Extraction, IdentifierKind } from "./contracts";
import { sameDoi, sameBook, sameTitle, titlesAgree, normalizeTitle } from "./utils/doi";
import { createCanceller, type CancelSignal } from "./api/base-client";
import { normalizeISBN } from "./utils/query-detector";
import { looksLikeReference } from "./utils/identifier-extractor";

export interface Wanted { kind: IdentifierKind; value: string }

export interface OnlineAnswer {
  results: PaperResult[];
  failed: string[];
  /** Sources that were needed, switched off and not allowed */
  refused?: string;
}

export interface BulkDeps {
  /** Every reading of every identifier at once; keys of the map are `localKey` */
  findLocal(wanted: Wanted[]): Promise<Map<string, PaperResult[]>>;
  /**
   * Many values of one kind in one call; keys of the map are the values asked for.
   * A PMCID record must carry it as `pmcid`, or it does not count as exact.
   */
  lookupOnline(
    kind: IdentifierKind, values: string[], signal: CancelSignal,
    /** For a value answered before the others are; not `final` while a service may still add to it */
    onAnswer?: (value: string, answer: OnlineAnswer, final: boolean) => void,
  ): Promise<Map<string, OnlineAnswer>>;
  searchText?(ref: string, signal: CancelSignal): Promise<PaperResult[]>;
  /** Calls under way at once */
  concurrency?: number;
  /** The pasted text: lets a record be checked against the reference around its identifier */
  text?: string;
}

export const localKey = (kind: IdentifierKind, value: string) => kind + ":" + value.toLowerCase();

const CONCURRENCY = 3;
/** Identifiers in one call: those the services take together, and fewer of those asked one by one */
const CHUNK: Record<IdentifierKind, number> = { DOI: 50, PMID: 50, PMCID: 5, ISBN: 5, URL: 1 };
const MAX_CANDIDATES = 5;
/** What an ISBN can name; chapters carry the ISBN of their book */
const ISBN_TYPES = ["book", "thesis", "report"];

/** ISBN-10 and ISBN-13 of one book have the same nine digits */
function isbnsOf(field: string | undefined): string[] {
  const text = field ?? "";
  const whole = normalizeISBN(text);
  return (whole ? [whole] : text.split(/[\s,;]+/).map(normalizeISBN))
    .filter((n): n is string => !!n)
    .map(n => n.length === 10 ? n.slice(0, 9) : n.startsWith("978") ? n.slice(3, 12) : n);
}

function carries(paper: PaperResult, kind: IdentifierKind, value: string): boolean {
  if (kind === "DOI") return sameDoi(paper.doi, value);
  if (kind === "PMID") return paper.pmid === value;
  // What the page at the link says of itself, wherever the link leads
  if (kind === "URL") return true;
  if (kind === "PMCID") return String(paper.pmcid ?? "").toUpperCase() === value;
  return ISBN_TYPES.includes(paper.itemType ?? "book") && isbnsOf(paper.isbn).includes(isbnsOf(value)[0]);
}

const itemId = (p: PaperResult): number | undefined => (p as any)._zoteroItemId;

function sameWork(a: PaperResult, b: PaperResult): boolean {
  if (a.id === b.id || (!!itemId(a) && itemId(a) === itemId(b))) return true;
  // Chapters share the ISBN of their book, not its DOI
  if (a.doi && b.doi) return sameDoi(a.doi, b.doi);
  if (a.pmid && b.pmid) return a.pmid === b.pmid;
  const isbns = isbnsOf(b.isbn);
  return ISBN_TYPES.includes(a.itemType ?? "") && ISBN_TYPES.includes(b.itemType ?? "")
    && sameTitle(a.title, b.title) && isbnsOf(a.isbn).some(n => isbns.includes(n));
}

/** One work, or several that the user has to tell apart */
function distinct(papers: PaperResult[], books = false): PaperResult[] {
  const out: PaperResult[] = [];
  // Every two of them: "Handbook" goes with either of its volumes, these not with each other
  const agree = !books ? titlesAgree
    : papers.some(a => papers.some(b => !sameBook(a.title, b.title))) ? sameTitle : sameBook;
  for (const p of papers) {
    if (!out.some(o => (o.id === p.id || agree(o.title, p.title)) && (!o.year || !p.year || Math.abs(o.year - p.year) <= 1))) {
      out.push(p);
    }
  }
  return out;
}

const words = (s: string) => normalizeTitle(s).split(" ").filter(w => w.length > 3);

/**
 * Is the reference around the identifier clearly about another work? Only when
 * neither the title nor the first author of the record is to be seen in it.
 */
function contradicts(context: string, paper: PaperResult): boolean {
  if (!looksLikeReference(context)) return false;
  const title = words(paper.title);
  if (title.length < 4) return false;
  const around = new Set(words(context));
  if (title.filter(w => around.has(w)).length / title.length >= 0.25) return false;
  // "Research article." contradicts nothing: there must be words that read as another title
  const parts = context.split(/[.?!]\s+/).filter(part => words(part).length >= 4);
  if (!parts.length || parts.some(part => titlesAgree(part, paper.title))) return false;
  const first = paper.authors?.[0];
  const surname = normalizeTitle(first?.lastName || first?.name?.split(/[\s,]+/)[0] || "");
  const text = " " + normalizeTitle(context) + " ";
  return !surname || !text.includes(" " + surname + " ");
}

/** The reference that holds the identifier: its line, or the one above a line that is only the identifier */
function contextOf(text: string, id: ExtractedId, all: ExtractedId[]): string {
  let start = text.lastIndexOf("\n", id.start) + 1;
  let end = text.indexOf("\n", id.end);
  if (end < 0) end = text.length;
  const bare = (text.slice(start, id.start) + text.slice(id.end, end))
    .replace(/https?:\/\/\S*|\b(?:doi|pmid|pmcid|isbn)\b|\W/gi, "").length < 10;
  // A numbered or bulleted identifier is an item of its own, not the end of the line above
  const listed = /^\s*(?:[-*\u2022]|\[\d+\]|\d{1,3}[.)])\s/.test(text.slice(start, end));
  if (bare && !listed && start > 0) start = text.lastIndexOf("\n", start - 2) + 1;
  // With two identifiers on it, a line cannot be told to be about either
  // and a line with the link of a page is about that page
  if (all.some(o => o !== id && (o.kind === id.kind || o.kind === "URL") && o.start >= start && o.start < end)) return "";
  return text.slice(start, end).replace(/https?:\/\/\S+/g, " ");
}

interface Entry extends BulkEntry {
  /** The identifier as extracted: `id` takes the reading that was found */
  asked?: ExtractedId;
}

interface Task {
  entries: Entry[];
  run(signal: CancelSignal): Promise<void>;
}

export function startBulk(
  extraction: Extraction,
  deps: BulkDeps,
  onChange: (run: BulkRun) => void,
): BulkRun {
  const entries: Entry[] = extraction.ids.map(id => ({
    key: id.kind + ":" + id.value.toLowerCase(), id, asked: id, state: "waiting",
  }));
  if (deps.searchText) {
    extraction.loose.forEach((text, i) => {
      const entry: Entry = { key: "text:" + i, text, state: "waiting" };
      // In the order of the text, where the line is still to be found in it
      const at = deps.text?.indexOf(text) ?? -1;
      const before = at < 0 ? -1 : entries.findIndex(e => e.id && e.id.start > at);
      entries.splice(before < 0 ? entries.length : before, 0, entry);
    });
  }

  let duplicates = extraction.duplicates;
  const partial = new Map<Entry, PaperResult[]>();
  /** Cancelling starts a new round: what the old one still brings is dropped */
  let round = 0;
  let canceller = createCanceller();
  let queue: Task[] = [];
  let active = 0;
  let announced = false;
  let done!: Promise<void>;
  let finish: (() => void) | undefined;

  const open = () => {
    if (!finish) done = new Promise<void>(resolve => { finish = resolve; });
  };
  const busy = (e: Entry) => e.state === "waiting" || e.state === "searching";

  const run: BulkRun = {
    get entries() { return entries; },
    get duplicates() { return duplicates; },
    get done() { return done; },
    cancel() {
      round++;
      canceller.abort();
      canceller = createCanceller();
      queue = [];
      active = 0;
      // What a service has already found stays
      for (const e of entries.filter(busy)) {
        const papers = partial.get(e);
        if (papers) settle(e, e.id!, papers, "online");
        else e.state = "cancelled";
      }
      partial.clear();
      changed();
    },
    retry(keys) {
      const again = entries.filter(e => (keys
        ? keys.includes(e.key) && (e.state === "failed" || e.state === "cancelled" || e.state === "missing")
        : e.state === "failed" || e.state === "cancelled"));
      if (again.length === 0) return;
      for (const e of again) {
        Object.assign(e, { state: "waiting", id: e.asked, error: undefined, paper: undefined, candidates: undefined });
      }
      open();
      changed();
      void start(again);
    },
  };

  function changed() {
    announced = false;
    try {
      onChange(run);
    } catch (err) {
      if (typeof Zotero !== "undefined") Zotero.log("[InstantCite] Bulk progress callback failed: " + err);
    }
    if (finish && !entries.some(busy)) {
      finish();
      finish = undefined;
    }
  }

  async function start(batch: Entry[]) {
    const mine = round;
    const named = batch.filter(e => e.id);
    let held = new Map<string, PaperResult[]>();
    const wanted = new Map(named.flatMap(e => [e.id!.value, ...(e.id!.alternatives ?? [])]
      .map(value => [localKey(e.id!.kind, value), { kind: e.id!.kind, value }] as const)));
    try {
      if (wanted.size) held = await deps.findLocal([...wanted.values()]);
    } catch (err) {
      // The services are still asked
      if (typeof Zotero !== "undefined") Zotero.log("[InstantCite] Library search failed: " + err);
    }
    if (mine !== round) return;

    for (const e of named) {
      const id = e.id!;
      const own = ownRecords(held, id, id.value);
      if (own.length) settle(e, id, own, "library");
    }
    changed();
    for (const kind of Object.keys(CHUNK) as IdentifierKind[]) {
      const rest = named.filter(e => e.state === "waiting" && e.id!.kind === kind);
      for (let i = 0; i < rest.length; i += CHUNK[kind]) {
        const chunk = rest.slice(i, i + CHUNK[kind]);
        queue.push({ entries: chunk, run: signal => identifiers(kind, chunk, held, mine, signal) });
      }
    }
    for (const e of batch) {
      if (!e.id) queue.push({ entries: [e], run: signal => reference(e, mine, signal) });
    }
    pump();
  }

  function pump() {
    while (active < Math.max(1, deps.concurrency ?? CONCURRENCY) && queue.length) {
      const task = queue.shift()!;
      const mine = round;
      active++;
      for (const e of task.entries) e.state = "searching";
      void task.run(canceller.signal).catch((err) => {
        if (mine !== round) return;
        for (const e of task.entries.filter(busy)) {
          e.state = "failed";
          e.error = String((err as Error)?.message ?? err);
        }
      }).then(() => {
        if (mine !== round) return;
        active--;
        changed();
        pump();
      });
      changed();
    }
  }

  /** One report for the answers that come together, none when the whole batch reports first */
  function soon() {
    if (announced) return;
    announced = true;
    setTimeout(() => { if (announced) changed(); }, 0);
  }

  async function reference(entry: Entry, mine: number, signal: CancelSignal) {
    const results = await deps.searchText!(entry.text!, signal);
    if (mine !== round) return;
    // Never ticked: the words of a reference do not identify a work
    entry.state = results.length ? "ambiguous" : "missing";
    if (results.length) entry.candidates = results.slice(0, MAX_CANDIDATES);
  }

  const ownRecords = (held: Map<string, PaperResult[]>, id: ExtractedId, value: string) =>
    (held.get(localKey(id.kind, value)) ?? []).filter(p => carries(p, id.kind, value));

  async function identifiers(
    kind: IdentifierKind, chunk: Entry[], held: Map<string, PaperResult[]>, mine: number, signal: CancelSignal,
  ) {
    const exact = (answer: OnlineAnswer | undefined, value: string) =>
      (answer?.results ?? []).filter(p => carries(p, kind, value));
    const known = new Set<Entry>();
    const main = await deps.lookupOnline(kind, chunk.map(e => e.id!.value), signal, (value, answer, final) => {
      if (mine !== round) return;
      if (!final) {
        for (const e of chunk) if (e.id!.value === value && exact(answer, value).length) partial.set(e, exact(answer, value));
        return;
      }
      const ready = chunk.filter(e => e.id!.value === value && !known.has(e) && exact(answer, value).length);
      for (const e of ready) {
        known.add(e);
        settle(e, e.id!, exact(answer, value), "online");
      }
      if (ready.length) soon();
    });
    if (mine !== round) return;

    /** Entries whose main reading names nothing */
    const unknown: Entry[] = [];
    for (const e of chunk.filter(e => !known.has(e))) {
      const id = e.id!;
      const answer = main.get(id.value);
      const found = exact(answer, id.value);
      if (found.length) settle(e, id, found, "online");
      else if (!answer || answer.failed.length || answer.refused) fail(e, answer);
      else unknown.push(e);
    }

    const readings = [...new Set(unknown.flatMap(e =>
      (e.id!.alternatives ?? []).filter(v => !ownRecords(held, e.id!, v).length)))];
    const others = readings.length ? await deps.lookupOnline(kind, readings, signal) : new Map<string, OnlineAnswer>();
    if (mine !== round) return;
    for (const e of unknown) {
      const id = e.id!;
      const hits: Array<{ value: string; papers: PaperResult[]; state: "library" | "online" }> = [];
      let silent: OnlineAnswer | undefined;
      for (const value of id.alternatives ?? []) {
        const own = ownRecords(held, id, value);
        if (own.length) {
          hits.push({ value, papers: own, state: "library" });
          continue;
        }
        const answer = others.get(value);
        const found = exact(answer, value);
        if (found.length) hits.push({ value, papers: found, state: "online" });
        else if (!answer || answer.failed.length) silent = answer ?? { results: [], failed: ["the services"] };
      }
      const works = distinct(hits.flatMap(h => h.papers));
      // A catalogue can answer an ISBN with a chapter, or a PMCID without naming it
      const near = kind === "ISBN" || kind === "PMCID" ? main.get(id.value)!.results : [];
      if (works.length > 1) doubt(e, works, "The text can be read in two ways, and each names a work");
      else if (works.length === 1) settle(e, { ...id, value: hits[0].value }, hits[0].papers, hits[0].state);
      else if (silent) fail(e, silent);
      else if (near.length) doubt(e, near, `No record carries this ${kind} for certain`);
      else e.state = "missing";
    }
  }

  function fail(entry: Entry, answer: OnlineAnswer | undefined) {
    entry.state = "failed";
    entry.error = answer?.refused && !answer.failed.length ? `${answer.refused} is switched off`
      : `No answer from ${[...new Set(answer?.failed ?? [])].join(", ") || "the services"}`;
  }

  function doubt(entry: Entry, candidates: PaperResult[], why: string) {
    entry.state = "ambiguous";
    entry.paper = undefined;
    entry.candidates = candidates.slice(0, MAX_CANDIDATES);
    entry.error = why;
  }

  function settle(entry: Entry, id: ExtractedId, found: PaperResult[], state: "library" | "online") {
    entry.id = id;
    const works = distinct(found, id.kind === "ISBN");
    if (works.length > 1 || works[0].conflicting) {
      return doubt(entry, works, `This ${id.kind} is on records of works that differ`);
    }
    const paper = works[0];
    if (paper.unverified) return doubt(entry, works, paper.unverified);
    if (deps.text && contradicts(contextOf(deps.text, entry.asked!, extraction.ids), paper)) {
      return doubt(entry, works, "The title next to this identifier is not the title of the record");
    }
    entry.state = state;
    entry.paper = paper;
    entry.error = undefined;
    merge();
  }

  /** One work found under two identifiers is ticked once: the earlier entry stays, with the library copy */
  function merge() {
    const resolved = (e: Entry) => (e.state === "library" || e.state === "online") && !!e.paper;
    for (let i = 0; i < entries.length; i++) {
      const first = entries[i];
      if (!resolved(first)) continue;
      for (let j = entries.length - 1; j > i; j--) {
        const other = entries[j];
        if (!resolved(other) || !sameWork(first.paper!, other.paper!)) continue;
        if (first.state !== "library" && other.state === "library") {
          first.state = "library";
          first.paper = other.paper;
        }
        entries.splice(j, 1);
        duplicates++;
      }
    }
    // The ISBN of a book listed beside a chapter of it names the book, not what is cited
    for (const book of entries.filter(e => e.id?.kind === "ISBN" && resolved(e))) {
      const isbns = isbnsOf(book.paper!.isbn);
      if (entries.some(e => e !== book && resolved(e) && e.paper!.itemType === "bookSection"
        && isbnsOf(e.paper!.isbn).some(n => isbns.includes(n)))) {
        doubt(book, [book.paper!], "A chapter of this book is in the list: tick the book only if it is cited too");
      }
    }
  }

  open();
  if (entries.length === 0) {
    finish!();
    finish = undefined;
  } else {
    // After the caller holds the run
    void Promise.resolve().then(() => start(entries.filter(e => e.state === "waiting")));
  }
  return run;
}
