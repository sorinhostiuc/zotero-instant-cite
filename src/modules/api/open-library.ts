import { cleanAbstract } from "../../utils/abstract-text";
import { expectReply } from "../utils/reply";
import { fetchJSON } from "./base-client";
import { normalizeISBN } from "../utils/query-detector";
import { isNotFoundError } from "../utils/match";
import type { PaperResult, SearchOptions, SearchResponse, Author } from "./types";

const BASE_URL = "https://openlibrary.org/search.json";
const EDITION_URL = "https://openlibrary.org/isbn";

export async function searchOpenLibrary(options: SearchOptions): Promise<SearchResponse> {
  const start = Date.now();
  const maxResults = options.maxResults ?? 20;

  const queryIsbn = normalizeISBN(options.query);
  if (queryIsbn) return lookupEdition(queryIsbn, options, start);

  const params = new URLSearchParams({
    limit: String(maxResults),
    fields: "key,title,author_name,first_publish_year,publisher,isbn,number_of_pages_median,subject,edition_count",
  });
  const fields = options.fields;
  if (fields && (fields.title || fields.author)) {
    if (fields.text) params.set("q", fields.text);
    if (fields.title) params.set("title", fields.title);
    if (fields.author) params.set("author", fields.author);
  } else {
    params.set("q", options.query);
  }

  const url = `${BASE_URL}?${params.toString()}`;
  const data = await fetchJSON<any>(url);

  expectReply(Array.isArray(data?.docs));
  const docs = data.docs;
  const totalCount = data?.numFound ?? 0;

  const results: PaperResult[] = docs.map((doc: any) => {
    const authors: Author[] = (doc.author_name ?? []).map((name: string) => ({ name }));
    const year = doc.first_publish_year ?? 0;

    // Filter by year if specified
    if (options.yearFrom && year < options.yearFrom) return null;
    if (options.yearTo && year > options.yearTo) return null;

    // A work lists the ISBNs and publishers of all its editions: none of them is
    // known to be the one meant. With a single edition there is nothing to mix up.
    const singleEdition = doc.edition_count === 1;
    const publisher = singleEdition && doc.publisher?.length === 1 ? doc.publisher[0] : undefined;

    return {
      id: `openlibrary:${doc.key}`,
      title: doc.title ?? "",
      authors,
      year,
      yearOfWork: !singleEdition,
      itemType: "book",
      journal: publisher,
      publisher,
      doi: undefined,
      pmid: undefined,
      abstract: doc.subject ? cleanAbstract(`Subjects: ${doc.subject.slice(0, 5).join(", ")}`) : undefined,
      citationCount: doc.edition_count ?? 0,
      isOpenAccess: false,
      sources: ["OpenLibrary"],
    } as PaperResult;
  }).filter(Boolean) as PaperResult[];

  return {
    source: "OpenLibrary",
    results,
    totalCount,
    searchTimeMs: Date.now() - start,
  };
}

/**
 * The edition an ISBN names. The search API answers for the whole work, with the
 * first year and every publisher, so it only supplies the author names here.
 */
async function lookupEdition(isbn: string, options: SearchOptions, start: number): Promise<SearchResponse> {
  const answer = (results: PaperResult[]): SearchResponse =>
    ({ source: "OpenLibrary", results, totalCount: results.length, searchTimeMs: Date.now() - start });

  let edition: any;
  try {
    edition = await fetchJSON<any>(`${EDITION_URL}/${isbn}.json`);
  } catch (e) {
    // No record for this edition: the work is not a substitute for it.
    if (isNotFoundError(e)) return answer([]);
    throw e;
  }
  expectReply(edition?.key || edition?.title);
  if (!edition.title) return answer([]);
  const year = Number(/(?<!\d)(1[4-9]\d\d|20\d\d)(?!\d)/.exec(edition.publish_date ?? "")?.[1] ?? 0);
  if (options.yearFrom && year < options.yearFrom) return answer([]);
  if (options.yearTo && year > options.yearTo) return answer([]);

  let names: string[] = [];
  try {
    const params = new URLSearchParams({ isbn, limit: "1", fields: "author_name" });
    names = (await fetchJSON<any>(`${BASE_URL}?${params}`))?.docs?.[0]?.author_name ?? [];
  } catch { /* the edition stands on its own, without authors */ }

  const authors: Author[] = names.map(name => ({ name }));
  for (const person of edition.contributors ?? []) {
    const creatorType = /^editor$/i.test(person.role) ? "editor"
      : /^translator$/i.test(person.role) ? "translator" : "";
    if (!creatorType || !person.name) continue;
    // The work lists an editor of the book among its authors.
    const listed = authors.find(a => a.name.toLowerCase() === person.name.toLowerCase());
    if (listed) listed.creatorType = creatorType;
    else authors.push({ name: person.name, creatorType });
  }

  const publisher = (edition.publishers ?? []).join(", ") || undefined;
  return answer([{
    id: `openlibrary:${edition.key}`,
    title: [edition.title, edition.subtitle].filter(Boolean).join(": "),
    authors,
    year,
    itemType: "book",
    journal: publisher,
    publisher,
    place: edition.publish_places?.[0],
    isbn,
    citationCount: 0,
    isOpenAccess: false,
    sources: ["OpenLibrary"],
  }]);
}
