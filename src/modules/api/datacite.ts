/**
 * DataCite REST API: the DOIs of datasets, software, theses, reports and
 * repository copies, which CrossRef does not hold.
 * https://support.datacite.org/docs/api
 * Only for a DOI: its text search takes 14 s and more.
 * Metadata is CC0. Unidentified clients: 500 requests in 5 minutes.
 */
import { expectReply } from "../utils/reply";
import { fetchJSON } from "./base-client";
import { cleanAbstract } from "../../utils/abstract-text";
import type { PaperResult, SearchResponse, Author } from "./types";

const BASE_URL = "https://api.datacite.org/dois";
const DOI_RE = /^10\.\d{4,}\/\S+$/;
const DOI_PREFIX_RE = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i;

const GENERAL_TYPES: Record<string, string> = {
  Dataset: "dataset",
  Software: "computerProgram",
  Preprint: "preprint",
  Report: "report",
  Dissertation: "thesis",
  JournalArticle: "journalArticle",
  DataPaper: "journalArticle",
  ConferencePaper: "conferencePaper",
  Book: "book",
  BookChapter: "bookSection",
};

const bareDOI = (query: string) => query.trim().replace(DOI_PREFIX_RE, "");

const empty = (start: number): SearchResponse =>
  ({ source: "DataCite", results: [], totalCount: 0, searchTimeMs: Date.now() - start });

/** The record of one DOI; empty when it is not registered with DataCite. */
export async function lookupDataCiteDoi(doi: string): Promise<SearchResponse> {
  const start = Date.now();
  const wanted = bareDOI(doi);
  if (!DOI_RE.test(wanted)) return empty(start);
  try {
    const data = await fetchJSON<any>(`${BASE_URL}/${encodeURIComponent(wanted)}`);
    expectReply(data?.data?.attributes);
    const results = parseDataCiteResults({ data: [data.data] });
    return { source: "DataCite", results, totalCount: results.length, searchTimeMs: Date.now() - start };
  } catch (e: any) {
    if (/HTTP 404\b|status code 404\b/.test(String(e?.message ?? e))) return empty(start);
    throw e;
  }
}

export function parseDataCiteResults(data: any): PaperResult[] {
  return (data?.data ?? []).map((d: any) => mapRecord(d?.attributes)).filter(Boolean) as PaperResult[];
}

function zoteroType(types: any): string {
  const general: string = types?.resourceTypeGeneral ?? "";
  // "Text" and "Other" say little; depositors write the kind in their own words
  const own = String(types?.resourceType ?? "");
  if (GENERAL_TYPES[general]) return GENERAL_TYPES[general];
  if (/thesis|dissertation/i.test(own)) return "thesis";
  if (/preprint/i.test(own)) return "preprint";
  if (/report|working paper/i.test(own)) return "report";
  if (/conference/i.test(own)) return "conferencePaper";
  if (/chapter/i.test(own)) return "bookSection";
  if (/^(journal ?article|journal contribution)$/i.test(own)) return "journalArticle";
  return "document";
}

function mapRecord(a: any): PaperResult | null {
  const titles: any[] = a?.titles ?? [];
  const main = titles.find(t => !t.titleType) ?? titles[0];
  const title = String(main?.title ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  if (!title || !a.doi) return null;

  let itemType = zoteroType(a.types);
  const container = a.container ?? {};
  const venue: string = container.title ?? "";
  const issn: string | undefined = container.identifierType === "ISSN" ? container.identifier : undefined;
  // An "article" in no journal is most often a deposited manuscript of unknown standing
  if (itemType === "journalArticle" && !venue) itemType = "document";

  const inContainer = ["journalArticle", "conferencePaper", "bookSection"].includes(itemType);
  const publisher = typeof a.publisher === "string" ? a.publisher : a.publisher?.name;
  const level = String(a.types?.resourceType ?? "").match(/doctor|ph\.?d|master|bachelor/i)?.[0].toLowerCase();
  const year = Number(a.publicationYear) || 0;

  return {
    id: `datacite:${a.doi}`,
    title,
    authors: mapCreators(a.creators),
    year,
    itemType: itemType === "journalArticle" ? undefined : itemType,
    statedType: ["journalArticle", "conferencePaper", "preprint"].includes(itemType) ? itemType : undefined,
    thesisType: itemType !== "thesis" || !level ? undefined
      : level === "master" ? "Master thesis" : level === "bachelor" ? "Bachelor thesis" : "Doctoral thesis",
    journal: inContainer ? venue : "",
    issn: inContainer ? issn : undefined,
    volume: inContainer ? container.volume ?? undefined : undefined,
    issue: inContainer ? container.issue ?? undefined : undefined,
    pages: inContainer ? [container.firstPage, container.lastPage].filter(Boolean).join("-") || undefined : undefined,
    publisher: itemType === "journalArticle" ? undefined : publisher || undefined,
    version: a.version && ["dataset", "computerProgram"].includes(itemType) ? String(a.version) : undefined,
    doi: a.doi,
    abstract: cleanAbstract((a.descriptions ?? []).find((d: any) => d.descriptionType === "Abstract")?.description) || undefined,
    citationCount: a.citationCount || undefined,
    isOpenAccess: (a.rightsList ?? []).some((r: any) =>
      /openAccess|open access|creativecommons\.org|^cc[- ]?(by|0)/i.test(`${r.rightsUri ?? ""} ${r.rights ?? ""}`)
      || /^cc/i.test(r.rightsIdentifier ?? "")),
    sources: ["DataCite"],
  };
}

function mapCreators(list: any[] | undefined): Author[] {
  return (list ?? []).map((c): Author => {
    const orcid = c.nameIdentifiers?.find((n: any) => /orcid/i.test(n.nameIdentifierScheme ?? ""))?.nameIdentifier
      ?.replace(/^https?:\/\/orcid\.org\//, "");
    const firstName = String(c.givenName ?? "").trim();
    const lastName = String(c.familyName ?? "").trim();
    if (firstName && lastName) return { name: `${lastName}, ${firstName}`, firstName, lastName, orcid };
    const name = String(c.name ?? "").trim();
    return c.nameType === "Organizational" ? { name, lastName: name, isCorporate: true } : { name, orcid };
  }).filter(a => a.name !== "");
}
