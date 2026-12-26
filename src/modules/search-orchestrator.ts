import { searchPubMed } from "./api/pubmed";
import { searchCrossRef, lookupCrossRefDOI, lookupCrossRefPII } from "./api/crossref";
import { searchOpenLibrary } from "./api/open-library";
import { searchEuropePMC } from "./api/europepmc";
import { searchDOAJ } from "./api/doaj";
import { searchECHR } from "./api/echr";
import { searchEurLex } from "./api/eurlex";
import { searchCourtListener } from "./api/courtlistener";
import { searchZoteroLocal } from "./api/zotero-local";
import { searchLoC } from "./api/loc";
import { searchRoLex } from "./api/ro-lex";
import { searchBCUB } from "./api/bcub";
import { searchOpenAlex, lookupOpenAlexWork } from "./api/openalex";
import { translateWebPage } from "./api/web-page";
import { detectQueryType } from "./utils/query-detector";
import { identifiersFromURL, type UrlIdentifiers } from "./utils/url-identifiers";
import { deduplicateResults } from "./utils/deduplicator";
import { rankResults, scoreRelevance, stripCompanyForms } from "./utils/relevance";
import { sortByProvenance } from "./utils/document-priority";
import { buildCombinedQuery, hasAdvancedFields, matchesAdvanced, sourcesForType } from "./utils/advanced-search";
import type { PaperResult, SearchOptions, SearchResponse } from "./api/types";

const ALL_SOURCES = [
  "Zotero", "PubMed", "EuropePMC", "CrossRef", "OpenAlex", "DOAJ", "OpenLibrary",
  "LoC", "BCUB",
  "ECHR", "EUR-Lex", "RO-Lex", "CourtListener",
];

export const EXTERNAL_SOURCES = [
  "PubMed", "EuropePMC", "CrossRef", "OpenAlex", "DOAJ", "OpenLibrary",
  "LoC", "BCUB",
  "ECHR", "EUR-Lex", "RO-Lex", "CourtListener",
];

/** Similarity threshold — if best local result scores above this, skip external search */
const LOCAL_SUFFICIENT_SCORE = 35;

export interface OrchestratedResult {
  papers: PaperResult[];
  totalCount: number;
  sourceCounts: Record<string, number>;
  searchTimeMs: number;
  errors: Array<{ source: string; error: string }>;
  /** True if local results were sufficient and external search was skipped */
  localSufficient?: boolean;
  /** True if a DOI lookup found nothing and we fell back to text search across all sources */
  doiFallback?: boolean;
}

/** Results merged so far, delivered after every source that answers. */
export interface SearchProgress extends OrchestratedResult {
  /** Sources still being waited on */
  pending: string[];
}

type SourceSearch = { promise: Promise<SearchResponse | null>; source: string };

export async function orchestrateSearch(
  requested: SearchOptions,
  onProgress?: (progress: SearchProgress) => void,
): Promise<OrchestratedResult> {
  const start = Date.now();
  const options = resolveAdvancedOptions(requested);
  const detection = detectQueryType(options.query);
  const errors: Array<{ source: string; error: string }> = [];
  const sourceCounts: Record<string, number> = {};
  let doiFallback = false;
  // For DOI queries, downstream ranking should compare against the normalized
  // DOI (without the https://doi.org/ prefix), so the relevance scorer can
  // detect exact DOI match.
  const urlIds: UrlIdentifiers = detection.type === "URL" ? identifiersFromURL(detection.value) : {};
  const effectiveQuery = detection.type === "DOI" ? detection.value : urlIds.doi ?? options.query;

  let allResults: PaperResult[] = [];
  if (!options.query.trim()) {
    return buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, false);
  }

  // Waits for every source but reports each one as it answers, so one slow
  // source no longer hides the results the others already returned. Results
  // are merged in source order, not arrival order, so deduplication keeps the
  // same surviving record (the local one first) as a plain Promise.all would.
  const awaitSources = async (searches: SourceSearch[]): Promise<Array<SearchResponse | null>> => {
    const settled: Array<SearchResponse | null | undefined> = searches.map(() => undefined);
    await Promise.all(searches.map((s, i) => s.promise.then((r) => {
      settled[i] = r;
      if (!onProgress) return;
      const snapshot = allResults.slice();
      const counts = { ...sourceCounts };
      settled.forEach((done, j) => {
        if (!done) return;
        snapshot.push(...done.results);
        counts[searches[j].source] = done.results.length;
      });
      const partial = buildOutcome(snapshot, counts, errors, start, effectiveQuery, options, doiFallback);
      const pending = searches.filter((_, j) => settled[j] === undefined).map(x => x.source);
      try {
        onProgress({ ...partial, pending });
      } catch (err) {
        if (typeof Zotero !== "undefined") Zotero.log("[InstantCite] Progress callback failed: " + err);
      }
    })));
    return settled as Array<SearchResponse | null>;
  };

  // For direct ID lookups, only query the relevant source
  if (detection.type === "PMID") {
    // The local library is searched alongside PubMed — a PMID lookup that only
    // hits the internet would hide the copy the user already cited.
    const pmidOptions = { ...options, query: detection.value };
    const idSources = buildIdentifierSources(options, [
      { source: "PubMed", run: () => searchPubMed(pmidOptions) },
    ], pmidOptions, errors);
    const idResults = await awaitSources(idSources);
    collectResults(idResults, idSources, allResults, sourceCounts);
  } else if (detection.type === "ISBN") {
    // Book catalogues answer an ISBN exactly; article indexes do not hold one.
    const isbnOptions = { ...options, query: detection.value };
    const enabled = new Set(options.sources ?? ALL_SOURCES);
    const externals: Array<{ source: string; run: () => Promise<SearchResponse> }> = [];
    if (enabled.has("OpenLibrary")) externals.push({ source: "OpenLibrary", run: () => searchOpenLibrary(isbnOptions) });
    if (enabled.has("BCUB")) externals.push({ source: "BCUB", run: () => searchBCUB(isbnOptions) });
    if (enabled.has("CrossRef")) externals.push({ source: "CrossRef", run: () => searchCrossRef(isbnOptions) });
    const isbnSources = buildIdentifierSources(options, externals, isbnOptions, errors);
    const isbnResults = await awaitSources(isbnSources);
    collectResults(isbnResults, isbnSources, allResults, sourceCounts);
  } else if (detection.type === "OPENALEX_ID") {
    const idOptions = { ...options, query: detection.value };
    const idSources = buildIdentifierSources(options, [
      { source: "OpenAlex", run: () => lookupOpenAlexWork(detection.value) },
    ], idOptions, errors);
    const idResults = await awaitSources(idSources);
    collectResults(idResults, idSources, allResults, sourceCounts);
  } else if (detection.type === "URL") {
    // A link: look up the identifier it carries first (exact, and it works on
    // sites that refuse automated requests), and read the page itself only
    // when that finds nothing.
    let idSources: SourceSearch[] = [];
    if (urlIds.doi) {
      const doi = urlIds.doi;
      const doiOptions = { ...options, query: doi };
      idSources = buildIdentifierSources(options, [
        { source: "CrossRef", run: () => lookupCrossRefDOI(doi) },
        { source: "PubMed",   run: () => searchPubMed(doiOptions) },
      ], doiOptions, errors);
    } else if (urlIds.pmid) {
      const pmidOptions = { ...options, query: urlIds.pmid };
      idSources = buildIdentifierSources(options, [
        { source: "PubMed", run: () => searchPubMed(pmidOptions) },
      ], pmidOptions, errors);
    } else if (urlIds.openalexId) {
      const id = urlIds.openalexId;
      idSources = buildIdentifierSources(options, [
        { source: "OpenAlex", run: () => lookupOpenAlexWork(id) },
      ], { ...options, query: id }, errors);
    } else if (urlIds.pii) {
      // Elsevier article links carry a PII, not a DOI; CrossRef maps one to the other.
      const pii = urlIds.pii;
      idSources = buildIdentifierSources(options, [
        { source: "CrossRef", run: () => lookupCrossRefPII(pii) },
      ], { ...options, query: detection.value }, errors);
    }
    if (idSources.length > 0) {
      const idResults = await awaitSources(idSources);
      collectResults(idResults, idSources, allResults, sourceCounts);
    }
    if (allResults.length === 0 && new Set(options.sources ?? ALL_SOURCES).has("Zotero")) {
      // A link already saved in the library needs no download.
      const urlOptions = { ...options, query: detection.value };
      const local = await safeSearch(() => searchZoteroLocal(urlOptions), "Zotero", errors);
      collectResults([local], [{ source: "Zotero" }], allResults, sourceCounts);
    }
    if (allResults.length === 0) {
      // The page goes through Zotero's translators whatever sources are
      // enabled, since the user named it.
      const web = await safeSearch(() => translateWebPage(detection.value), "Web", errors);
      if (web?.notice) errors.push({ source: "Web", error: web.notice });
      collectResults([web], [{ source: "Web" }], allResults, sourceCounts);
    }
  } else if (detection.type === "DOI") {
    // Fast path: local library + CrossRef /works/{DOI} (canonical) + PubMed
    // esearch with [doi] tag, in parallel. Either external source is enough to
    // identify the article unambiguously; the local hit is what keeps a paper
    // already in the document or the library at the top of the list.
    const doiOptions = { ...options, query: detection.value };
    const fastSources = buildIdentifierSources(options, [
      { source: "CrossRef", run: () => lookupCrossRefDOI(detection.value) },
      { source: "PubMed",   run: () => searchPubMed(doiOptions) },
    ], doiOptions, errors);
    const fastResults = await awaitSources(fastSources);
    let foundAny = false;
    for (let i = 0; i < fastResults.length; i++) {
      const r = fastResults[i];
      if (r) {
        allResults.push(...r.results);
        sourceCounts[fastSources[i].source] = r.results.length;
        if (r.results.length > 0) foundAny = true;
      }
    }

    if (!foundAny) {
      // DOI not registered with any canonical source — fall back to text search
      // across every enabled source. The UI is told via `doiFallback` so it can
      // notify the user that the DOI lookup itself failed.
      doiFallback = true;
      const enabledSources = new Set(options.sources ?? ALL_SOURCES);
      // Zotero already ran above with the DOI matched against the DOI field —
      // a text search over the library would only add noise.
      enabledSources.delete("Zotero");
      // Also skip CrossRef + PubMed: we already tried the proper DOI lookup;
      // a text search there would just return the same noise that caused the
      // original bug.
      enabledSources.delete("CrossRef");
      enabledSources.delete("PubMed");
      const fallbackSearches = buildSearches(enabledSources, doiOptions, errors);
      const fallbackResults = await awaitSources(fallbackSearches);
      collectResults(fallbackResults, fallbackSearches, allResults, sourceCounts);
    }
  } else {
    // Keyword search — Zotero-first strategy
    const enabledSources = new Set(options.sources ?? ALL_SOURCES);
    const zoteroEnabled = enabledSources.has("Zotero");

    // Phase 1: Search Zotero local first
    let localResults: PaperResult[] = [];
    if (zoteroEnabled) {
      const localResp = await safeSearch(() => searchZoteroLocal(options), "Zotero", errors);
      // Fielded constraints apply before the sufficiency check, or a library
      // hit with the right words in the wrong field would skip the internet.
      const matching = localResp?.results.filter(p => matchesAdvanced(p, options)) ?? [];
      if (matching.length > 0) {
        localResults = matching;
        sourceCounts.Zotero = matching.length;
      }
    }

    // Phase 2: Decide if external search is needed
    // Score local results against the query (without the +50 Zotero boost, to get a fair read)
    const bestLocalScore = localResults.reduce((best, paper) => {
      // Temporarily remove Zotero from sources to get unbiased score
      const tempPaper = { ...paper, sources: paper.sources.filter(s => s !== "Zotero") };
      const s = scoreRelevance(tempPaper, options.query);
      return Math.max(best, s);
    }, 0);

    const hasExternalSources = EXTERNAL_SOURCES.some(s => enabledSources.has(s));
    const localIsSufficient = bestLocalScore >= LOCAL_SUFFICIENT_SCORE && localResults.length >= 1;

    if (typeof Zotero !== "undefined") {
      Zotero.log("[InstantCite] Zotero-first: " + localResults.length + " local results, best score=" +
        bestLocalScore.toFixed(1) + ", sufficient=" + localIsSufficient);
    }

    if (localIsSufficient) {
      // Good local match found — skip external search (user's library has what they need)
      allResults = localResults;

      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] Local results sufficient, skipping external search");
      }
    } else {
      // No good local match — search external sources
      if (localResults.length > 0) {
        allResults.push(...localResults);
      }
      const externalOptions = { ...options, query: stripCompanyForms(options.query) };
      const externalSearches = buildSearches(enabledSources, externalOptions, errors, true);
      if (externalSearches.length > 0) {
        if (onProgress && allResults.length > 0) {
          // Show the library hits while the internet sources are still out.
          const partial = buildOutcome(allResults.slice(), { ...sourceCounts }, errors, start, effectiveQuery, options, false);
          onProgress({ ...partial, pending: externalSearches.map(x => x.source) });
        }
        const externalResults = await awaitSources(externalSearches);
        collectResults(externalResults, externalSearches, allResults, sourceCounts);
      }
    }
  }

  return buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, doiFallback);
}

/**
 * Fold the advanced-search fields into the plain options every source takes.
 * An identifier wins over everything else (it names one record); otherwise
 * `query` becomes free text + title + author for sources without field
 * search, `fields.text` keeps the free text for those with it, and the type
 * narrows the sources to the ones that hold that kind of document.
 */
export function resolveAdvancedOptions(options: SearchOptions): SearchOptions {
  if (!hasAdvancedFields(options.fields)) {
    return options.fields ? { ...options, fields: undefined } : options;
  }
  const fields = options.fields!;
  const identifier = fields.identifier?.trim();
  if (identifier) return { ...options, query: identifier, fields: undefined };

  const resolved: SearchOptions = {
    ...options,
    query: buildCombinedQuery(options.query, fields),
    fields: { ...fields, text: options.query.trim() },
  };
  if (fields.itemType) {
    resolved.sources = [...sourcesForType(options.sources ?? ALL_SOURCES, fields.itemType)];
  }
  return resolved;
}

/** Deduplicate, rank and package the results gathered so far. */
function buildOutcome(
  allResults: PaperResult[],
  sourceCounts: Record<string, number>,
  errors: Array<{ source: string; error: string }>,
  start: number,
  effectiveQuery: string,
  options: SearchOptions,
  doiFallback: boolean,
): OrchestratedResult {
  const deduplicated = deduplicateResults(
    options.fields ? allResults.filter(p => matchesAdvanced(p, options)) : allResults,
  );
  // Relevance ranks inside a tier; provenance decides the tiers themselves:
  // cited in the document → already in the library → fetched from the internet.
  const ranked = sortByProvenance(
    rankResults(deduplicated, effectiveQuery),
    options.prioritizedItemIds,
  );

  // Check if local results dominated — use unbiased score (without +50 Zotero boost)
  const topIsLocal = ranked.length > 0 && ranked[0].sources.includes("Zotero");
  const bestUnbiasedLocalScore = ranked
    .filter(p => p.sources.includes("Zotero"))
    .reduce((best, p) => {
      const unbiased = { ...p, sources: p.sources.filter(s => s !== "Zotero") };
      return Math.max(best, scoreRelevance(unbiased, effectiveQuery));
    }, 0);

  return {
    papers: ranked,
    totalCount: ranked.length,
    sourceCounts,
    searchTimeMs: Date.now() - start,
    errors: errors.slice(),
    localSufficient: topIsLocal && bestUnbiasedLocalScore >= LOCAL_SUFFICIENT_SCORE,
    doiFallback,
  };
}

/**
 * Identifier lookups (DOI, PMID) query the local library first, then the
 * canonical external sources. Zotero comes first in the returned list so that
 * deduplication keeps the local record as the surviving one — it carries the
 * `_zoteroItemId` the document/library tiers are built on.
 */
function buildIdentifierSources(
  options: SearchOptions,
  externals: Array<{ source: string; run: () => Promise<SearchResponse> }>,
  localOptions: SearchOptions,
  errors: Array<{ source: string; error: string }>,
): SourceSearch[] {
  const enabledSources = new Set(options.sources ?? ALL_SOURCES);
  const sources: Array<{ source: string; run: () => Promise<SearchResponse> }> = [];

  if (enabledSources.has("Zotero")) {
    sources.push({ source: "Zotero", run: () => searchZoteroLocal(localOptions) });
  }
  sources.push(...externals);

  return sources.map(({ source, run }) => ({
    source,
    promise: safeSearch(run, source, errors),
  }));
}

/** Build search promises for sources (optionally excluding Zotero) */
function buildSearches(
  enabledSources: Set<string>,
  options: SearchOptions,
  errors: Array<{ source: string; error: string }>,
  externalOnly = false,
): SourceSearch[] {
  const searchMap: Record<string, () => Promise<SearchResponse>> = {
    Zotero: () => searchZoteroLocal(options),
    PubMed: () => searchPubMed(options),
    EuropePMC: () => searchEuropePMC(options),
    CrossRef: () => searchCrossRef(options),
    OpenAlex: () => searchOpenAlex(options),
    DOAJ: () => searchDOAJ(options),
    OpenLibrary: () => searchOpenLibrary(options),
    LoC: () => searchLoC(options),
    BCUB: () => searchBCUB(options),
    ECHR: () => searchECHR(options),
    "EUR-Lex": () => searchEurLex(options),
    "RO-Lex": () => searchRoLex(options),
    CourtListener: () => searchCourtListener(options),
  };

  const sourcesToSearch = externalOnly ? EXTERNAL_SOURCES : ALL_SOURCES;
  const searches: SourceSearch[] = [];

  for (const source of sourcesToSearch) {
    if (enabledSources.has(source) && searchMap[source]) {
      searches.push({
        promise: safeSearch(searchMap[source], source, errors),
        source,
      });
    }
  }

  return searches;
}

/** Collect results from parallel searches into the allResults array */
function collectResults(
  results: Array<SearchResponse | null>,
  searches: Array<{ source: string }>,
  allResults: PaperResult[],
  sourceCounts: Record<string, number>,
) {
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const source = searches[i].source;
    if (result) {
      allResults.push(...result.results);
      sourceCounts[source] = result.results.length;
    }
  }
}

async function safeSearch(
  fn: () => Promise<SearchResponse>,
  source: string,
  errors: Array<{ source: string; error: string }>,
): Promise<SearchResponse | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await fn();
      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] " + source + " returned " + result.results.length + " results");
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt === 0 && message.includes("429")) {
        if (typeof Zotero !== "undefined") {
          Zotero.log("[InstantCite] " + source + " rate limited, retrying in 3s...");
        }
        await new Promise(r => setTimeout(r, 3000));
        continue;
      }
      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] " + source + " FAILED: " + message);
      }
      errors.push({ source, error: message });
      return null;
    }
  }
  return null;
}
