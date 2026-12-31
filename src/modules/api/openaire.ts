/**
 * OpenAIRE Graph API, parameter-based V3 (stable).
 * https://graph.openaire.eu/docs/apis/graph-api/
 * Metadata is CC-BY: OpenAIRE is named as the source of a result.
 * Anonymous requests are limited per hour and are to be sent one at a time.
 *
 * A record joins the copies and versions of one work ("instances"), each with
 * its own type, DOI, date and access right. What is taken for a result comes
 * from the instances of one version only.
 */
import { expectReply } from "../utils/reply";
import { fetchJSON } from "./base-client";
import { normalizeTitle } from "../utils/doi";
import { hasFieldedTerms } from "../utils/advanced-search";
import { normalizeISBN } from "../utils/query-detector";
import { cleanAbstract } from "../../utils/abstract-text";
import type { PaperResult, SearchOptions, SearchResponse, Author } from "./types";

const BASE_URL = "https://api.openaire.eu/graph/v3/research-products";
/** A record with its instances can weigh 30 kB */
const PAGE_SIZE = 20;
const DOI_RE = /^10\.\d{4,}\/[^\s"]+$/;
const DOI_PREFIX_RE = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i;

const THESIS_TYPES = ["Doctoral thesis", "Master thesis", "Bachelor thesis", "Thesis"];
const REPORT_TYPES = ["Report", "External research report", "Internal report", "Project deliverable"];
const ARTICLE_TYPES = ["Article", "Review", "Data Paper", "Software Paper"];
/** Venues that hold manuscripts nobody has reviewed, although Crossref calls them journals */
const PREPRINT_VENUE = /\bSSRN\b|arxiv|[a-z]+rxiv\b|preprints?\b/i;

/** DOI prefixes of preprint servers; a record from an index often calls their manuscripts articles */
const PREPRINT_DOI = /^10\.(?:2196\/preprints|1590\/scielopreprints|1101\/\d|2139\/ssrn|21203\/rs|20944\/preprints|31219\/|31222\/|31234\/|31235\/|48550\/|26434\/|36227\/|64898\/)/i;

/** `instanceType` values behind each advanced-search document kind */
const OPENAIRE_TYPES: Record<string, string[]> = {
  article: [...ARTICLE_TYPES, "Preprint", "Conference object"],
  book: ["Book"],
  chapter: ["Part of book or chapter of book"],
  thesis: THESIS_TYPES,
};

/**
 * The API reads AND, OR, NOT, quotes and brackets as query syntax, and answers
 * some combinations of them with a server error.
 */
function plain(text?: string): string {
  return (text ?? "")
    .replace(/["“”„()[\]{}:;^~*?!+&|<>=\\/]/g, " ")
    .replace(/\b(?:AND|OR|NOT)\b/g, word => word.toLowerCase())
    .replace(/(^|\s)-+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const anyOf = (values: string[]) => values.map(v => `"${v}"`).join(" OR ");

const bareDOI = (query: string) => query.trim().replace(DOI_PREFIX_RE, "");

const empty = (start: number): SearchResponse =>
  ({ source: "OpenAIRE", results: [], totalCount: 0, searchTimeMs: Date.now() - start });

export async function searchOpenAIRE(options: SearchOptions): Promise<SearchResponse> {
  if (DOI_RE.test(bareDOI(options.query))) return lookupOpenAIREDoi(bareDOI(options.query));

  const start = Date.now();
  const fields = options.fields;
  // Records carry no ISBN to search by, and no court decisions or laws
  if (normalizeISBN(options.query) || fields?.itemType === "legal") return empty(start);

  const params = new URLSearchParams();
  if (hasFieldedTerms(options)) {
    const text = plain(fields!.text);
    const title = plain(fields!.title);
    const author = plain(fields!.author);
    if (text) params.set("search", text);
    if (title) params.set("mainTitle", title);
    if (author) params.set("authorFullName", author);
  } else {
    const text = plain(options.query);
    if (text) params.set("search", text);
  }
  if (params.toString() === "") return empty(start);

  const types = OPENAIRE_TYPES[fields?.itemType ?? ""];
  if (types) params.set("instanceType", anyOf(types));
  if (options.yearFrom) params.set("fromPublicationDate", String(options.yearFrom));
  if (options.yearTo) params.set("toPublicationDate", String(options.yearTo));
  if (options.openAccessOnly) params.set("accessRightLabel", `"Open Access"`);
  params.set("pageSize", String(Math.min(options.maxResults ?? PAGE_SIZE, PAGE_SIZE)));

  const data = await fetchJSON<any>(`${BASE_URL}?${params}`);
  expectReply(Array.isArray(data?.results));
  const results = parseOpenAIREResults(data);
  return {
    source: "OpenAIRE",
    results,
    totalCount: data.header?.numFound ?? results.length,
    searchTimeMs: Date.now() - start,
  };
}

/** The one work a DOI names; empty when OpenAIRE does not carry it. */
export async function lookupOpenAIREDoi(doi: string): Promise<SearchResponse> {
  const start = Date.now();
  const wanted = bareDOI(doi);
  if (!DOI_RE.test(wanted)) return empty(start);
  const params = new URLSearchParams({ pid: `"${wanted}"`, pageSize: "5" });
  const data = await fetchJSON<any>(`${BASE_URL}?${params}`);
  expectReply(Array.isArray(data?.results));

  const key = wanted.toLowerCase();
  // `pid` also matches records that only mention the DOI among other identifiers
  const carrying = data.results.filter((r: any) =>
    doisOf(r.pids).concat((r.instances ?? []).flatMap((i: any) => doisOf(i.pids))).some(d => d.toLowerCase() === key));
  // Notes on a work ("other") can carry its DOI too
  const record = carrying.find((r: any) => r.type !== "other") ?? carrying[0];
  const paper = record && mapRecord(record, wanted);
  const results = paper ? [paper] : [];
  return { source: "OpenAIRE", results, totalCount: results.length, searchTimeMs: Date.now() - start };
}

export function parseOpenAIREResults(data: any): PaperResult[] {
  return (data?.results ?? []).map((r: any) => mapRecord(r)).filter((p: PaperResult | null) => p !== null) as PaperResult[];
}

function doisOf(pids: any): string[] {
  return (pids ?? []).filter((p: any) => p?.scheme === "doi" && p.value).map((p: any) => String(p.value));
}

/** A copy taken from an index often lists the DOI only as an alternative identifier. */
function instanceDois(instance: any): string[] {
  const own = doisOf(instance.pids);
  return (own.length > 0 ? own : doisOf(instance.alternateIdentifiers)).map(d => d.toLowerCase());
}

function distinctDois(record: any): string[] {
  const all: string[] = [];
  for (const get of [(i: any) => doisOf(i.pids), (i: any) => doisOf(i.alternateIdentifiers)]) {
    all.push(...(record.instances ?? []).flatMap(get));
    if (all.length > 0) break;
  }
  if (all.length === 0) all.push(...doisOf(record.pids));
  return [...new Map(all.map(d => [d.toLowerCase(), d])).values()];
}

const plainText = (text: unknown): string =>
  String(text ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const yearOf = (date: unknown): number => {
  const year = Number(String(date ?? "").slice(0, 4));
  // Placeholder dates such as 9999-01-01 occur
  return year > 1000 && year <= new Date().getFullYear() + 1 ? year : 0;
};

function mapRecord(record: any, requestedDoi?: string): PaperResult | null {
  const title = plainText(record?.mainTitle).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  if (!title) return null;
  const instances: any[] = record.instances ?? [];

  // Which version is this result: the DOI asked for, the only one, or the only reviewed one
  const dois = distinctDois(record);
  const reviewed = dois.filter(d => instances.some(i =>
    i.refereed === "peerReviewed" && instanceDois(i).includes(d.toLowerCase())));
  const doi = requestedDoi ?? (dois.length === 1 ? dois[0] : reviewed.length === 1 ? reviewed[0] : undefined);
  const carrying = doi ? instances.filter(i => instanceDois(i).includes(doi.toLowerCase())) : [];
  const chosen = carrying.length > 0 ? carrying : instances;
  const severalVersions = dois.length > 1;
  // The record gives the venue and pages of one version only, and its title is one for all: a statement
  // printed in several journals, or a classic reprinted elsewhere. Of which one, only the host tells,
  // or the review when a single version had it.
  const named = normalizeTitle(record.container?.name ?? "");
  const same = (d: string) => d.toLowerCase() === doi?.toLowerCase();
  const otherVenue = severalVersions && !(reviewed.length === 1 && reviewed.every(same))
    && !(named && carrying.some(i => normalizeTitle(i.hostedBy?.value ?? "") === named));
  const conflicting = severalVersions && (!doi || (otherVenue && !reviewed.every(same)));

  const types = new Set<string>(chosen.map(i => i.type).filter(Boolean));
  const has = (list: string[]) => list.some(t => types.has(t));
  const container = otherVenue ? {} : record.container ?? {};
  const venue = plainText(container.name);
  const issn: string | undefined = container.issnPrinted ?? container.issnOnline ?? undefined;
  const itemType = zoteroType(record.type, types, {
    inSerial: !!(venue || issn),
    issn: !!issn,
    venue,
    preprintDoi: !!doi && PREPRINT_DOI.test(doi),
    reviewed: chosen.some(i => i.refereed === "peerReviewed"),
  });

  const dates = chosen.map(i => ({ year: yearOf(i.publicationDate), reviewed: i.refereed === "peerReviewed" }))
    .filter(d => d.year > 0);
  const ownYear = (dates.find(d => d.reviewed) ?? dates[0])?.year ?? 0;
  const recordYear = yearOf(record.publicationDate);
  const year = severalVersions && doi ? ownYear || recordYear : recordYear || ownYear;
  const altYears = [...new Set(dates.map(d => d.year))].filter(y => y !== year);

  const inContainer = ["journalArticle", "conferencePaper", "bookSection", "newspaperArticle"].includes(itemType);
  const pages = [container.sp, container.ep].filter(Boolean).join("-");
  // An article number stands in both places in some records
  const pageRange = container.sp && container.sp === container.ep ? String(container.sp) : pages;

  const host: string | undefined = chosen.map(i => i.hostedBy?.value).find(v => v && !/unknown/i.test(v));
  // The awarding university is not the repository that holds a copy of the thesis
  const publisher: string | undefined = itemType === "journalArticle" ? undefined
    : plainText(record.publisher) || (["dataset", "preprint", "computerProgram"].includes(itemType) ? host : undefined);

  const pmid = chosen.flatMap(i => i.pids ?? []).find((p: any) => p.scheme === "pmid")?.value;
  // With several DOIs and none chosen, a DOI address would choose one after all
  const url: string | undefined = doi ? undefined
    : chosen.flatMap(i => i.urls ?? []).find(u => !severalVersions || !/\bdoi\.org\//i.test(u));
  const description = (record.descriptions ?? []).find((d: unknown) => d);

  return {
    id: `openaire:${record.id}`,
    title,
    authors: mapAuthors(record.authors),
    year,
    altYears: altYears.length > 0 ? altYears : undefined,
    // As with CrossRef, a journal article has no itemType, only the type the source states
    itemType: itemType === "journalArticle" ? undefined : itemType,
    statedType: ["journalArticle", "conferencePaper", "preprint"].includes(itemType) ? itemType : undefined,
    thesisType: itemType === "thesis" ? THESIS_TYPES.slice(0, 3).find(t => types.has(t)) : undefined,
    journal: inContainer ? venue : "",
    issn: inContainer ? issn : undefined,
    volume: inContainer ? container.vol ?? undefined : undefined,
    issue: inContainer ? container.iss ?? undefined : undefined,
    pages: inContainer ? pageRange || undefined : undefined,
    publisher,
    // Several versions: which one the number belongs to is not said
    version: !severalVersions && record.version && ["dataset", "computerProgram"].includes(itemType)
      ? String(record.version) : undefined,
    programmingLanguage: itemType === "computerProgram" ? record.programmingLanguage ?? undefined : undefined,
    doi,
    pmid: pmid ? String(pmid) : undefined,
    url,
    abstract: cleanAbstract(description) || undefined,
    citationCount: record.indicators?.citationImpact?.citationCount ?? undefined,
    isOpenAccess: chosen.some(i => i.accessRight?.label === "OPEN"),
    conflicting: conflicting || undefined,
    sources: ["OpenAIRE"],
  };
}

/** What is not clear is a "document", never an article by default. */
function zoteroType(
  recordType: string,
  types: Set<string>,
  found: { inSerial: boolean; issn: boolean; venue: string; preprintDoi: boolean; reviewed: boolean },
): string {
  if (recordType === "dataset") return "dataset";
  if (recordType === "software") return "computerProgram";
  const has = (list: string[]) => list.some(t => types.has(t));
  const article = has(ARTICLE_TYPES);
  if (has(THESIS_TYPES)) return "thesis";
  if (types.has("Conference object")) return "conferencePaper";
  if (types.has("Part of book or chapter of book")) return types.has("Book") ? "document" : "bookSection";
  if (types.has("Book")) return article && found.issn ? "journalArticle" : "book";
  if (has(REPORT_TYPES)) return article && found.reviewed && found.issn ? "journalArticle" : "report";
  if (types.has("Preprint")) {
    return article && found.reviewed && found.inSerial && !PREPRINT_VENUE.test(found.venue)
      ? "journalArticle" : "preprint";
  }
  if (article) {
    if (PREPRINT_VENUE.test(found.venue) || (!found.inSerial && found.preprintDoi)) return "preprint";
    return found.inSerial ? "journalArticle" : "document";
  }
  if (types.has("Contribution for newspaper or weekly magazine")) return "newspaperArticle";
  if (types.has("Lecture")) return "presentation";
  if (types.has("Patent")) return "patent";
  return found.preprintDoi && !found.inSerial ? "preprint" : "document";
}

function mapAuthors(list: any[] | null | undefined): Author[] {
  return [...(list ?? [])]
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((a): Author => {
      const orcid = a.pid?.id?.scheme === "orcid" ? a.pid.id.value : undefined;
      const firstName = String(a.name ?? "").trim();
      const lastName = String(a.surname ?? "").trim();
      if (firstName && lastName) return { name: `${lastName}, ${firstName}`, firstName, lastName, orcid };
      // Only a string: the bridge reads the parts or a corporate name out of it
      // Also without a role or a DBLP number after the name ("Peng Wang 0019")
      return { name: String(a.fullName ?? "").replace(/\s*(?:\((?:author|auteur|editor)\)|\d{4})\s*$/i, "").trim(), orcid };
    })
    .filter(a => a.name !== "");
}
