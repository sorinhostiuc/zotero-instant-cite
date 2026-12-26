import { fetchJSON, fetchXML } from "./base-client";
import { reconstructAbstract } from "./openalex";
import { getOpenAlexApiKey } from "../preferences";
import { refusalMessage, SourceAccess } from "../source-consent";
import type { PaperResult } from "./types";
import { cleanAbstract } from "../../utils/abstract-text";

export { cleanAbstract };

const PUBMED_EFETCH = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi";
const OPENALEX_WORKS = "https://api.openalex.org/works";
const EUROPEPMC_SEARCH = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
const CROSSREF_WORKS = "https://api.crossref.org/works";
const S2_PAPER = "https://api.semanticscholar.org/graph/v1/paper";
const MAILTO = "sorin.hostiuc@umfcd.ro";
const ABSTRACT_TIMEOUT_MS = 10000;

type Fetcher = (paper: PaperResult) => Promise<string | undefined>;

/** One lookup per paper id, so repeated clicks reuse the first answer. */
const cache = new Map<string, Promise<string | undefined>>();

/** True when the card has something an abstract can be looked up by. */
export function canFetchAbstract(paper: PaperResult): boolean {
  return Boolean(paper.abstract || paper.doi || paper.pmid || paper.openalexId);
}

/**
 * Abstract for a result, fetched only when the user asks for it. The record's
 * own abstract wins; otherwise the sources are tried one after another and the
 * first non-empty answer is kept on the paper, so saving it carries the text.
 */
export function fetchAbstract(paper: PaperResult, access = new SourceAccess()): Promise<string | undefined> {
  // Each source cleans its text as it hands it over: nothing is cleaned twice.
  const own = paper.abstract?.trim();
  if (own) return Promise.resolve(paper.abstract = own);
  const cached = cache.get(paper.id);
  if (cached) {
    return cached.then(text => {
      if (text && !paper.abstract) paper.abstract = text;
      return text;
    });
  }
  const pending = lookupAbstract(paper, access).then(text => {
    if (text) paper.abstract = text;
    else cache.delete(paper.id); // a later click may find it once a source recovers
    return text;
  });
  cache.set(paper.id, pending);
  return pending;
}

export function clearAbstractCache(): void {
  cache.clear();
}

const FETCHERS: Array<{ source: string; applies: (p: PaperResult) => unknown; run: Fetcher }> = [
  { source: "PubMed", applies: p => p.pmid, run: fromPubMed },
  { source: "OpenAlex", applies: p => p.openalexId || p.doi, run: fromOpenAlex },
  { source: "EuropePMC", applies: p => p.doi || p.pmid, run: fromEuropePMC },
  { source: "CrossRef", applies: p => p.doi, run: fromCrossRef },
  { source: "SemanticScholar", applies: p => p.doi, run: fromSemanticScholar },
];

/** The sources with a switch of their own that could hold this abstract but may not be asked. */
function offSources(paper: PaperResult, access: SourceAccess): string[] {
  return FETCHERS.filter(f => f.source !== "SemanticScholar" && f.applies(paper) && !access.allows(f.source))
    .map(f => f.source);
}

/** What to show when no abstract came back. */
export function noAbstractMessage(paper: PaperResult, access: SourceAccess): string {
  const off = offSources(paper, access);
  if (off.length === 0) return "No abstract found for this reference.";
  return FETCHERS.some(f => f.applies(paper) && access.allows(f.source))
    ? `No abstract found in the selected sources (switched off: ${off.join(", ")}).`
    : `No abstract fetched: ${refusalMessage(off)}.`;
}

async function lookupAbstract(paper: PaperResult, access: SourceAccess): Promise<string | undefined> {
  const applicable = FETCHERS.filter(f => f.applies(paper));
  if (!applicable.some(f => access.allows(f.source))) {
    access.require("Fetching this abstract",
      offSources(paper, access).map(source => ({ source, why: "look for the abstract" })));
  }
  const fetchers = applicable.filter(f => access.allows(f.source)).map(f => f.run);
  for (const fetcher of fetchers) {
    try {
      const text = (await fetcher(paper))?.trim();
      if (text) return text;
    } catch (e) {
      if (typeof Zotero !== "undefined") Zotero.log("[InstantCite] Abstract lookup failed: " + e);
    }
  }
  return undefined;
}

async function fromPubMed(paper: PaperResult): Promise<string | undefined> {
  if (!paper.pmid) return undefined;
  const url = `${PUBMED_EFETCH}?db=pubmed&id=${encodeURIComponent(paper.pmid)}&rettype=abstract&retmode=xml`;
  const xml = await fetchXML(url, ABSTRACT_TIMEOUT_MS);
  let text = "";
  for (const part of Array.from(xml.querySelectorAll("Abstract AbstractText"))) {
    const label = part.getAttribute("Label");
    // The XML parser has read the markup: what is left is text.
    text += (label ? `${label}: ` : "") + (part.textContent ?? "").replace(/\s+/g, " ").trim() + "\n";
  }
  return text;
}

async function fromOpenAlex(paper: PaperResult): Promise<string | undefined> {
  const id = paper.openalexId?.replace(/^https?:\/\/openalex\.org\//i, "")
    || (paper.doi ? `doi:${doiPath(paper.doi)}` : "");
  if (!id) return undefined;
  const params = new URLSearchParams({ select: "abstract_inverted_index" });
  const key = getOpenAlexApiKey();
  if (key) params.set("api_key", key);
  const work = await fetchJSON<any>(`${OPENALEX_WORKS}/${id}?${params}`, ABSTRACT_TIMEOUT_MS);
  return work?.abstract_inverted_index ? reconstructAbstract(work.abstract_inverted_index) : undefined;
}

async function fromEuropePMC(paper: PaperResult): Promise<string | undefined> {
  const query = paper.doi ? `DOI:"${paper.doi}"` : paper.pmid ? `EXT_ID:${paper.pmid} AND SRC:MED` : "";
  if (!query) return undefined;
  const params = new URLSearchParams({ query, resultType: "core", format: "json", pageSize: "1" });
  const data = await fetchJSON<any>(`${EUROPEPMC_SEARCH}?${params}`, ABSTRACT_TIMEOUT_MS);
  return cleanAbstract(data?.resultList?.result?.[0]?.abstractText);
}

async function fromCrossRef(paper: PaperResult): Promise<string | undefined> {
  if (!paper.doi) return undefined;
  const url = `${CROSSREF_WORKS}/${doiPath(paper.doi)}?mailto=${encodeURIComponent(MAILTO)}`;
  const data = await fetchJSON<any>(url, ABSTRACT_TIMEOUT_MS);
  // JATS abstracts often open with a bare "Abstract" heading
  return cleanAbstract(data?.message?.abstract?.replace(/<jats:title>\s*Abstract\s*<\/jats:title>/i, ""));
}

async function fromSemanticScholar(paper: PaperResult): Promise<string | undefined> {
  if (!paper.doi) return undefined;
  const url = `${S2_PAPER}/DOI:${doiPath(paper.doi)}?fields=abstract`;
  const data = await fetchJSON<any>(url, ABSTRACT_TIMEOUT_MS);
  return cleanAbstract(data?.abstract);
}

/** DOI as a URL path: each segment escaped, the slashes kept. */
function doiPath(doi: string): string {
  return doi.split("/").map(encodeURIComponent).join("/");
}
