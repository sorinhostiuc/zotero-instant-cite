/** Shapes shared by the document context, the identifier extractor and the multiple search. */
import type { PaperResult } from "./api/types";

/** none: no document (search opened from Zotero); unavailable: the editor did not give its citations */
export type ContextStatus = "none" | "loading" | "ready" | "unavailable";

/** One work cited by the citation fields of the active document. The displayed bibliography is not a source. */
export interface CitedWork {
  /** The library item Zotero links the citation to; null for a reference that only the document holds */
  itemId: number | null;
  /** Citations (fields) that name the work, the one being edited left out */
  count: number;
  /** Position in the document of the last of them */
  lastIndex: number;
  title: string;
  year?: number;
  authors?: Array<{ name: string; lastName?: string }>;
  doi?: string;
  pmid?: string;
  isbn?: string;
  /** The citation item as the document holds it, for citing a work that is in no library */
  citationItem?: Record<string, any>;
}

export interface DocumentContext {
  readonly status: ContextStatus;
  readonly works: readonly CitedWork[];
  /** Library items among `works` */
  readonly itemIds: ReadonlySet<number>;
  /** The cited work a result stands for: by library item, else by DOI, PMID or ISBN and title */
  find(paper: PaperResult): CitedWork | undefined;
}

/** URL: a web page that is itself the thing cited */
export type IdentifierKind = "DOI" | "PMID" | "PMCID" | "ISBN" | "URL";

export interface ExtractedId {
  kind: IdentifierKind;
  /** Normalized; for a DOI the most likely reading */
  value: string;
  /** As written, and where */
  raw: string;
  start: number;
  end: number;
  /** Other readings of the same text, most likely first; the metadata services decide */
  alternatives?: string[];
}

export interface Extraction {
  /** Unique, in the order of the text */
  ids: ExtractedId[];
  /** Repeated identifiers left out */
  duplicates: number;
  /** Lines or paragraphs that look like a reference and carry no identifier */
  loose: string[];
  /** Links alone on a line under a reference that has its identifier: taken for its link, and the user is told */
  unused?: string[];
}

/** library, online: exact and verified. ambiguous: the user must choose. missing: no service knows it. failed: a service did not answer */
export type BulkState = "waiting" | "searching" | "library" | "online" | "ambiguous" | "missing" | "failed" | "cancelled";

export interface BulkEntry {
  /** Stable within a run */
  key: string;
  id?: ExtractedId;
  /** The text of a reference without identifier */
  text?: string;
  state: BulkState;
  paper?: PaperResult;
  candidates?: PaperResult[];
  error?: string;
}

export interface BulkRun {
  readonly entries: readonly BulkEntry[];
  readonly duplicates: number;
  /** Resolves when no entry is waiting or searching; never rejects */
  readonly done: Promise<void>;
  cancel(): void;
  /** Asks again for the entries that failed or were cancelled, or only for these keys */
  retry(keys?: string[]): void;
}
