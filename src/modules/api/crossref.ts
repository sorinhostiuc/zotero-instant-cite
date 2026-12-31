import { expectReply } from "../utils/reply";
import { fetchJSON } from "./base-client";
import { hasFieldedTerms } from "../utils/advanced-search";
import { normalizeISBN } from "../utils/query-detector";
import { cleanAbstract } from "../../utils/abstract-text";
import type { PaperResult, SearchOptions, SearchResponse, Author } from "./types";

const BASE_URL = "https://api.crossref.org/works";
const MAILTO = "sorin.hostiuc@umfcd.ro";
const DOI_RE = /^10\.\d{4,}\/\S+$/;

/** CrossRef work types behind each advanced-search document kind */
const CROSSREF_TYPES: Record<string, string[]> = {
  article: ["journal-article", "proceedings-article", "posted-content"],
  book: ["book", "monograph", "edited-book", "reference-book"],
  chapter: ["book-chapter", "book-section", "book-part", "reference-entry"],
  thesis: ["dissertation"],
};

function isDOI(query: string): boolean {
  const stripped = query.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  return DOI_RE.test(stripped);
}

function normalizeDOI(query: string): string {
  return query.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
}

export async function searchCrossRef(options: SearchOptions): Promise<SearchResponse> {
  // DOI queries get the dedicated /works/{DOI} endpoint — single canonical hit
  // instead of a 100-result text search where the requested DOI may not even
  // make the top of the relevance ranking.
  if (isDOI(options.query)) {
    return lookupCrossRefDOI(normalizeDOI(options.query));
  }

  const start = Date.now();
  const maxResults = options.maxResults ?? 20;

  const params = new URLSearchParams({
    rows: String(maxResults),
    mailto: MAILTO,
    sort: "relevance",
    order: "desc",
  });
  const filters: string[] = [];
  const isbn = normalizeISBN(options.query);
  const fields = options.fields;
  if (isbn) {
    filters.push(`isbn:${isbn}`);
  } else if (hasFieldedTerms(options)) {
    if (fields!.text?.trim()) params.set("query", fields!.text.trim());
    if (fields!.title?.trim()) params.set("query.bibliographic", fields!.title.trim());
    if (fields!.author?.trim()) params.set("query.author", fields!.author.trim());
  } else {
    params.set("query", options.query);
  }
  // Same-name CrossRef filters are ORed, so each type is its own clause
  for (const type of CROSSREF_TYPES[fields?.itemType ?? ""] ?? []) filters.push(`type:${type}`);

  // Year filter
  if (options.yearFrom) filters.push(`from-pub-date:${options.yearFrom}`);
  if (options.yearTo) filters.push(`until-pub-date:${options.yearTo}`);
  if (filters.length > 0) params.set("filter", filters.join(","));

  const url = `${BASE_URL}?${params.toString()}`;
  const data = await fetchJSON<any>(url);
  expectReply(Array.isArray(data?.message?.items));

  const items = data.message.items;
  const totalCount = data?.message?.["total-results"] ?? 0;
  const results: PaperResult[] = items.map(mapCrossRefItem);
  // Found by its ISBN: without the number the record could not be told apart from another book
  // that has it. Of a record of no stated type ("other") nobody knows whether it is the book or a chapter of it
  if (isbn) results.forEach((paper, i) => {
    if (!paper.itemType) return;
    paper.isbn = (items[i].ISBN ?? []).map((n: string) => normalizeISBN(String(n).split("/").pop()!)).filter(Boolean).join(" ") || undefined;
  });

  return {
    source: "CrossRef",
    results,
    totalCount,
    searchTimeMs: Date.now() - start,
  };
}

/**
 * Direct DOI lookup against /works/{DOI}. Returns 1 result if the DOI is
 * registered with CrossRef, 0 results on 404 (so the orchestrator can fall
 * back to text search). Other errors propagate.
 */
export async function lookupCrossRefDOI(doi: string): Promise<SearchResponse> {
  const start = Date.now();
  // CrossRef requires the raw DOI in the path; do not encode the slash.
  // encodeURIComponent on "10.1007/s11606-020-06407-8" would turn "/" into
  // "%2F" and the API returns 404. Encode only the parts after the slash.
  const slashIdx = doi.indexOf("/");
  const prefix = doi.slice(0, slashIdx);
  const suffix = doi.slice(slashIdx + 1);
  const url = `${BASE_URL}/${prefix}/${encodeURIComponent(suffix)}?mailto=${encodeURIComponent(MAILTO)}`;

  try {
    const data = await fetchJSON<any>(url);
    const item = data?.message;
    expectReply(item);
    return {
      source: "CrossRef",
      results: [mapCrossRefItem(item)],
      totalCount: 1,
      searchTimeMs: Date.now() - start,
    };
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    // Zotero words it "failed with status code 404".
    if (/HTTP 404\b|status code 404\b/.test(msg)) {
      // DOI not registered with CrossRef — empty result, not an error.
      return { source: "CrossRef", results: [], totalCount: 0, searchTimeMs: Date.now() - start };
    }
    throw e;
  }
}

/**
 * The work an Elsevier PII names (ScienceDirect links carry one instead of a
 * DOI). CrossRef keeps it as an alternative id, so no page has to be read.
 */
export async function lookupCrossRefPII(pii: string): Promise<SearchResponse> {
  const start = Date.now();
  const params = new URLSearchParams({ filter: `alternative-id:${pii}`, rows: "1", mailto: MAILTO });
  const data = await fetchJSON<any>(`${BASE_URL}?${params}`);
  expectReply(Array.isArray(data?.message?.items));
  const results = data.message.items.slice(0, 1).map(mapCrossRefItem);
  return { source: "CrossRef", results, totalCount: results.length, searchTimeMs: Date.now() - start };
}

/** Largest batch `lookupCrossRefDOIBatch` sends in one request. */
export const DOI_BATCH_SIZE = 50;

/**
 * Resolve many DOIs in a single request.
 *
 * CrossRef treats a repeated filter key as OR, so `filter=doi:a,doi:b,...`
 * returns every matching record at once. Verifying a whole library drops from
 * one request per item to one per fifty.
 *
 * DOIs the API does not return are simply absent from the map. That is not the
 * same as "not registered" — a batch can also come back short — so the caller
 * must retry the missing ones individually before concluding anything.
 */
export async function lookupCrossRefDOIBatch(dois: string[]): Promise<Map<string, PaperResult>> {
  const found = new Map<string, PaperResult>();
  const clean = dois.map(d => normalizeDOI(String(d ?? ""))).filter(d => d.length > 0);
  if (clean.length === 0) return found;

  const params = new URLSearchParams({
    filter: clean.map(d => `doi:${d}`).join(","),
    rows: String(clean.length),
    mailto: MAILTO,
  });

  const data = await fetchJSON<any>(`${BASE_URL}?${params.toString()}`);
  for (const item of data?.message?.items ?? []) {
    const paper = mapCrossRefItem(item);
    if (paper.doi) found.set(paper.doi.toLowerCase(), paper);
  }
  return found;
}

/** Some publishers deposit titles with the ampersand escaped. */
function unescapeAmp(text: string): string {
  return String(text ?? "").replace(/&amp;/g, "&");
}

function mapCrossRefItem(item: any): PaperResult {
  const people = (list: any[] | undefined, creatorType?: string): Author[] => (list ?? []).map((a: any): Author => {
    // CrossRef shapes: {family, given} for persons; {name} alone for orgs.
    const orcid = a.ORCID?.replace(/^https?:\/\/orcid\.org\//, "") ?? undefined;
    const affiliation = a.affiliation?.[0]?.name ?? undefined;
    if (a.name && !a.family && !a.given) {
      // Standalone name = corporate/collective
      return { name: a.name, lastName: a.name, isCorporate: true, orcid, affiliation, ...(creatorType && { creatorType }) };
    }
    const lastName = (a.family ?? "").trim();
    // Citation styles read a suffix after the given name.
    const firstName = [(a.given ?? "").trim(), (a.suffix ?? "").trim()].filter(Boolean).join(", ");
    const displayName = lastName && firstName ? `${lastName}, ${firstName}` : (lastName || firstName);
    return { name: displayName, lastName, firstName, orcid, affiliation, ...(creatorType && { creatorType }) };
  }).filter((a: Author) => (a.name ?? "").trim() !== "");

  const authors = [...people(item.author), ...people(item.editor, "editor"), ...people(item.translator, "translator")];

  // Citations use the issue (print) year; "published" is the earlier of print and online.
  const years: number[] = [item["published-print"], item["journal-issue"]?.["published-print"],
    item.published, item.issued, item["published-online"]]
    .map(d => d?.["date-parts"]?.[0]?.[0]).filter(y => typeof y === "number" && y > 0);
  const year = years[0] ?? 0;
  const altYears = [...new Set(years)].filter(y => y !== year);

  const doi = item.DOI ?? undefined;

  // ISSN — CrossRef provides issn-type array with type + value pairs
  let issn: string | undefined;
  const issnTypes: any[] = item["issn-type"] ?? [];
  const issnObj = issnTypes.find((i: any) => i.type === "print") ?? issnTypes[0];
  if (issnObj?.value) issn = issnObj.value;

  // Journal abbreviation — CrossRef puts it in short-container-title
  const journalAbbreviation: string | undefined = Array.isArray(item["short-container-title"])
    ? item["short-container-title"][0] ?? undefined
    : item["short-container-title"] ?? undefined;

  // Book fields
  const crossrefType: string = item.type ?? "";
  const isBook = crossrefType === "book" || crossrefType === "monograph" ||
    crossrefType === "edited-book" || crossrefType === "reference-book" ||
    crossrefType === "book-set" || crossrefType === "proceedings";
  const isChapter = crossrefType === "book-chapter" || crossrefType === "book-section" ||
    crossrefType === "book-part" || crossrefType === "reference-entry";
  const isThesis = crossrefType === "dissertation";
  const institution: string | undefined = item.institution?.[0]?.name ?? undefined;
  const itemType = isBook ? "book" : isChapter ? "bookSection" : isThesis ? "thesis"
    : crossrefType === "proceedings-article" ? "conferencePaper"
      : crossrefType === "posted-content" ? "preprint"
        : crossrefType === "report" || crossrefType === "report-component" ? "report" : undefined;
  // A thesis belongs to its university, a preprint to its repository and a
  // report to the institution that issued it.
  const publisher: string | undefined = (isThesis || itemType === "preprint" || itemType === "report" ? institution : undefined)
    ?? item.publisher ?? undefined;
  const place: string | undefined = item["publisher-location"] ?? undefined;

  const container: string = Array.isArray(item["container-title"])
    ? item["container-title"][0] ?? ""
    : item["container-title"] ?? "";
  // A book shows its publisher where an article shows its journal; anything else
  // without a container has no journal.
  const journal = isBook ? publisher ?? "" : itemType === "preprint" ? "" : container;

  return {
    id: `crossref:${doi || item.URL}`,
    title: unescapeAmp(Array.isArray(item.title) ? item.title[0] ?? "" : item.title ?? ""),
    authors,
    year,
    altYears: altYears.length > 0 ? altYears : undefined,
    journal: unescapeAmp(journal),
    journalAbbreviation,
    issn,
    volume: item.volume ?? undefined,
    issue: item.issue ?? undefined,
    pages: item.page ?? undefined,
    publisher: itemType ? publisher : undefined,
    conference: itemType === "conferencePaper" ? item.event?.name : undefined,
    place,
    number: itemType === "report" && item.number ? String(item.number) : undefined,
    itemType,
    statedType: crossrefType === "journal-article" ? "journalArticle" : undefined,
    doi,
    abstract: cleanAbstract(item.abstract) || undefined,
    citationCount: item["is-referenced-by-count"] ?? 0,
    isOpenAccess: item.license?.some((l: any) => l.URL?.includes("creativecommons")) ?? false,
    sources: ["CrossRef"],
  } as PaperResult;
}
