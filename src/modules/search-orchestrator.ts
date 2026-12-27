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
import { serviceOfPage } from "./api/translator-services";
import { detectQueryType } from "./utils/query-detector";
import { identifiersFromURL, type UrlIdentifiers } from "./utils/url-identifiers";
import { deduplicateResults } from "./utils/deduplicator";
import { rankResults, scoreRelevance, stripCompanyForms } from "./utils/relevance";
import { sortByProvenance } from "./utils/document-priority";
import { SourceAccess, type AskConsent, type Need } from "./source-consent";
import { isNotFoundError } from "./utils/match";
import { statusOf, type IdentifierLookup } from "./utils/outcome";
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
  /** The query was labelled as an identifier but is not a valid one; nothing was searched */
  invalid?: string;
  /** Sources that were needed, switched off and not allowed, comma separated */
  refused?: string;
  /** Every source that could have run is switched off */
  noSource?: boolean;
  /** Nothing in the library, and no online source was on to ask */
  onlineOff?: boolean;
  /** Sources switched off that the user allowed for this search; their results belong in the list */
  consented?: string[];
  /** Set for DOI, PMID, ISBN and OpenAlex ID queries */
  lookup?: IdentifierLookup;
}

/** Results merged so far, delivered after every source that answers. */
export interface SearchProgress extends OrchestratedResult {
  /** Sources still being waited on */
  pending: string[];
  /** Said while a source waits out a rate limit */
  notice?: string;
}

type SourceSearch = { promise: Promise<SearchResponse | null>; source: string };
type External = { source: string; run: () => Promise<SearchResponse> };

export async function orchestrateSearch(
  requested: SearchOptions,
  onProgress?: (progress: SearchProgress) => void,
  askConsent?: AskConsent,
  /** True once nobody is waiting for this search any more */
  cancelled: () => boolean = () => false,
): Promise<OrchestratedResult> {
  const start = Date.now();
  const options = resolveAdvancedOptions(requested);
  const detection = detectQueryType(options.query);
  const errors: Array<{ source: string; error: string }> = [];
  const sourceCounts: Record<string, number> = {};
  let doiFallback = false;
  let lookup: IdentifierLookup | undefined;
  const enabled = new Set(options.sources ?? ALL_SOURCES);
  // Nobody to ask means no: nothing is contacted silently
  const access = new SourceAccess(ALL_SOURCES.filter(s => !enabled.has(s)), askConsent ?? (() => false));
  /** Services the user said no to; none is asked about twice */
  const declined = new Set<string>();
  const may = (operation: string, needs: Need[]): boolean => {
    const missing = needs.filter(n => !access.allows(n.source));
    if (missing.length === 0) return true;
    // Checked on both sides of the question: the search can be replaced or the dialog closed
    if (missing.some(n => declined.has(n.source)) || cancelled()) return false;
    const allowed = access.require(operation, missing);
    if (!allowed) for (const need of missing) declined.add(need.source);
    return allowed && !cancelled();
  };
  /** Sources an identifier lookup could use that are switched off */
  let off: string[] = [];

  /**
   * The canonical sources to ask for an identifier: those switched on; failing
   * that the first one, but only if the library does not hold the record and
   * the user agrees.
   */
  const permitted = async (operation: string, why: string, candidates: External[], localQuery: string): Promise<External[]> => {
    const on = candidates.filter(c => enabled.has(c.source));
    off = candidates.filter(c => !enabled.has(c.source)).map(c => c.source);
    if (on.length > 0 || candidates.length === 0) return on;
    if (enabled.has("Zotero")) {
      const local = await safeSearch(() => searchZoteroLocal({ ...options, query: localQuery }), "Zotero", []);
      if (local && local.results.length > 0) return [];
    }
    const stop = () => { if (cancelled()) throw new Error("Search abandoned"); };
    stop();
    const allowed = may(operation, [{ source: candidates[0].source, why }]);
    stop();
    return allowed ? [candidates[0]] : [];
  };
  /** Note which sources were asked for the identifier and which of them failed to answer. */
  const recordLookup = (kind: IdentifierLookup["kind"], searches: SourceSearch[]) => {
    const asked = searches.map(s => s.source).filter(s => s !== "Zotero");
    // A 404 is the source's answer, not a fault
    for (let i = errors.length - 1; i >= 0; i--) {
      if (asked.includes(errors[i].source) && isNotFoundError(new Error(errors[i].error))) errors.splice(i, 1);
    }
    lookup = { kind, asked, off: off.filter(s => !asked.includes(s)), failed: errors.filter(e => asked.includes(e.source)) };
  };
  // For DOI queries, downstream ranking should compare against the normalized
  // DOI (without the https://doi.org/ prefix), so the relevance scorer can
  // detect exact DOI match.
  const urlIds: UrlIdentifiers = detection.type === "URL" ? identifiersFromURL(detection.value) : {};
  const effectiveQuery = detection.type === "DOI" ? detection.value : urlIds.doi ?? options.query;

  let allResults: PaperResult[] = [];
  if (!options.query.trim()) {
    return buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, false);
  }

  if (detection.invalid) {
    return { ...buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, false), invalid: detection.invalid };
  }

  // A source waiting out a rate limit is named until it is asked again
  const waiting = new Set<string>();
  let shown: SearchProgress | undefined;
  const report = (progress: SearchProgress) => {
    shown = progress;
    const notice = waiting.size
      ? `${[...waiting].join(", ")} ${waiting.size > 1 ? "are" : "is"} rate limited, trying once more in 3 s`
      : undefined;
    try {
      onProgress?.({ ...progress, notice });
    } catch (err) {
      if (typeof Zotero !== "undefined") Zotero.log("[InstantCite] Progress callback failed: " + err);
    }
  };
  const onWait: OnWait = (source, on) => {
    if (on) waiting.add(source); else waiting.delete(source);
    report(shown ?? {
      ...buildOutcome(allResults.slice(), { ...sourceCounts }, errors, start, effectiveQuery, options, false),
      pending: [source],
    });
  };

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
      report({ ...partial, consented: access.consented(), pending });
    })));
    return settled as Array<SearchResponse | null>;
  };

  // For direct ID lookups, only query the relevant source
  if (detection.type === "PMID") {
    // The local library is searched alongside PubMed — a PMID lookup that only
    // hits the internet would hide the copy the user already cited.
    const pmidOptions = { ...options, query: detection.value };
    const externals = await permitted("Looking up this PMID", "look up the PMID", [
      { source: "PubMed", run: () => searchPubMed(pmidOptions) },
    ], detection.value);
    const idSources = buildIdentifierSources(options, externals, pmidOptions, errors, onWait);
    const idResults = await awaitSources(idSources);
    collectResults(idResults, idSources, allResults, sourceCounts);
    recordLookup("PMID", idSources);
  } else if (detection.type === "ISBN") {
    // Book catalogues answer an ISBN exactly; article indexes do not hold one.
    const isbnOptions = { ...options, query: detection.value };
    const externals = await permitted("Looking up this ISBN", "look up the book", [
      { source: "OpenLibrary", run: () => searchOpenLibrary(isbnOptions) },
      { source: "BCUB", run: () => searchBCUB(isbnOptions) },
      { source: "CrossRef", run: () => searchCrossRef(isbnOptions) },
    ], detection.value);
    // A catalogue switched off is not worth a mention when others answered
    off = [];
    const isbnSources = buildIdentifierSources(options, externals, isbnOptions, errors, onWait);
    const isbnResults = await awaitSources(isbnSources);
    collectResults(isbnResults, isbnSources, allResults, sourceCounts);
    recordLookup("ISBN", isbnSources);
  } else if (detection.type === "OPENALEX_ID") {
    const idOptions = { ...options, query: detection.value };
    const externals = await permitted("Looking up this OpenAlex ID", "look up the work", [
      { source: "OpenAlex", run: () => lookupOpenAlexWork(detection.value) },
    ], detection.value);
    const idSources = buildIdentifierSources(options, externals, idOptions, errors, onWait);
    const idResults = await awaitSources(idSources);
    collectResults(idResults, idSources, allResults, sourceCounts);
    recordLookup("OpenAlex ID", idSources);
  } else if (detection.type === "URL") {
    // A link: look up the identifier it carries first (exact, and it works on
    // sites that refuse automated requests), and read the page itself only
    // when that finds nothing.
    let candidates: External[] = [];
    let idQuery = detection.value;
    if (urlIds.doi) {
      const doi = urlIds.doi;
      idQuery = doi;
      candidates = [
        { source: "CrossRef", run: () => lookupCrossRefDOI(doi) },
        { source: "PubMed",   run: () => searchPubMed({ ...options, query: doi }) },
      ];
    } else if (urlIds.pmid) {
      idQuery = urlIds.pmid;
      candidates = [{ source: "PubMed", run: () => searchPubMed({ ...options, query: idQuery }) }];
    } else if (urlIds.openalexId) {
      const id = urlIds.openalexId;
      idQuery = id;
      candidates = [{ source: "OpenAlex", run: () => lookupOpenAlexWork(id) }];
    } else if (urlIds.pii) {
      // Elsevier article links carry a PII, not a DOI; CrossRef maps one to the other.
      const pii = urlIds.pii;
      candidates = [{ source: "CrossRef", run: () => lookupCrossRefPII(pii) }];
    }
    let idSources: SourceSearch[] = [];
    if (candidates.length > 0) {
      const externals = await permitted("Reading this link", "look up the identifier it carries", candidates, idQuery);
      idSources = buildIdentifierSources(options, externals, { ...options, query: idQuery }, errors, onWait);
    }
    if (idSources.length > 0) {
      const idResults = await awaitSources(idSources);
      collectResults(idResults, idSources, allResults, sourceCounts);
      // As for a typed identifier: absent is told apart from unavailable
      const kind = urlIds.doi ? "DOI" : urlIds.pmid ? "PMID" : urlIds.openalexId ? "OpenAlex ID" : undefined;
      if (kind) recordLookup(kind, idSources);
    }
    if (allResults.length === 0 && new Set(options.sources ?? ALL_SOURCES).has("Zotero")) {
      // A link already saved in the library needs no download.
      const urlOptions = { ...options, query: detection.value };
      const local = await safeSearch(() => searchZoteroLocal(urlOptions), "Zotero", errors);
      collectResults([local], [{ source: "Zotero" }], allResults, sourceCounts);
    }
    const owner = serviceOfPage(detection.value);
    if (allResults.length === 0 && (!owner || may("Reading this link", [{ source: owner, why: "read its page" }]))) {
      // The page goes through Zotero's translators whatever sources are
      // enabled, since the user named it; what they call is asked for.
      const read = () => translateWebPage(detection.value, {
        allows: source => access.allows(source),
        ask: needs => may("Reading this page", needs),
      });
      const web = await safeSearch(read, "Web", errors, onWait);
      if (web?.notice) errors.push({ source: "Web", error: web.notice });
      collectResults([web], [{ source: "Web" }], allResults, sourceCounts);
    }
  } else if (detection.type === "DOI") {
    // Fast path: local library + CrossRef /works/{DOI} (canonical) + PubMed
    // esearch with [doi] tag, in parallel. Either external source is enough to
    // identify the article unambiguously; the local hit is what keeps a paper
    // already in the document or the library at the top of the list.
    const doiOptions = { ...options, query: detection.value };
    const externals = await permitted("Looking up this DOI", "look up the DOI", [
      { source: "CrossRef", run: () => lookupCrossRefDOI(detection.value) },
      { source: "PubMed",   run: () => searchPubMed(doiOptions) },
    ], detection.value);
    const fastSources = buildIdentifierSources(options, externals, doiOptions, errors, onWait);
    const fastResults = await awaitSources(fastSources);
    recordLookup("DOI", fastSources);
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
      const enabledSources = new Set(options.sources ?? ALL_SOURCES);
      // Zotero already ran above with the DOI matched against the DOI field —
      // a text search over the library would only add noise.
      enabledSources.delete("Zotero");
      // Also skip CrossRef + PubMed: we already tried the proper DOI lookup;
      // a text search there would just return the same noise that caused the
      // original bug.
      enabledSources.delete("CrossRef");
      enabledSources.delete("PubMed");
      const fallbackSearches = buildSearches(enabledSources, doiOptions, errors, false, onWait);
      // After a refusal with nothing else on, no other search took its place
      doiFallback = declined.size === 0 || fallbackSearches.length > 0;
      const fallbackResults = await awaitSources(fallbackSearches);
      collectResults(fallbackResults, fallbackSearches, allResults, sourceCounts);
    }
  } else {
    // Keyword search — Zotero-first strategy
    const enabledSources = new Set(options.sources ?? ALL_SOURCES);
    if (enabledSources.size === 0) {
      return { ...buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, false), noSource: true };
    }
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
      const externalSearches = buildSearches(enabledSources, externalOptions, errors, true, onWait);
      if (externalSearches.length > 0) {
        if (onProgress && allResults.length > 0) {
          // Show the library hits while the internet sources are still out.
          const partial = buildOutcome(allResults.slice(), { ...sourceCounts }, errors, start, effectiveQuery, options, false);
          report({ ...partial, pending: externalSearches.map(x => x.source) });
        }
        const externalResults = await awaitSources(externalSearches);
        collectResults(externalResults, externalSearches, allResults, sourceCounts);
      }
    }
  }

  const outcome = buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, doiFallback);
  const onlineOff = detection.type === "KEYWORD" && outcome.papers.length === 0 &&
    !EXTERNAL_SOURCES.some(s => (options.sources ?? ALL_SOURCES).includes(s));
  const refused = [...declined].join(", ") || undefined;
  return { ...outcome, lookup, refused, onlineOff, consented: access.consented() };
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
    detectQueryType(options.fields?.identifier || options.query).type === "ISBN",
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
  onWait: OnWait,
): SourceSearch[] {
  const enabledSources = new Set(options.sources ?? ALL_SOURCES);
  const sources: Array<{ source: string; run: () => Promise<SearchResponse> }> = [];

  if (enabledSources.has("Zotero")) {
    sources.push({ source: "Zotero", run: () => searchZoteroLocal(localOptions) });
  }
  sources.push(...externals);

  return sources.map(({ source, run }) => ({
    source,
    promise: safeSearch(run, source, errors, onWait),
  }));
}

/** Build search promises for sources (optionally excluding Zotero) */
function buildSearches(
  enabledSources: Set<string>,
  options: SearchOptions,
  errors: Array<{ source: string; error: string }>,
  externalOnly = false,
  onWait?: OnWait,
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
        promise: safeSearch(searchMap[source], source, errors, onWait),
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

type OnWait = (source: string, waiting: boolean) => void;

async function safeSearch(
  fn: () => Promise<SearchResponse>,
  source: string,
  errors: Array<{ source: string; error: string }>,
  onWait?: OnWait,
): Promise<SearchResponse | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await fn();
      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] " + source + " returned " + result.results.length + " results");
      }
      // Nothing to show for it, but the search did not cover this source
      if (result?.notice && source !== "Web") errors.push({ source, error: result.notice });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt === 0 && statusOf(message) === "429") {
        if (typeof Zotero !== "undefined") {
          Zotero.log("[InstantCite] " + source + " rate limited, retrying in 3s...");
        }
        onWait?.(source, true);
        await new Promise(r => setTimeout(r, 3000));
        onWait?.(source, false);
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
