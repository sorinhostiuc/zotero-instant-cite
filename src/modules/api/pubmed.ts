import { expectReply } from "../utils/reply";
import { expandPages } from "../utils/match";
import { fetchJSON, fetchXML } from "./base-client";
import { buildFieldedQuery, hasFieldedTerms } from "../utils/advanced-search";
import type { PaperResult, SearchOptions, SearchResponse, Author } from "./types";

const ESEARCH_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi";
const EFETCH_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi";

export async function searchPubMed(options: SearchOptions): Promise<SearchResponse> {
  const start = Date.now();
  const maxResults = Math.min(options.maxResults ?? 20, 100); // PubMed efetch gets slow with large XML

  // Step 1: ESearch to get PMIDs.
  // For DOI queries, anchor with the [doi] field tag — without it, esearch
  // does broad match and returns articles that share topical words with the DOI's
  // subject area instead of the article that actually carries that DOI.
  const trimmed = options.query.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  const isDOI = /^10\.\d{4,}\/\S+$/.test(trimmed);
  let term = isDOI ? `${trimmed}[doi]`
    : hasFieldedTerms(options) ? buildFieldedQuery(options.fields!, { title: w => `${w}[ti]`, author: w => `${w}[au]` })
    : options.query;
  if (options.yearFrom || options.yearTo) {
    const from = options.yearFrom ?? 1900;
    const to = options.yearTo ?? new Date().getFullYear();
    term += ` AND ${from}:${to}[dp]`;
  }

  const searchUrl = `${ESEARCH_URL}?db=pubmed&term=${encodeURIComponent(term)}&retmax=${maxResults}&retmode=json`;
  const searchData = await fetchJSON<any>(searchUrl);
  expectReply(searchData?.esearchresult);
  const pmids: string[] = searchData?.esearchresult?.idlist ?? [];
  const totalCount = parseInt(searchData?.esearchresult?.count ?? "0", 10);

  if (pmids.length === 0) {
    return { source: "PubMed", results: [], totalCount: 0, searchTimeMs: Date.now() - start };
  }

  // Step 2: EFetch to get full metadata (batched)
  const fetchUrl = `${EFETCH_URL}?db=pubmed&id=${pmids.join(",")}&rettype=xml&retmode=xml`;
  const xmlDoc = await fetchXML(fetchUrl);
  const results = parsePubMedXMLDoc(xmlDoc);

  return {
    source: "PubMed",
    results,
    totalCount,
    searchTimeMs: Date.now() - start,
  };
}

/** Parse from XML string (for testing) */
export function parsePubMedArticles(xmlString: string): PaperResult[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, "text/xml");
  return parsePubMedXMLDoc(doc);
}

/** Parse from XML Document */
function parsePubMedXMLDoc(doc: Document): PaperResult[] {
  const articles = doc.querySelectorAll("PubmedArticle");
  const results: PaperResult[] = [];

  for (const article of articles) {
    const pmid = article.querySelector("PMID")?.textContent ?? "";
    const title = article.querySelector("ArticleTitle")?.textContent ?? "";

    const authors = readAuthors(article.querySelectorAll("AuthorList Author"));

    // Year
    // MedlineDate is free text: the year is not always first ("Winter 2000")
    const yearStr =
      article.querySelector("PubDate Year")?.textContent ??
      article.querySelector("PubDate MedlineDate")?.textContent?.match(/\b(?:1[5-9]|20)\d\d\b/)?.[0] ??
      "0";
    const year = parseInt(yearStr, 10);
    const online = parseInt(article.querySelector("ArticleDate Year")?.textContent ?? "", 10);
    const altYears = online && online !== year ? [online] : undefined;

    // Journal
    const journal = article.querySelector("Journal Title")?.textContent ??
      article.querySelector("ISOAbbreviation")?.textContent ?? "";
    const journalAbbreviation = article.querySelector("ISOAbbreviation")?.textContent ?? undefined;
    const issn = article.querySelector("Journal ISSN")?.textContent ?? undefined;

    // Volume, issue, pages
    const journalIssue = article.querySelector("JournalIssue");
    const volume = journalIssue?.querySelector("Volume")?.textContent || undefined;
    const issue = journalIssue?.querySelector("Issue")?.textContent || undefined;
    // MedlinePgn abbreviates ("1023-30"); several ranges exist only there.
    const medline = article.querySelector("Pagination MedlinePgn")?.textContent ?? "";
    const startPage = article.querySelector("Pagination StartPage")?.textContent ?? "";
    const endPage = article.querySelector("Pagination EndPage")?.textContent ?? "";
    const pages = expandPages(startPage && endPage && !medline.includes(",")
      ? `${startPage}-${endPage}` : medline) || undefined;

    // DOI
    // Only the article's own ids: each cited reference carries an ArticleIdList too.
    const idNodes = article.querySelectorAll("PubmedData > ArticleIdList > ArticleId");
    let doi: string | undefined;
    for (const idNode of idNodes) {
      if (idNode.getAttribute("IdType") === "doi") {
        doi = idNode.textContent ?? undefined;
      }
    }

    const abstract = readAbstract(article);

    results.push({
      id: `pubmed:${pmid}`,
      title,
      authors,
      year,
      altYears,
      journal,
      journalAbbreviation,
      issn,
      volume,
      issue,
      pages,
      doi,
      pmid,
      abstract,
      statedType: "journalArticle",
      isOpenAccess: false, // PubMed doesn't directly provide OA status
      sources: ["PubMed"],
    });
  }

  // Books and book chapters (StatPearls, NCBI Bookshelf) come in their own element.
  for (const book of doc.querySelectorAll("PubmedBookArticle > BookDocument")) {
    results.push(parseBookDocument(book));
  }

  return results;
}

function parseBookDocument(node: Element): PaperResult {
  const text = (selector: string) => node.querySelector(selector)?.textContent ?? "";
  const pmid = text(":scope > PMID");
  const bookTitle = text("Book > BookTitle");
  const chapter = text(":scope > ArticleTitle");
  const accession = text('ArticleIdList > ArticleId[IdType="bookaccession"]');
  const publisher = text("Book > Publisher > PublisherName") || undefined;
  return {
    id: `pubmed:${pmid}`,
    title: chapter || bookTitle,
    authors: [
      ...readAuthors(node.querySelectorAll('AuthorList[Type="authors"] > Author')),
      ...readAuthors(node.querySelectorAll('AuthorList[Type="editors"] > Author'), "editor"),
    ],
    year: parseInt(text("Book > PubDate > Year") || "0", 10),
    journal: chapter ? bookTitle : publisher ?? "",
    publisher,
    place: text("Book > Publisher > PublisherLocation") || undefined,
    isbn: text("Book > Isbn") || undefined,
    url: accession ? `https://www.ncbi.nlm.nih.gov/books/${accession}/` : undefined,
    pmid,
    abstract: readAbstract(node),
    itemType: chapter ? "bookSection" : "book",
    isOpenAccess: false,
    sources: ["PubMed"],
  };
}

function readAuthors(nodes: Iterable<Element>, creatorType?: string): Author[] {
  const authors: Author[] = [];
    for (const an of nodes) {
      const collectiveName = an.querySelector("CollectiveName")?.textContent;
      if (collectiveName) {
        authors.push({ name: collectiveName, lastName: collectiveName, isCorporate: true, ...(creatorType && { creatorType }) });
        continue;
      }
      const lastName = an.querySelector("LastName")?.textContent ?? "";
      const initials = an.querySelector("Initials")?.textContent ?? "";
      const suffix = an.querySelector("Suffix")?.textContent ?? "";
      const affNode = an.querySelector("AffiliationInfo Affiliation");
      const name = `${lastName} ${initials}`.trim();
      if (name) {
        authors.push({
          name,
          lastName,
          firstName: [initials, suffix].filter(Boolean).join(", "),
          affiliation: affNode?.textContent ?? undefined,
          ...(creatorType && { creatorType }),
        });
      }
    }
  return authors;
}

/** Sections stay on their own lines, each under its label. */
function readAbstract(node: Element): string | undefined {
  let abstract = "";
  for (const part of node.querySelectorAll("Abstract AbstractText")) {
    const label = part.getAttribute("Label");
    if (label) abstract += `${label}: `;
    // The XML parser has read the markup: what is left is text.
    abstract += (part.textContent ?? "").replace(/\s+/g, " ").trim() + "\n";
  }
  return abstract.trim() || undefined;
}
