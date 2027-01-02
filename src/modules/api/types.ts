import type { DocumentContext } from "../contracts";
import type { CancelSignal } from "./base-client";

export interface Author {
  name: string;
  // Structured name parts — populated by APIs that provide them (PubMed, Europe PMC,
  // CrossRef, local Zotero). When present, zotero-bridge bypasses parseAuthorName so
  // we never mis-split "Smith JA" as firstName=Smith, lastName=JA, or stick a bogus
  // comma into "Human Mortality Database".
  lastName?: string;
  firstName?: string;
  isCorporate?: boolean;   // true → single-field creator (fieldMode: 1)
  creatorType?: string;    // Zotero creator type; default "author"
  orcid?: string;
  affiliation?: string;
}

export interface PaperResult {
  id: string;                   // Internal unique ID (source:sourceId)
  title: string;
  authors: Author[];
  year: number;
  /** Other years the same record carries (online, issued), so none reads as wrong. */
  altYears?: number[];
  /** `year` is the first publication of the work, not the year of an edition. */
  yearOfWork?: boolean;
  journal?: string;
  journalAbbreviation?: string;
  issn?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;           // Book publisher
  number?: string;              // Report number
  place?: string;               // Publication place (city)
  conference?: string;          // Conference name of a proceedings paper
  thesisType?: string;          // "Doctoral thesis", "Master thesis", ...
  version?: string;             // Version of a dataset or program
  programmingLanguage?: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;               // With its prefix: "PMC123456"
  openalexId?: string;
  /** The records merged into this one may be of different works: nothing is ticked for the user */
  conflicting?: boolean;
  /** Why the record must be checked before it is cited: nothing is ticked for the user */
  unverified?: string;
  /** The title in the library, for display only; `title` can come from another record */
  shownTitle?: string;
  isbn?: string;
  abstract?: string;
  citationCount?: number;
  /** A case its court marks as important: ranked higher, not a number of citations */
  keyCase?: boolean;
  isOpenAccess: boolean;
  pdfUrl?: string;
  sources: string[];            // Which APIs returned this paper
  relevanceScore?: number;

  // Legal document fields (optional)
  itemType?: string;            // Zotero item type override: "case", "statute", etc.
  /** The type the source names, for updaters only: saving and matching use itemType. */
  statedType?: string;
  caseNumber?: string;          // Application/case number (ECHR, CJEU)
  court?: string;               // Court name
  celex?: string;               // CELEX number (EUR-Lex)
  ecli?: string;                // European Case Law Identifier
  url?: string;                 // Direct URL to the document

  // Item read from a web page by Zotero's translators, in translator JSON.
  // When present the bridge saves this record as is, so fields PaperResult
  // has no slot for (website title, access date, language) survive.
  zoteroJSON?: Record<string, any>;
}

export interface SearchOptions {
  query: string;
  maxResults?: number;          // Default 20
  yearFrom?: number;
  yearTo?: number;
  openAccessOnly?: boolean;
  sources?: string[];           // Which sources to search (default: all)
  prioritizedItemIds?: Set<number>; // Local Zotero item IDs to keep first
  documentContext?: DocumentContext; // Works cited in the active document; replaces the ids above
  signal?: CancelSignal;        // Aborted when nobody waits for the search any more
  fields?: AdvancedFields;      // Advanced search; `query` then holds only the free text
}

/** Document kinds the advanced search can restrict to */
export type AdvancedItemType = "article" | "book" | "chapter" | "thesis" | "legal";

/** Fielded constraints from the advanced search panel */
export interface AdvancedFields {
  text?: string;                // Free text alone (set by the orchestrator)
  title?: string;
  author?: string;
  identifier?: string;          // DOI, ISBN or OpenAlex work ID
  itemType?: AdvancedItemType;
}

export interface SearchResponse {
  source: string;
  results: PaperResult[];
  totalCount: number;
  searchTimeMs: number;
  /** A caveat shown next to the results, e.g. a record built from the link alone */
  notice?: string;
}

export type QueryType = "DOI" | "PMID" | "ISBN" | "OPENALEX_ID" | "URL" | "KEYWORD";
