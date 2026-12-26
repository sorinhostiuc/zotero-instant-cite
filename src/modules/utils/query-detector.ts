import type { QueryType } from "../api/types";
import { safeDecode, trimDoiTail } from "./doi";

interface QueryDetection {
  type: QueryType;
  value: string;
  /** Set when the text is shaped like an identifier but is not a valid one */
  invalid?: "DOI" | "PMID" | "ISBN";
}

export function detectQueryType(raw: string): QueryDetection {
  const query = raw.trim();

  const doi = readDoi(query);
  if (doi !== null) {
    if (/^10\.\d{4,}\/\S+$/.test(doi)) return { type: "DOI", value: doi };
    // Only a single token shaped like a DOI can be a wrong one; other text is
    // a search (or a short link) even when it begins with "doi"
    if (/^10\.[^\s\/]*\/\S*$/.test(doi)) return { type: "KEYWORD", value: query, invalid: "DOI" };
  }

  // Web link: the page is read for its identifiers or translated by Zotero.
  // Checked after the DOI so doi.org links keep the direct DOI lookup.
  if (/^(?:https?:\/\/|www\.)[^\s]+$/i.test(query)) {
    return { type: "URL", value: /^www\./i.test(query) ? "https://" + query : query };
  }

  // ISBN-10/13, with or without hyphens and an "ISBN" label. The checksum
  // keeps other 10/13 digit numbers (phone numbers, case numbers) out.
  // Punctuation picked up with a copied identifier
  const bare = query.replace(/[\s.,;]+$/, "");

  const isbn = normalizeISBN(bare);
  if (isbn) {
    return { type: "ISBN", value: isbn };
  }
  const number = bare.replace(/[\u2010-\u2015\u2212]/g, "-")
    .match(/^isbn(?:-1[03])?\s*:?\s*([\d\s-]+[\dXx])$/i)?.[1].replace(/[\s-]/g, "");
  if (number?.length === 10 || number?.length === 13) {
    return { type: "KEYWORD", value: query, invalid: "ISBN" };
  }

  const labelled = bare.match(/^pmid(?:\s*:\s*|\s*(?=\d))(\d+)$/i);
  if (labelled) {
    const id = labelled[1].replace(/^0+/, "");
    return /^\d{1,9}$/.test(id)
      ? { type: "PMID", value: id }
      : { type: "KEYWORD", value: query, invalid: "PMID" };
  }

  // PMID: 6-9 digit number (real PMIDs are currently 6-8 digits)
  if (/^\d{6,9}$/.test(bare) && Number(bare) > 0) {
    return { type: "PMID", value: bare.replace(/^0+/, "") };
  }

  // OpenAlex ID: W followed by digits
  if (/^W\d{5,}$/i.test(query)) {
    return { type: "OPENALEX_ID", value: query };
  }

  return { type: "KEYWORD", value: query };
}

/**
 * The DOI a text stands for, without the wrapping a copy brings along; null
 * when the text is not meant as a DOI at all. The caller checks the result.
 */
function readDoi(query: string): string | null {
  const unwrapped = query.replace(/^[<(\["'\s]+/, "");
  const prefix = /^(?:(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\/|doi\s*:\s*|doi\s+(?=10\.|https?:))/i;
  let rest = unwrapped;
  while (prefix.test(rest)) rest = rest.replace(prefix, "");
  const labelled = rest !== unwrapped;
  if (!labelled && !/^10\.\d{4,}(?:\/|%2F|$)/i.test(rest)) return null;
  const doi = trimDoiTail(
    safeDecode(rest).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
  );
  // Words that merely start like a DOI ("10.5555 cases") stay a text search
  if (!labelled && /\s/.test(doi)) return null;
  return doi;
}

/** Return the bare ISBN (digits, trailing X) when `raw` is a valid ISBN-10 or ISBN-13. */
export function normalizeISBN(raw: string): string | null {
  // Typeset copies carry dashes that are not the ASCII hyphen
  const stripped = raw.trim().replace(/[\u2010-\u2015\u2212]/g, "-").replace(/^isbn(?:-1[03])?\s*:?\s*/i, "");
  if (!/^[\d\s-]+[\dXx]$/.test(stripped)) return null;
  const isbn = stripped.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{9}[\dX]$/.test(isbn)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const d = isbn[i] === "X" ? 10 : Number(isbn[i]);
      sum += d * (10 - i);
    }
    return sum % 11 === 0 ? isbn : null;
  }
  if (/^97[89]\d{10}$/.test(isbn)) {
    let sum = 0;
    for (let i = 0; i < 13; i++) sum += Number(isbn[i]) * (i % 2 === 0 ? 1 : 3);
    return sum % 10 === 0 ? isbn : null;
  }
  return null;
}
