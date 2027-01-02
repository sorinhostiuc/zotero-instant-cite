import { creatorsOf, planFor, type ItemPlan } from "./change-journal";
import { isbnCores } from "./update-plan";
import { isbnForms } from "./utils/isbn";
import { otherEdition } from "./utils/deduplicator";
import { normalizeTitle, sameDoi, sameTitle, titleConflict, titlesAgree, volumeName } from "./utils/doi";
import type { PaperResult } from "./api/types";
import { urlMatchKey } from "./utils/url-identifiers";
import { authorsCompatible, certainMatch, contradicts, factsOf, titleMatchIsSameWork } from "./utils/match";
import { isAutoDownloadPDF } from "./preferences";
import { translatorItemForSaving } from "./api/web-page";
import { ensureActive, isShutDown } from "./lifecycle";
import { isCorporateAuthor, parseAuthorName } from "./utils/names";

/**
 * Add paper to Zotero library.
 * @param skipPDF - skip PDF download (used during batch cite for speed)
 * @param fills - receives the authors an item already in the library lacks; the
 *   caller asks about them, nothing is written to that item here
 */
export async function addToZotero(paper: PaperResult, skipPDF = false, fills?: ItemPlan[]): Promise<Zotero.Item> {
  // Fast path: if we already know the Zotero item ID from a previous call, use it directly.
  // This prevents duplicates when the user edits a paper (changing title/identifiers)
  // and then triggers addToZotero again — findExisting would fail on changed identifiers.
  if ((paper as any)._zoteroItemId) {
    const knownItem = Zotero.Items.get((paper as any)._zoteroItemId);
    if (knownItem) {
      if (fills) await proposeAuthors(knownItem, paper, fills);
      if (!skipPDF && isAutoDownloadPDF()) {
        if (knownItem.getAttachments().length === 0) tryDownloadPDFBackground(knownItem, paper);
      }
      return knownItem;
    }
  }

  // Check for duplicates: DOI → ISBN → PMID → title
  const existing = await findExisting(paper);
  if (existing) {
    Zotero.log("[InstantCite] Paper already in library: " + paper.title);
    (paper as any)._zoteroItemId = existing.id;
    if (fills) await proposeAuthors(existing, paper, fills);
    if (!skipPDF && isAutoDownloadPDF()) {
      const attachmentIds = existing.getAttachments();
      if (attachmentIds.length === 0) {
        tryDownloadPDFBackground(existing, paper);
      }
    }
    return existing;
  }

  const item = await buildItem(paper);
  ensureActive();
  await item.saveTx();

  // Cache the newly created item's ID to prevent duplicates on future calls
  (paper as any)._zoteroItemId = item.id;

  // Download PDF in background (don't block cite flow)
  if (!skipPDF && isAutoDownloadPDF()) {
    tryDownloadPDFBackground(item, paper);
  }

  Zotero.log("[InstantCite] Added: " + paper.title);
  return item;
}

/** The Zotero item a record would become. Nothing is saved. */
export async function buildItem(paper: PaperResult, libraryID: number = Zotero.Libraries.userLibraryID): Promise<Zotero.Item> {
  // A record read from a web page keeps every field its translator filled.
  if (paper.zoteroJSON) {
    const json = translatorItemForSaving(paper.zoteroJSON);
    const translated = new Zotero.Item(json.itemType);
    translated.libraryID = libraryID;
    translated.fromJSON(json);
    return translated;
  }

  const itemType = paper.itemType || (paper.isbn ? "book" : "journalArticle");
  const item = new Zotero.Item(itemType as any);
  item.libraryID = libraryID;

  // Set fields — title and date work for all item types
  item.setField("title", paper.title);
  if (paper.year > 0) item.setField("date", String(paper.year));
  const abstract = paper.abstract;

  // Type-specific fields
  if (itemType === "case") {
    // Court case fields
    if (paper.court) trySetField(item, "court", paper.court);
    if (paper.caseNumber) trySetField(item, "docketNumber", paper.caseNumber);
    if (paper.url) trySetField(item, "url", paper.url);
    if (abstract) item.setField("abstractNote", abstract);
  } else if (itemType === "statute") {
    // Legislation fields
    if (paper.url) trySetField(item, "url", paper.url);
    if (abstract) item.setField("abstractNote", abstract);
  } else {
    // Academic item fields (journalArticle, book, etc.)
    if (itemType === "thesis") {
      // Theses carry the awarding institution instead of a container title
      const university = paper.publisher || paper.journal;
      if (university) trySetField(item, "university", university);
      if (paper.thesisType) trySetField(item, "thesisType", paper.thesisType);
    } else if (itemType === "bookSection") {
      if (paper.journal) trySetField(item, "bookTitle", paper.journal);
      if (paper.publisher) trySetField(item, "publisher", paper.publisher);
    } else if (itemType === "conferencePaper") {
      if (paper.journal) trySetField(item, "proceedingsTitle", paper.journal);
      if (paper.conference) trySetField(item, "conferenceName", paper.conference);
      if (paper.publisher) trySetField(item, "publisher", paper.publisher);
    } else if (itemType === "preprint" || itemType === "report") {
      const issuer = paper.publisher || paper.journal;
      if (issuer) trySetField(item, itemType === "preprint" ? "repository" : "institution", issuer);
      if (itemType === "report" && paper.number) trySetField(item, "reportNumber", paper.number);
    } else if (itemType === "dataset" || itemType === "computerProgram") {
      const issuer = paper.publisher || paper.journal;
      if (issuer) trySetField(item, itemType === "dataset" ? "repository" : "company", issuer);
      if (paper.version) trySetField(item, "versionNumber", paper.version);
      if (paper.programmingLanguage) trySetField(item, "programmingLanguage", paper.programmingLanguage);
    } else if (itemType === "document") {
      if (paper.publisher) trySetField(item, "publisher", paper.publisher);
    } else if (itemType === "book") {
      // The container of a book is often its series, not who published it.
      const publisher = paper.publisher || paper.journal;
      if (publisher) item.setField("publisher", publisher);
    } else {
      if (paper.journal) trySetField(item, "publicationTitle", paper.journal);
    }
    if (paper.journalAbbreviation) trySetField(item, "journalAbbreviation", paper.journalAbbreviation);
    if (paper.issn) trySetField(item, "ISSN", paper.issn);
    if (paper.volume) trySetField(item, "volume", paper.volume);
    if (paper.issue) trySetField(item, "issue", paper.issue);
    if (paper.pages) trySetField(item, "pages", paper.pages);
    if (paper.place) trySetField(item, "place", paper.place);
    if (paper.doi) item.setField("DOI", paper.doi);
    if (paper.isbn) trySetField(item, "ISBN", paper.isbn);
    // A Bookshelf record without a DOI is found only through its address.
    // So is a work of a repository that gives it no DOI.
    if (!paper.doi && paper.url && (paper.pmid || URL_TYPES.has(itemType))) trySetField(item, "url", paper.url);
    if (abstract) item.setField("abstractNote", abstract);
  }

  // Extra field for additional identifiers
  const extraParts: string[] = [];
  if (paper.pmid) extraParts.push("PMID: " + paper.pmid);
  if (paper.openalexId) extraParts.push("OpenAlex: " + paper.openalexId);
  if (paper.citationCount && paper.itemType !== "case") extraParts.push("Citations: " + paper.citationCount);
  if (paper.ecli) extraParts.push("ECLI: " + paper.ecli);
  if (paper.celex) extraParts.push("CELEX: " + paper.celex);
  if (extraParts.length > 0) {
    item.setField("extra", extraParts.join("\n"));
  }

  // Authors
  addAuthorsToItem(item, paper);
  return item;
}

/** Authors for an item saved without any, as a change to ask about. Certain only by the rules of AutoUpdate. */
async function proposeAuthors(item: Zotero.Item, paper: PaperResult, fills: ItemPlan[]) {
  if (item.getCreators().length > 0 || paper.authors.length === 0 || fills.some(f => f.itemId === item.id)) return;
  if ((item as any).deleted || (item.libraryID !== undefined && item.libraryID !== Zotero.Libraries.userLibraryID)) return;
  const own = factsOf(item);
  if (titleConflict(own.title, paper.title) || contradicts(own, paper)) return; // another work
  try {
    const draft = (item as any).clone() as Zotero.Item;
    addAuthorsToItem(draft, paper);
    const authors = creatorsOf(draft);
    if (authors.length === 0) return;
    const sameId = sameDoi(own.doi, paper.doi) || (!!own.pmid && own.pmid === paper.pmid)
      || (own.itemType === "book" && isbnCores(own.isbn ?? "").some(x => isbnCores(paper.isbn ?? "").includes(x)));
    const reason = !sameId ? "the record was found by its title only"
      : !paper.conflicting && certainMatch(own, paper, true) && titlesAgree(own.title, paper.title) ? "" : "the record may be another work";
    fills.push(planFor(item, [{
      field: "creators", old: [], new: authors, source: paper.sources.join(", "), certain: !reason, ...(reason ? { reason } : {}),
    }]));
  } catch (e) {
    Zotero.log("[InstantCite] Missing authors could not be proposed: " + e);
  }
}

/** Add authors to a Zotero item. Does not save. */
function addAuthorsToItem(item: Zotero.Item, paper: PaperResult) {
  ensureActive();
  const validAuthors = paper.authors.filter(a => a.name.trim() !== "");
  for (const author of validAuthors) {
    const creatorType = roleFor(item, author.creatorType);
    // Prefer structured data the API already gave us — bypass heuristics.
    // Only fall through to parseAuthorName/isCorporateAuthor when the source
    // provided nothing but a free-form string (DOAJ, Open Library).
    const hasStructured = !!(author.lastName || author.firstName || author.isCorporate);

    if (hasStructured) {
      if (author.isCorporate) {
        item.setCreator(item.getCreators().length, {
          lastName: (author.lastName || author.name).trim(),
          creatorType,
          fieldMode: 1,
        } as any);
      } else {
        item.setCreator(item.getCreators().length, {
          firstName: (author.firstName || "").trim(),
          lastName: (author.lastName || "").trim(),
          creatorType: creatorType as any,
        });
      }
      continue;
    }

    // Unstructured fallback
    if (isCorporateAuthor(author.name)) {
      item.setCreator(item.getCreators().length, {
        lastName: author.name,
        creatorType,
        fieldMode: 1,
      } as any);
    } else {
      const { lastName, firstName } = parseAuthorName(author.name);
      item.setCreator(item.getCreators().length, {
        firstName,
        lastName,
        creatorType: creatorType as any,
      });
    }
  }
}

/**
 * The record's role, or contributor where the item type has no such creator.
 * Some types name their author otherwise: programmer, presenter, inventor.
 */
function roleFor(item: Zotero.Item, role = "author"): string {
  const types = (Zotero as any).CreatorTypes;
  if (!types?.isValidForItemType) return role;
  const itemTypeID = (Zotero as any).ItemTypes.getID(item.itemType);
  if (types.isValidForItemType(types.getID(role), itemTypeID)) return role;
  return role === "author" ? types.getName(types.getPrimaryIDForType(itemTypeID)) : "contributor";
}

const URL_TYPES = new Set(["thesis", "report", "preprint", "dataset", "computerProgram", "document", "presentation", "conferencePaper"]);

/** Safely set a field, ignoring errors for unsupported fields */
function trySetField(item: Zotero.Item, field: string, value: string) {
  try { item.setField(field as any, value); } catch { /* field not valid for this item type */ }
}

/** Fire-and-forget PDF download with landing-page-URL fallback — doesn't block the caller */
function tryDownloadPDFBackground(item: Zotero.Item, paper: PaperResult) {
  ensurePDFOrLandingLink(item, paper).catch(e => {
    Zotero.log("[InstantCite] Background PDF/link save failed: " + e);
  });
}

/**
 * Try to download a PDF; if no PDF is available, save a link attachment to the
 * landing page so the user still has one click to reach the source.
 */
async function ensurePDFOrLandingLink(item: Zotero.Item, paper: PaperResult) {
  if (isShutDown()) return;
  const downloaded = await tryDownloadPDF(item, paper);
  if (downloaded || isShutDown()) return;
  await trySaveLandingLink(item, paper);
}

/** Save a link-mode attachment pointing at the landing page (DOI / paper URL). */
async function trySaveLandingLink(item: Zotero.Item, paper: PaperResult) {
  const url = paper.doi
    ? "https://doi.org/" + paper.doi
    : (paper.url || paper.pdfUrl || null);
  if (!url) return;

  // Avoid duplicate link attachments — Zotero stores the URL on the attachment
  // item's `url` field. Skip if any existing attachment already points there.
  const existingIds = item.getAttachments();
  for (const attId of existingIds) {
    const att = Zotero.Items.get(attId);
    if (!att) continue;
    try {
      if (att.getField("url") === url) return;
    } catch { /* not all attachments have url field */ }
  }

  const title = paper.doi ? "DOI page" : "Source page";
  try {
    if (typeof (Zotero.Attachments as any).linkFromURL === "function") {
      await (Zotero.Attachments as any).linkFromURL({
        libraryID: item.libraryID,
        parentItemID: item.id,
        url,
        title,
        contentType: "text/html",
      });
      Zotero.log("[InstantCite] Saved landing-page link: " + url);
    }
  } catch (e) {
    Zotero.log("[InstantCite] Failed to save landing-page link: " + e);
  }
}

/**
 * Open paper: if already in Zotero with a PDF, open PDF locally.
 * Otherwise, open DOI/URL in the default browser.
 */
export async function openPaperOrPDF(paper: PaperResult) {
  // Check if paper exists in Zotero with a PDF attachment
  const existing = await findExisting(paper);
  if (existing) {
    const attachmentIds = existing.getAttachments();
    for (const attId of attachmentIds) {
      const att = Zotero.Items.get(attId);
      if (att && att.attachmentContentType === "application/pdf") {
        const path = await att.getFilePathAsync();
        if (path) {
          Zotero.log("[InstantCite] Opening local PDF: " + path);
          Zotero.launchFile(path);
          return;
        }
      }
    }
  }

  // No local PDF — open in browser
  const url = paper.doi ? "https://doi.org/" + paper.doi : (paper.pdfUrl || paper.url || null);
  if (url) {
    Zotero.launchURL(url);
    Zotero.log("[InstantCite] Opened in browser: " + url);
  }
}

/**
 * Force-download PDF and open it in the default PDF viewer.
 * Unlike tryDownloadPDFBackground, this is explicit (ignores auto-download pref)
 * and opens the file after download.
 * @returns "downloaded" | "opened" | "not_found"
 */
export async function downloadAndOpenPDF(item: Zotero.Item, paper: PaperResult): Promise<"downloaded" | "opened" | "not_found"> {
  // Check if item already has a PDF attachment
  const existingAttachments = item.getAttachments();
  for (const attId of existingAttachments) {
    const att = Zotero.Items.get(attId);
    if (att && att.attachmentContentType === "application/pdf") {
      const path = await att.getFilePathAsync();
      if (path) {
        Zotero.log("[InstantCite] Opening existing PDF: " + path);
        Zotero.launchFile(path);
        return "opened";
      }
    }
  }

  // No existing PDF — download it
  Zotero.log("[InstantCite] Downloading PDF for: " + paper.title);
  await tryDownloadPDF(item, paper);

  // Find the newly attached PDF and open it
  const newAttachments = item.getAttachments();
  for (const attId of newAttachments) {
    const att = Zotero.Items.get(attId);
    if (att && att.attachmentContentType === "application/pdf") {
      const path = await att.getFilePathAsync();
      if (path) {
        Zotero.log("[InstantCite] Opening downloaded PDF: " + path);
        Zotero.launchFile(path);
        return "downloaded";
      }
    }
  }

  Zotero.log("[InstantCite] No PDF was downloaded — may not be available");
  // Fallback: at least save the landing page so the user has one-click access
  await trySaveLandingLink(item, paper);
  return "not_found";
}

/** Returns true if a PDF was actually attached to the item. */
async function tryDownloadPDF(item: Zotero.Item, paper: PaperResult): Promise<boolean> {
  const libraryID = item.libraryID;

  // 1. If we have a direct PDF URL, use it
  if (paper.pdfUrl) {
    try {
      await Zotero.Attachments.importFromURL({
        libraryID,
        url: paper.pdfUrl,
        parentItemID: item.id,
        contentType: "application/pdf",
      });
      if (hasPDFAttachment(item)) return true;
    } catch (e) {
      Zotero.log("[InstantCite] Direct PDF download failed: " + e);
    }
  }

  // 2. If article is Open Access or has a DOI, try Zotero's built-in PDF finder.
  //    These helpers don't throw on "no PDF found" — they silently add nothing,
  //    so we have to detect success by checking attachments after the call.
  if (isShutDown()) return false;
  if (paper.doi || paper.isOpenAccess) {
    try {
      if (typeof (Zotero.Attachments as any).addAvailableFile === "function") {
        await (Zotero.Attachments as any).addAvailableFile(item);
      } else if (typeof (Zotero.Attachments as any).addAvailablePDF === "function") {
        await (Zotero.Attachments as any).addAvailablePDF(item);
      }
      if (hasPDFAttachment(item)) return true;
    } catch (e) {
      Zotero.log("[InstantCite] Auto PDF finder failed: " + e);
    }
  }

  return false;
}

function hasPDFAttachment(item: Zotero.Item): boolean {
  for (const attId of item.getAttachments()) {
    const att = Zotero.Items.get(attId);
    if (att && att.attachmentContentType === "application/pdf") return true;
  }
  return false;
}

/** References to a page of a site: the address says which one is meant */
const PAGE_TYPES = ["webpage", "blogPost", "forumPost"];

const isPage = (paper: PaperResult) => PAGE_TYPES.includes(paper.zoteroJSON?.itemType) && !!paper.url;

const sameAddress = (item: Zotero.Item, paper: PaperResult) =>
  urlMatchKey(String(item.getField("url") || "")) === urlMatchKey(paper.url!);

/** Same title is not the same work: authors, year, edition and identifiers decide. */
function isDifferentWork(item: Zotero.Item, paper: PaperResult): boolean {
  // "About us" and "Privacy" are titles of many pages, of one site as well
  if (isPage(paper) && PAGE_TYPES.includes(item.itemType) && item.getField("url") && !sameAddress(item, paper)) return true;
  const own = factsOf(item);
  if (own.itemType === "book" && own.volume && paper.volume && volumeName(own.volume) !== volumeName(paper.volume)) return true;
  return !titleMatchIsSameWork(own,
    { ...paper, itemType: paper.zoteroJSON?.itemType || paper.itemType, edition: paper.zoteroJSON?.edition });
}

/**
 * An ISBN is shared by the parts of a volume, the volumes of a set and the books of a package:
 * the type, the whole title, the authors, the volume and the year must be the same too.
 */
function isSameByIsbn(item: Zotero.Item, paper: PaperResult): boolean {
  const own = factsOf(item);
  const itemType = paper.zoteroJSON?.itemType || paper.itemType || "book";
  if (own.itemType !== itemType || !sameTitle(own.title, paper.title)) return false;
  if (own.doi && paper.doi && !sameDoi(own.doi, paper.doi)) return false;
  if (!authorsCompatible(own.creators, paper.authors)) return false;
  // "Discussion" by nobody can be any part of the volume
  if (itemType !== "book") return own.creators.length > 0 && paper.authors.length > 0;
  return volumeName(own.volume) === volumeName(paper.volume) && !otherEdition(own, { ...paper, itemType });
}

/** Attachments and notes can carry the same title or identifier; none of them is a reference. */
const regularItems = (items: any): Zotero.Item[] =>
  (items as any[]).filter(i => !!i && i.isRegularItem?.() !== false);

/** Zotero's search is literal: diacritics and punctuation would hide the item. */
async function sameTitleItems(libraryID: number, title: string): Promise<Zotero.Item[]> {
  const db = (Zotero as any).DB;
  if (!db?.queryAsync) return [];
  // Statutes, cases and e-mails keep their title in a field of their own.
  const fields = ["title", "nameOfAct", "caseName", "subject"]
    .map(name => (Zotero as any).ItemFields.getID(name)).filter(Boolean);
  const rows = await db.queryAsync(
    "SELECT itemID, value FROM items JOIN itemData USING (itemID) JOIN itemDataValues USING (valueID) "
    + `WHERE libraryID=? AND fieldID IN (${fields.map(() => "?")}) AND itemID NOT IN (SELECT itemID FROM deletedItems)`,
    [libraryID, ...fields],
  );
  const wanted = normalizeTitle(title);
  const ids: number[] = [];
  for (const row of rows ?? []) {
    if (normalizeTitle(String(row.value)) === wanted) ids.push(row.itemID);
  }
  return ids.length > 0 ? (Zotero.Items as any).getAsync(ids) : [];
}

/** Find existing item by DOI, ISBN, PMID (in extra), or exact title */
export async function findExisting(paper: PaperResult, libraryID: number = Zotero.Libraries.userLibraryID): Promise<Zotero.Item | null> {
  // 1. DOI
  if (paper.doi) {
    const s = new Zotero.Search();
    (s as WritableSearch).libraryID = libraryID;
    s.addCondition("DOI", "is", paper.doi);
    const ids = await s.search();
    const hit = regularItems(Zotero.Items.get(ids))[0];
    if (hit) return hit;
  }

  // 2. ISBN
  const byIsbn = new Set<number>();
  for (const isbn of isbnForms(paper.isbn ?? "")) {
    const s = new Zotero.Search();
    (s as WritableSearch).libraryID = libraryID;
    s.addCondition("ISBN", "contains", isbn); // The field may hold several
    for (const id of await s.search()) byIsbn.add(id);
  }
  const books = regularItems(Zotero.Items.get([...byIsbn])).filter(item => isSameByIsbn(item, paper));
  // Several that differ among themselves: none is certain
  if (books.length > 0 && books.every(item => !otherEdition(factsOf(books[0]), factsOf(item)))) return books[0];

  // 3. PMID (stored in Extra field)
  if (paper.pmid) {
    const s = new Zotero.Search();
    (s as WritableSearch).libraryID = libraryID;
    s.addCondition("extra", "contains", "PMID: " + paper.pmid);
    // "contains" also finds longer PMIDs that start with this one
    const exact = new RegExp("PMID:\\s*" + paper.pmid + "(?!\\d)");
    const hit = regularItems(Zotero.Items.get(await s.search())).find(item => exact.test(item.getField("extra") as string));
    if (hit) return hit;
  }

  // A page is known by its address, whatever its title was on the day it was saved
  if (isPage(paper)) {
    const s = new Zotero.Search();
    (s as WritableSearch).libraryID = libraryID;
    s.addCondition("url", "contains", urlMatchKey(paper.url!));
    const hit = regularItems(Zotero.Items.get(await s.search()))
      .find(item => PAGE_TYPES.includes(item.itemType) && sameAddress(item, paper));
    if (hit) return hit;
  }

  // 4. Exact title match (case-insensitive via Zotero search)
  if (paper.title && paper.title.length > 10) {
    const s = new Zotero.Search();
    (s as WritableSearch).libraryID = libraryID;
    s.addCondition("title", "is", paper.title);
    const hit = regularItems(Zotero.Items.get(await s.search())).find(item => !isDifferentWork(item, paper))
      ?? regularItems(await sameTitleItems(libraryID, paper.title)).find(item => !isDifferentWork(item, paper));
    if (hit) return hit;
  }

  return null;
}

export { isCorporateAuthor, parseAuthorName };
