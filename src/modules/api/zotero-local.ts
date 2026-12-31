import type { PaperResult, SearchResponse } from "./types";
import type { DocumentContext } from "../contracts";
import { getPaperZoteroItemId, sortByProvenance } from "../utils/document-priority";
import { rankResults } from "../utils/relevance";
import { detectQueryType } from "../utils/query-detector";
import { sameDoi } from "../utils/doi";
import { isbnForms } from "../utils/isbn";
import { urlMatchKey } from "../utils/url-identifiers";

/**
 * Pick the search condition that can actually match the query.
 *
 * `quicksearch-titleCreatorYear` covers title, creator and year — and nothing
 * else. Feeding it a DOI or a PMID matches zero items, so an identifier lookup
 * used to report "not in your library" for papers that are in it, and the copy
 * cited in the document never appeared in the results at all.
 */
export function addQueryCondition(search: any, query: string, isbn?: string): void {
  const detection = detectQueryType(query);
  const identifierField = detection.type === "DOI" ? "DOI"
    : detection.type === "PMID" ? "extra"   // Zotero stores PMIDs in Extra
    : detection.type === "OPENALEX_ID" ? "extra"
    : detection.type === "ISBN" ? "ISBN"
    : detection.type === "URL" ? "url"
    : null;

  if (identifierField) {
    try {
      // "contains", not "is": stored DOIs often keep the https://doi.org/
      // prefix, and Extra holds the PMID among other lines.
      const value = isbn ?? (detection.type === "URL" ? urlMatchKey(detection.value) : detection.value);
      search.addCondition(identifierField, "contains", value);
      return;
    } catch {
      // Field unsupported in this Zotero build — fall back to quicksearch.
    }
  }

  search.addCondition("quicksearch-titleCreatorYear", "contains", query);
}

const MAX_LOCAL_RESULTS = 100;
/** Zotero returns matches in the order of its database; past this many, the rest are not compared */
const MAX_RANKED = 3000;

/**
 * The most relevant matches, and every one cited in the document however many
 * there are: Zotero's own order says nothing about either.
 */
export function selectLocalResults(
  papers: PaperResult[],
  query: string,
  cited?: DocumentContext | Set<number>,
  maxResults = MAX_LOCAL_RESULTS,
): PaperResult[] {
  const isCited = (paper: PaperResult) => !cited ? false
    : "find" in cited ? !!cited.find(paper) : cited.has(getPaperZoteroItemId(paper) ?? 0);
  let others = 0;
  const kept = rankResults(papers, query).filter(paper => isCited(paper) || others++ < maxResults);
  return sortByProvenance(kept, cited);
}

/**
 * Every library to search: the personal library plus every group library.
 * A reference cited from a group library must still be recognised as "in your
 * library" / "cited in the document", so searching only the personal library
 * (as this used to) would silently drop those from both provenance tiers.
 */
export function getSearchableLibraryIDs(): number[] {
  try {
    const all = (Zotero.Libraries as any).getAll?.();
    if (Array.isArray(all) && all.length > 0) {
      const ids = all
        // Personal + group libraries, but not RSS feeds — you don't cite those.
        .filter((lib: any) => lib?.libraryType !== "feed")
        .map((lib: any) => lib?.libraryID)
        .filter((id: any): id is number => typeof id === "number");
      if (ids.length > 0) return ids;
    }
  } catch { /* fall through to the personal library */ }
  return [Zotero.Libraries.userLibraryID];
}

function buildLibrarySearch(
  libraryID: number,
  options: { query: string; yearFrom?: number; yearTo?: number },
  isbn?: string,
): any {
  const search = new Zotero.Search();
  (search as WritableSearch).libraryID = libraryID;

  // Keyword queries mimic the Zotero search bar; DOI/PMID queries are matched
  // against the field that actually holds them.
  addQueryCondition(search, options.query, isbn);

  // Only regular items (not notes, attachments)
  search.addCondition("itemType", "isNot", "attachment");
  search.addCondition("itemType", "isNot", "note");

  if (options.yearFrom) {
    search.addCondition("date", "isAfter", `${options.yearFrom - 1}-12-31`);
  }
  if (options.yearTo) {
    search.addCondition("date", "isBefore", `${options.yearTo + 1}-01-01`);
  }
  return search;
}

/**
 * Search the local Zotero libraries using the Zotero.Search API.
 * Searches title, creator, DOI, and ISBN fields across the personal library
 * and every group library.
 */
export async function searchZoteroLocal(options: {
  query: string;
  yearFrom?: number;
  yearTo?: number;
  prioritizedItemIds?: Set<number>;
  documentContext?: DocumentContext;
}): Promise<SearchResponse> {
  const start = Date.now();

  // Zotero.Search is scoped to a single library, so run one search per library
  // and merge. Item IDs are globally unique, so the lists just concatenate.
  const libraryIDs = getSearchableLibraryIDs();
  let notice: string | undefined;
  const wanted = detectQueryType(options.query);
  const forms = wanted.type === "ISBN" ? isbnForms(wanted.value) : [];
  const idLists = await Promise.all(libraryIDs.map(async (libraryID) => {
    try {
      if (forms.length === 0) return (await buildLibrarySearch(libraryID, options).search()) as number[];
      const found = await Promise.all(forms.map(isbn => buildLibrarySearch(libraryID, options, isbn).search()));
      return [...new Set(found.flat() as number[])];
    } catch (err) {
      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] Local search failed for library " + libraryID + ": " + err);
      }
      notice = "a library could not be searched";
      return [] as number[];
    }
  }));
  const itemIds: number[] = idLists.flat();

  if (!itemIds || itemIds.length === 0) {
    return { source: "Zotero", results: [], totalCount: 0, searchTimeMs: Date.now() - start, notice };
  }

  const citedIds = options.documentContext?.itemIds ?? options.prioritizedItemIds;
  const pool = itemIds.length <= MAX_RANKED ? itemIds
    : [...itemIds.filter(id => citedIds?.has(id)), ...itemIds.filter(id => !citedIds?.has(id)).slice(0, MAX_RANKED)];
  const items = await Zotero.Items.getAsync(pool);
  // Items of a library not opened since Zotero started come without their fields
  await (Zotero.Items as any).loadDataTypes(items);

  const results: PaperResult[] = [];
  for (const item of items) {
    if (!item || item.isNote() || item.isAttachment()) continue;
    try {
      const paper = zoteroItemToPaperResult(item);
      // Identifiers are matched with "contains", which also hits longer ones
      if (wanted.type === "DOI" && paper.doi && !sameDoi(paper.doi, wanted.value)) continue;
      if (wanted.type === "PMID" && paper.pmid !== wanted.value) continue;
      results.push(paper);
    } catch (err) {
      Zotero.log("[InstantCite] Error converting Zotero item " + item.id + ": " + err);
    }
  }

  return {
    source: "Zotero",
    results: selectLocalResults(results, options.query, options.documentContext ?? options.prioritizedItemIds),
    totalCount: itemIds.length,
    searchTimeMs: Date.now() - start,
    notice,
  };
}

export function zoteroItemToPaperResult(item: any): PaperResult {
  const creators = item.getCreators() || [];
  const authors = creators
    .filter((c: any) => c.creatorTypeID === Zotero.CreatorTypes.getID("author") || creators.length <= 2)
    .map((c: any) => {
      const isCorp = c.fieldMode === 1;
      const last = (c.lastName || "").trim();
      const first = (c.firstName || "").trim();
      return {
        name: isCorp ? last : [first, last].filter(Boolean).join(" "),
        lastName: last,
        firstName: isCorp ? undefined : first,
        isCorporate: isCorp || undefined,
      };
    })
    .filter((a: { name: string }) => a.name.trim() !== "");

  const dateStr = item.getField("date") as string || "";
  const yearMatch = dateStr.match(/(\d{4})/);
  const year = yearMatch ? parseInt(yearMatch[1], 10) : 0;

  const doi = (item.getField("DOI") as string) || "";
  const isbn = (item.getField("ISBN") as string) || "";
  const pmid = (item.getField("extra") as string)?.match(/PMID:\s*(\d+)/)?.[1] || "";

  const itemType = Zotero.ItemTypes.getName(item.itemTypeID);
  const journal = itemType === "book"
    ? (item.getField("publisher") as string) || ""
    : (item.getField("publicationTitle", false, true) as string) || "";

  const abstractText = (item.getField("abstractNote") as string) || "";

  // Journal metadata that may already exist in the Zotero item
  const pages = (item.getField("pages") as string) || undefined;
  const volume = (item.getField("volume") as string) || undefined;
  const issue = (item.getField("issue") as string) || undefined;
  const journalAbbreviation = (item.getField("journalAbbreviation") as string) || undefined;
  const issn = (item.getField("ISSN") as string) || undefined;

  return {
    id: "zotero-local:" + item.id,
    itemType,
    title: (item.getField("title") as string) || "Untitled",
    authors,
    year,
    journal: journal || undefined,
    journalAbbreviation,
    issn,
    volume,
    issue,
    pages,
    doi: doi || undefined,
    pmid: pmid || undefined,
    isbn: isbn || undefined,
    abstract: abstractText || undefined,
    isOpenAccess: false,
    sources: ["Zotero"],
    _zoteroItemId: item.id,
  } as PaperResult & { _zoteroItemId: number };
}
