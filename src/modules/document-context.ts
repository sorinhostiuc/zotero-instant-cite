/**
 * The works cited in the document of the running citation command.
 *
 * They come from the citation fields: Zotero reads them for every command, and
 * what it read is taken from the citation it asks for (`io`). A context belongs
 * to one such `io` only, so nothing of a document is left for the next one.
 */
import type { PaperResult } from "./api/types";
import type { CitedWork, ContextStatus, DocumentContext } from "./contracts";
import { zoteroItemToPaperResult } from "./api/zotero-local";
import { otherEdition } from "./utils/deduplicator";
import { exactMatcher, getPaperZoteroItemId } from "./utils/document-priority";
import { authorsAgree, doiRecordsDiffer, normalizeDoi, sameDoi, sameTitle, titlesAgree, volumeName } from "./utils/doi";
import { isbnForms } from "./utils/isbn";
import { rankResults } from "./utils/relevance";
import { normalizeForSearch } from "./utils/text-normalizer";

/** A citation field: `itemId` is null for a reference that only the document holds */
type Citation = { index: number; id?: string; items: Array<{ itemId: number | null; item: Record<string, any> }> };
/** `paper` is the work as a result of a search */
type Entry = { work: CitedWork; paper: PaperResult };

const entriesOf = new WeakMap<DocumentContext, Entry[]>();
const listeners = new Set<() => void>();
let current = makeContext("none");
let owner: object | null = null;
let reading: Promise<void> | null = null;

export function currentDocumentContext(): DocumentContext {
  return current;
}

/** Live accessor: the set belongs to the citation being made and is another one for the next */
export function getDocumentItemIds(): Set<number> {
  return current.itemIds as Set<number>;
}

/** Called whenever the context is another one; returns how to stop */
export function onDocumentContextChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function publish(context: DocumentContext) {
  current = context;
  for (const fn of [...listeners]) {
    try { fn(); } catch (err) { Zotero.log("[InstantCite] Document context listener failed: " + err); }
  }
}

/** Start with nothing for a new citation command, whatever the one before left behind */
export function openDocumentContext(io: any): void {
  owner = io;
  publish(makeContext("loading"));
  readContext(io).catch(err => {
    Zotero.log("[InstantCite] The citations of the document could not be read: " + err);
    return makeContext("unavailable");
  }).then(context => {
    // Another command, or none, has taken its place meanwhile
    if (owner !== io || !context) return;
    Zotero.log("[InstantCite] Document context: " + context.status + ", " + context.works.length + " cited works");
    publish(context);
  });
}

/** With an `io`, only when the context is still its own */
export function closeDocumentContext(io?: any): void {
  if (io && owner !== io) return;
  owner = null;
  if (current.status !== "none") publish(makeContext("none"));
}

/**
 * Set while the document is being read for the context alone. Zotero does not
 * expect it, so the citation must not be handed back before.
 */
export function documentBeingRead(): Promise<void> | null {
  return reading;
}

async function readContext(io: any): Promise<DocumentContext | null> {
  const session = (Zotero as any).Integration?.currentSession;
  if (typeof io?.allCitedDataLoadedPromise?.then !== "function") return makeContext("unavailable");
  const [fieldIndex, citationsByItemID] = await io.allCitedDataLoadedPromise;
  if (owner !== io) return null;

  // With delayed updates Zotero answers from memory: it still counts citations
  // removed since the last refresh and, for a copy of a document, those of the original.
  const citations = session?._transactionUpToDate === false
    ? await readFields(session)
    : citationsOf(citationsByItemID);

  // The citation being edited does not make its works "already cited"
  const editedId = io.citation?.citationID;
  const edited = citations.findIndex(c => fieldIndex >= 0 ? c.index === fieldIndex : !!editedId && c.id === editedId);
  if (edited >= 0) citations.splice(edited, 1);
  return makeContext("ready", await entriesFrom(citations));
}

function citationsOf(citationsByItemID: Record<string, any[]> | null | undefined): Citation[] {
  const citations = new Set<any>(Object.values(citationsByItemID ?? {}).flat());
  return [...citations].map(citation => ({
    index: Number(citation?.properties?.zoteroIndex ?? -1),
    id: citation?.citationID,
    items: (citation?.citationItems ?? []).map((item: any) => {
      // Number, not parseInt: "12AB/x" is a reference embedded in the document, not item 12
      const id = Number(item.id);
      return { itemId: id > 0 ? id : null, item };
    }),
  }));
}

function readFields(session: any): Promise<Citation[]> {
  const run = (async () => {
    const citations: Citation[] = [], known = new Map<string, Promise<number | null>>();
    const fields = Array.from(await session._doc.getFields(session.data.prefs.fieldType)) as any[];
    for (const [index, field] of fields.entries()) {
      const code = String(await field.getCode());
      if (!/^(ITEM|CITATION)/.test(code)) continue;
      let data: any;
      try { data = JSON.parse(code.slice(code.indexOf("{"), code.lastIndexOf("}") + 1)); } catch { continue; }
      const items: Citation["items"] = [];
      for (const item of data.citationItems ?? []) {
        const uris: string[] = item.uris ?? (item.uri ? [item.uri] : []);
        const key = uris.join(" ");
        if (!known.has(key)) known.set(key, libraryItemId(uris));
        items.push({ itemId: await known.get(key)!, item });
      }
      citations.push({ index, id: data.citationID, items });
    }
    return citations;
  })();
  const done = run.then(() => {}, () => {}).then(() => { if (reading === done) reading = null; });
  reading = done;
  return run;
}

/** The library item of a citation, found as Zotero does: by address, or by the address of an item merged into it */
async function libraryItemId(uris: string[]): Promise<number | null> {
  for (const uri of uris) {
    try {
      const item = await Zotero.URI.getURIItem(uri) as any;
      if (item && !item.deleted) return item.id;
    } catch { /* not an address of Zotero */ }
    const relations = (Zotero as any).Relations;
    const [merged] = await relations.getByPredicateAndObject("item", relations.replacedItemPredicate, uri);
    if (merged && !merged.deleted) return merged.id;
  }
  return null;
}

async function entriesFrom(citations: Citation[]): Promise<Entry[]> {
  const found = new Map<string, { itemId: number | null; item: Record<string, any>; count: number; lastIndex: number }>();
  for (const { index, items } of citations) {
    const counted = new Set<string>();
    for (const { itemId, item } of items) {
      const key = itemId ? "library " + itemId : "document " + (item.uris?.[0] ?? item.id);
      if (counted.has(key)) continue;
      counted.add(key);
      const seen = found.get(key);
      if (seen) {
        seen.count++;
        seen.lastIndex = Math.max(seen.lastIndex, index);
        if (!seen.item.itemData) seen.item = item;
      } else {
        found.set(key, { itemId, item, count: 1, lastIndex: index });
      }
    }
  }

  const ids = [...found.values()].flatMap(f => f.itemId ?? []);
  const items = ids.length > 0 ? await Zotero.Items.getAsync(ids) : [];
  // Items of a library not opened since Zotero started come without their fields
  await (Zotero.Items as any).loadDataTypes(items);
  const library = new Map(items.map(item => [item.id, item]));

  const entries: Entry[] = [];
  for (const { itemId, item, count, lastIndex } of found.values()) {
    const own = itemId ? library.get(itemId) : null;
    const paper = own ? zoteroItemToPaperResult(own) : embeddedPaper(item);
    const { title, authors, doi, pmid, isbn } = paper;
    const work: CitedWork = { itemId: own ? itemId : null, count, lastIndex, title, authors, year: paper.year || undefined, doi, pmid, isbn };
    if (!own && item.itemData && item.uris?.length) {
      work.citationItem = JSON.parse(JSON.stringify({ id: item.id, uris: item.uris, itemData: item.itemData }));
    }
    entries.push({ work, paper });
  }
  return entries.sort((a, b) => b.work.lastIndex - a.work.lastIndex);
}

const CSL_TYPES: Record<string, string> = {
  "article-journal": "journalArticle", book: "book", chapter: "bookSection", thesis: "thesis", report: "report",
  "paper-conference": "conferencePaper", legal_case: "case", legislation: "statute", webpage: "webpage",
};

/** A reference that only the document holds, from the CSL data stored with the citation */
function embeddedPaper(item: Record<string, any>): PaperResult {
  const data = item.itemData ?? {};
  const text = (value: unknown) => value ? String(value) : undefined;
  const people = [data.author, data.editor].find(list => Array.isArray(list) && list.length > 0) ?? [];
  const key = "document:" + (item.uris?.[0] ?? item.id);
  return {
    id: key,
    title: String(data.title ?? ""),
    authors: people.map((a: any) => ({
      name: a?.literal || [a?.given, a?.family].filter(Boolean).join(" "), lastName: a?.literal || a?.family || "",
    })).filter((a: { name: string }) => a.name),
    year: Number(String(data.issued?.["date-parts"]?.[0]?.[0] ?? data.issued?.raw ?? data.issued?.literal ?? "").match(/\d{4}/)?.[0] ?? 0),
    itemType: CSL_TYPES[data.type],
    journal: text(data["container-title"]),
    publisher: text(data.publisher),
    volume: text(data.volume), issue: text(data.issue), pages: text(data.page),
    doi: text(data.DOI),
    pmid: text(data.PMID) ?? String(data.note ?? "").match(/PMID:\s*(\d+)/)?.[1],
    isbn: text(data.ISBN),
    isOpenAccess: false,
    sources: ["Document"],
    _documentReference: true,
    _documentKey: key, // The id is lost when an online record of the work is merged with this one
  } as PaperResult;
}

function makeContext(status: ContextStatus, entries: Entry[] = []): DocumentContext {
  const byItem = new Map<number, Entry>(), byKey = new Map<string, Entry>(), byDoi = new Map<string, Entry[]>();
  const byPmid = new Map<string, Entry[]>(), byIsbn = new Map<string, Entry[]>();
  const add = (index: Map<string, Entry[]>, key: string, entry: Entry) => {
    const list = index.get(key);
    if (list) list.push(entry); else index.set(key, [entry]);
  };
  for (const entry of entries) {
    const { itemId, doi, pmid, isbn } = entry.work;
    if (itemId) byItem.set(itemId, entry);
    else byKey.set(entry.paper.id, entry);
    if (doi) add(byDoi, normalizeDoi(doi).toLowerCase(), entry);
    if (pmid) add(byPmid, pmid, entry);
    if (isbn) for (const form of isbnForms(isbn)) add(byIsbn, form, entry);
  }
  const context: DocumentContext = {
    status,
    works: entries.map(e => e.work),
    itemIds: new Set(byItem.keys()),
    find(paper) {
      const own = byItem.get(getPaperZoteroItemId(paper) ?? 0);
      // Records of possibly different works were merged into this one: its identifiers prove nothing
      if (own || paper.conflicting || entries.length === 0) return own?.work;
      const embedded = byKey.get((paper as any)._documentKey);
      if (embedded) return embedded.work;
      const candidates = [
        ...(paper.doi ? byDoi.get(normalizeDoi(paper.doi).toLowerCase()) ?? [] : []),
        ...(paper.pmid ? byPmid.get(paper.pmid) ?? [] : []),
        ...(paper.isbn && byIsbn.size > 0 ? isbnForms(paper.isbn).flatMap(form => byIsbn.get(form) ?? []) : []),
      ];
      return candidates.find(entry => sameWork(entry.paper, paper))?.work;
    },
  };
  entriesOf.set(context, entries);
  return context;
}

/** One identifier in common is not enough: the titles must fit too. A doubt means that it is not recognised. */
function sameWork(cited: PaperResult, paper: PaperResult): boolean {
  if (!cited.title || !paper.title) return false;
  if (cited.doi && paper.doi) return sameDoi(cited.doi, paper.doi) && !doiRecordsDiffer(cited, paper);
  if (cited.pmid && paper.pmid) return cited.pmid === paper.pmid && titlesAgree(cited.title, paper.title);
  // Chapters and volumes share the ISBN of the whole
  return sameTitle(cited.title, paper.title) && !otherEdition(cited, paper)
    && volumeName(cited.volume) === volumeName(paper.volume)
    && (authorsAgree(cited.authors, paper.authors) || authorsAgree(paper.authors, cited.authors));
}

/** The cited works as results, last cited first; with a text, those that have all of its words or its identifier */
export function citedPapers(query = "", context = current): PaperResult[] {
  const papers = (entriesOf.get(context) ?? []).map(e => e.paper);
  if (!query.trim()) return papers;
  const exact = exactMatcher(query);
  if (exact) return papers.filter(exact);
  const words = normalizeForSearch(query).split(/\s+/).filter(Boolean);
  return papers.filter(p => {
    const text = normalizeForSearch([p.title, ...p.authors.map(a => a.name), p.year || ""].join(" "));
    return words.every(w => text.includes(w));
  });
}

/**
 * Search results completed with the cited works that fit the text and are not
 * among them: those no library has, and those the search was too early or too
 * limited to bring.
 */
export function withCitedMatches(papers: PaperResult[], query: string, context = current): PaperResult[] {
  if (!query.trim()) return papers;
  const shown = new Set(papers.map(p => context.find(p)));
  const missing = citedPapers(query, context).filter(p => !shown.has(context.find(p)));
  if (missing.length === 0) return papers;
  return [...papers, ...rankResults(missing, query)].sort((a, b) => (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0));
}

/**
 * How to cite a work the document already cites, so that the bibliography does
 * not list it twice: with the library item cited before, or with the data the
 * document holds. Null for any other work.
 */
export function citationItemFor(paper: PaperResult, context = current): Record<string, any> | null {
  const work = context.find(paper);
  if (work?.itemId) {
    const item = Zotero.Items.get(work.itemId); // Can have been merged into another one since
    return item && !item.deleted ? { id: work.itemId } : null;
  }
  return work?.citationItem ? JSON.parse(JSON.stringify(work.citationItem)) : null;
}
