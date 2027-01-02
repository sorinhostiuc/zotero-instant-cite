import { createCanceller, inScope, RequestCancelled, type CancelSignal, type RequestScope } from "./api/base-client";
import { dropCached } from "./api/cache";
import { isShutDown } from "./lifecycle";
import { getPaperZoteroItemId } from "./utils/document-priority";
import { normalizeForSearch } from "./utils/text-normalizer";
import type { IdentifierKind } from "./contracts";
import { searchPubMed } from "./api/pubmed";
import { searchCrossRef, lookupCrossRefDOI, lookupCrossRefDOIBatch, lookupCrossRefPII, DOI_BATCH_SIZE } from "./api/crossref";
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
import { lookupOpenAIREDoi, searchOpenAIRE } from "./api/openaire";
import { lookupDataCiteDoi } from "./api/datacite";
import { translateWebPage } from "./api/web-page";
import { serviceOfPage } from "./api/translator-services";
import { detectQueryType } from "./utils/query-detector";
import { identifiersFromURL, type UrlIdentifiers } from "./utils/url-identifiers";
import { deduplicateResults } from "./utils/deduplicator";
import { rankResults, stripCompanyForms } from "./utils/relevance";
import { exactMatcher, sortByProvenance } from "./utils/document-priority";
import { SourceAccess, type AskConsent, type Need } from "./source-consent";
import { isExactMatch, isNotFoundError } from "./utils/match";
import { statusOf, type IdentifierLookup } from "./utils/outcome";
import { buildCombinedQuery, hasAdvancedFields, matchesAdvanced, sourcesForType } from "./utils/advanced-search";
import type { PaperResult, SearchOptions, SearchResponse } from "./api/types";

const ALL_SOURCES = [
  "Zotero", "PubMed", "EuropePMC", "CrossRef", "OpenAlex", "DOAJ", "OpenLibrary",
  "LoC", "BCUB",
  "ECHR", "EUR-Lex", "RO-Lex", "CourtListener", "OpenAIRE", "DataCite",
];

export const EXTERNAL_SOURCES = [
  "PubMed", "EuropePMC", "CrossRef", "OpenAlex", "DOAJ", "OpenLibrary",
  "LoC", "BCUB",
  "ECHR", "EUR-Lex", "RO-Lex", "CourtListener", "OpenAIRE", "DataCite",
];

export interface OrchestratedResult {
  papers: PaperResult[];
  totalCount: number;
  sourceCounts: Record<string, number>;
  searchTimeMs: number;
  errors: Array<{ source: string; error: string }>;
  /** True if everything listed is from the library; it says nothing about how well it matches */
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
  /** Sources left out because they need an account that is not set up: not asked, not failed */
  unconfigured?: string[];
}

/** Results merged so far, delivered after every source that answers. */
export interface SearchProgress extends OrchestratedResult {
  /** Sources still being waited on */
  pending: string[];
  /** Said while a source waits out a rate limit */
  notice?: string;
}

export type OrchestratorOptions = SearchOptions;

type SourceSearch = { promise: Promise<SearchResponse | null>; source: string };
type External = { source: string; run: () => Promise<SearchResponse> };

export async function orchestrateSearch(
  requested: OrchestratorOptions,
  onProgress?: (progress: SearchProgress) => void,
  askConsent?: AskConsent,
  /** True once nobody is waiting for this search any more */
  cancelled: () => boolean = () => false,
): Promise<OrchestratedResult> {
  const control = createCanceller();
  requested.signal?.addEventListener("abort", control.abort);
  if (requested.signal?.aborted) control.abort();
  // The dialog only says through `cancelled` that nobody waits any more
  const watch = setInterval(() => {
    let gone = true;
    try { gone = isShutDown() || cancelled(); } catch { /* its window is gone */ }
    if (gone) control.abort();
  }, 200);
  try {
    return await search(requested, control.signal, onProgress, askConsent, cancelled);
  } finally {
    clearInterval(watch);
    requested.signal?.removeEventListener("abort", control.abort);
  }
}

async function search(
  requested: OrchestratorOptions,
  signal: CancelSignal,
  onProgress: ((progress: SearchProgress) => void) | undefined,
  askConsent: AskConsent | undefined,
  cancelled: () => boolean,
): Promise<OrchestratedResult> {
  const start = Date.now();
  const resolved: OrchestratorOptions = resolveAdvancedOptions(requested);
  const options: OrchestratorOptions = {
    ...resolved,
    prioritizedItemIds: resolved.documentContext?.itemIds as Set<number> | undefined ?? resolved.prioritizedItemIds,
    // For a client that asks a second time, after the scope of `inScope` is over
    signal,
  };
  const unconfigured: string[] = [];
  const stable = stableIds();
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
      const local = await safeSearch(() => searchZoteroLocal({ ...options, query: localQuery }), "Zotero", [], { signal });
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
    if (signal.aborted) return;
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
  const run: Run = {
    signal,
    unconfigured,
    onWait(source, on) {
      if (on) waiting.add(source); else waiting.delete(source);
      report(shown ?? {
        ...stable(buildOutcome(allResults.slice(), { ...sourceCounts }, errors, start, effectiveQuery, options, false)),
        pending: [source],
      });
    },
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
      // The library comes first on screen, so no row is pushed down by it later
      if (searches.some((x, j) => x.source === "Zotero" && settled[j] === undefined)) return;
      const snapshot = allResults.slice();
      const counts = { ...sourceCounts };
      settled.forEach((done, j) => {
        if (!done) return;
        snapshot.push(...done.results);
        counts[searches[j].source] = done.results.length;
      });
      const pending = searches.filter((_, j) => settled[j] === undefined).map(x => x.source);
      // Nothing to add yet
      if (snapshot.length === 0 && pending.length === 0) return;
      const partial = stable(buildOutcome(snapshot, counts, errors, start, effectiveQuery, options, doiFallback));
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
    const idSources = buildIdentifierSources(options, externals, pmidOptions, errors, run);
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
    const isbnSources = buildIdentifierSources(options, externals, isbnOptions, errors, run);
    const isbnResults = await awaitSources(isbnSources);
    collectResults(isbnResults, isbnSources, allResults, sourceCounts);
    recordLookup("ISBN", isbnSources);
  } else if (detection.type === "OPENALEX_ID") {
    const idOptions = { ...options, query: detection.value };
    const externals = await permitted("Looking up this OpenAlex ID", "look up the work", [
      { source: "OpenAlex", run: () => lookupOpenAlexWork(detection.value) },
    ], detection.value);
    const idSources = buildIdentifierSources(options, externals, idOptions, errors, run);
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
      idSources = buildIdentifierSources(options, externals, { ...options, query: idQuery }, errors, run);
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
      const local = await safeSearch(() => searchZoteroLocal(urlOptions), "Zotero", errors, { signal });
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
      const web = await safeSearch(read, "Web", errors, run);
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
    const fastSources = buildIdentifierSources(options, externals, doiOptions, errors, run);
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

    // Datasets and repository records have their DOI with other registries
    if (!foundAny && !signal.aborted) {
      const others = [
        { source: "DataCite", run: () => lookupDataCiteDoi(detection.value) },
        { source: "OpenAIRE", run: () => lookupOpenAIREDoi(detection.value) },
      ].filter(c => enabled.has(c.source)).map(({ source, run: ask }) => ({ source, promise: safeSearch(ask, source, errors, run) }));
      const otherResults = await awaitSources(others);
      collectResults(otherResults, others, allResults, sourceCounts);
      foundAny = otherResults.some(r => !!r && r.results.length > 0);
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
      const fallbackSearches = buildSearches(enabledSources, doiOptions, errors, false, run);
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

    // The library and the online sources are asked together: the library
    // answers first and is shown at once. Typing alone asks only the library,
    // so a search the user starts is a wish for more than what is listed.
    const searches: SourceSearch[] = [];
    if (zoteroEnabled) {
      searches.push({ source: "Zotero", promise: safeSearch(() => searchZoteroLocal(options), "Zotero", errors, run) });
    }
    const externalOptions = { ...options, query: stripCompanyForms(options.query) };
    searches.push(...buildSearches(enabledSources, externalOptions, errors, true, run));
    const results = await awaitSources(searches);
    collectResults(results, searches, allResults, sourceCounts);
    // The count is of the library hits that are listed: fielded constraints drop some
    const inLibrary = zoteroEnabled ? results[0]?.results.filter(p => matchesAdvanced(p, options)).length : 0;
    if (inLibrary) sourceCounts.Zotero = inLibrary;
    else delete sourceCounts.Zotero;
  }

  const outcome = stable(buildOutcome(allResults, sourceCounts, errors, start, effectiveQuery, options, doiFallback));
  const onlineOff = detection.type === "KEYWORD" && outcome.papers.length === 0 &&
    !EXTERNAL_SOURCES.some(s => (options.sources ?? ALL_SOURCES).includes(s));
  const refused = [...declined].join(", ") || undefined;
  return {
    ...outcome, lookup, refused, onlineOff, consented: access.consented(),
    unconfigured: unconfigured.length ? unconfigured : undefined,
  };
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
  options: OrchestratorOptions,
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
    options.documentContext ?? options.prioritizedItemIds,
    exactMatcher(options.fields?.identifier || options.query),
  );

  return {
    papers: ranked,
    totalCount: ranked.length,
    sourceCounts,
    searchTimeMs: Date.now() - start,
    errors: errors.slice(),
    localSufficient: ranked.length > 0 && ranked.every(p => p.sources.includes("Zotero")),
    doiFallback,
  };
}

/**
 * A merged record takes the id of whichever source comes first, so one that
 * answers late would rename a row the user has already ticked. The id first
 * shown for a work stays for the whole search.
 */
function stableIds() {
  const known = new Map<string, string>();
  return <T extends { papers: PaperResult[] }>(outcome: T): T => {
    const taken = new Set<string>();
    const papers = outcome.papers.map(paper => {
      const item = getPaperZoteroItemId(paper);
      const keys = [
        item ? "item:" + item : "",
        paper.doi ? "doi:" + paper.doi.toLowerCase() : "",
        paper.pmid ? "pmid:" + paper.pmid : "",
        "id:" + paper.id,
        item || paper.doi || paper.pmid ? "" : `title:${normalizeForSearch(paper.title)}|${paper.year}`,
      ].filter(Boolean);
      const id = keys.map(k => known.get(k)).find(k => k !== undefined && !taken.has(k)) ?? paper.id;
      taken.add(id);
      for (const key of keys) if (!known.has(key)) known.set(key, id);
      return id === paper.id ? paper : { ...paper, id };
    });
    return { ...outcome, papers };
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
  run: Run,
): SourceSearch[] {
  const enabledSources = new Set(options.sources ?? ALL_SOURCES);
  const sources: Array<{ source: string; run: () => Promise<SearchResponse> }> = [];

  if (enabledSources.has("Zotero")) {
    sources.push({ source: "Zotero", run: () => searchZoteroLocal(localOptions) });
  }
  sources.push(...externals);

  return sources.map(({ source, run: ask }) => ({
    source,
    promise: safeSearch(ask, source, errors, run),
  }));
}

/** Build search promises for sources (optionally excluding Zotero) */
function buildSearches(
  enabledSources: Set<string>,
  options: SearchOptions,
  errors: Array<{ source: string; error: string }>,
  externalOnly = false,
  run?: Run,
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
    OpenAIRE: () => searchOpenAIRE(options),
    // DataCite is asked only for a DOI that nobody else holds
  };

  const sourcesToSearch = externalOnly ? EXTERNAL_SOURCES : ALL_SOURCES;
  const searches: SourceSearch[] = [];

  for (const source of sourcesToSearch) {
    if (enabledSources.has(source) && searchMap[source]) {
      searches.push({
        promise: safeSearch(searchMap[source], source, errors, run),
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

/** What the sources of one search share */
interface Run {
  signal?: CancelSignal;
  onWait?: (source: string, waiting: boolean) => void;
  unconfigured?: string[];
}

/** Statuses worth one more try, and how long to leave the source before it */
const RETRY_AFTER_MS: Record<string, number> = { "429": 3000, "502": 1000, "503": 1000, "504": 1000 };

function pause(ms: number, signal?: CancelSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

async function safeSearch(
  fn: () => Promise<SearchResponse>,
  source: string,
  errors: Array<{ source: string; error: string }>,
  run: Run = {},
): Promise<SearchResponse | null> {
  const { signal, onWait } = run;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return null;
    const scope: RequestScope = { signal, urls: [] };
    // An answer that turned out wrong or incomplete must be asked for again
    const forget = () => scope.urls.forEach(dropCached);
    try {
      const result: SearchResponse & { unconfigured?: boolean } = await inScope(scope, fn);
      if (result?.unconfigured) {
        run.unconfigured?.push(source);
        return null;
      }
      if (typeof Zotero !== "undefined") {
        Zotero.log("[InstantCite] " + source + " returned " + result.results.length + " results");
      }
      // Nothing to show for it, but the search did not cover this source
      if (result?.notice) forget();
      if (result?.notice && source !== "Web") errors.push({ source, error: result.notice });
      return result;
    } catch (err) {
      forget();
      // Given up, not failed
      if (signal?.aborted || err instanceof RequestCancelled) return null;
      const message = err instanceof Error ? err.message : String(err);
      const status = statusOf(message);
      const wait = RETRY_AFTER_MS[status ?? ""];
      if (attempt === 0 && wait) {
        if (typeof Zotero !== "undefined") {
          Zotero.log("[InstantCite] " + source + " answered " + status + ", trying once more...");
        }
        if (status === "429") onWait?.(source, true);
        await pause(wait, signal);
        if (status === "429") onWait?.(source, false);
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

export interface LookupOptions {
  sources?: string[];
  signal?: CancelSignal;
  askConsent?: AskConsent;
  /** Called for a value as soon as it has an answer; not `final` while a service may still add to it */
  onAnswer?: (value: string, answer: LookupResult, final: boolean) => void;
}

export interface LookupResult {
  results: PaperResult[];
  /** Sources that did not answer: an empty result is then not a proof of absence */
  failed: string[];
  /** Sources that were needed, switched off and not allowed, comma separated */
  refused?: string;
}

/** Ask the online sources for one identifier; no text search stands in for it. */
export async function lookupIdentifier(kind: IdentifierKind, value: string, options: LookupOptions = {}): Promise<LookupResult> {
  return (await lookupIdentifiers(kind, [value], options)).get(value)!;
}

/**
 * The same for a list, in as few requests as the services allow, with one
 * question about sources that are off. Rejects only when `signal` aborts.
 */
export async function lookupIdentifiers(
  kind: IdentifierKind,
  values: string[],
  options: LookupOptions = {},
): Promise<Map<string, LookupResult>> {
  const { signal } = options;
  const enabled = new Set(options.sources ?? ALL_SOURCES);
  const found = new Map<string, { results: PaperResult[]; failed: Set<string> }>(
    values.map(v => [v, { results: [], failed: new Set<string>() }]));
  let refused: string | undefined;

  /** One request about `wanted`; what it returns goes only to the values it matches exactly */
  const ask = async (
    source: string,
    wanted: string[],
    run: () => Promise<SearchResponse>,
    matches: (paper: PaperResult, value: string) => boolean = () => true,
  ) => {
    const errors: Array<{ source: string; error: string }> = [];
    const answer = await safeSearch(run, source, errors, { signal });
    for (const value of wanted) {
      const entry = found.get(value)!;
      if (errors.some(e => !isNotFoundError(new Error(e.error)))) entry.failed.add(source);
      entry.results.push(...(answer?.results ?? []).filter(p => matches(p, value)));
    }
  };
  const each = (source: string, wanted: string[], run: (value: string) => Promise<SearchResponse>,
    matches?: (paper: PaperResult, value: string) => boolean) =>
    Promise.all(wanted.map(value => ask(source, [value], () => run(value), matches)));
  const inChunks = (wanted: string[]) =>
    Array.from({ length: Math.ceil(wanted.length / DOI_BATCH_SIZE) },
      (_, i) => wanted.slice(i * DOI_BATCH_SIZE, (i + 1) * DOI_BATCH_SIZE));
  const answerOf = (value: string): LookupResult => {
    const entry = found.get(value)!;
    return { results: deduplicateResults(entry.results, kind === "ISBN"), failed: [...entry.failed], refused };
  };

  /** Those of `sources` that are on; else the first one if the user agrees */
  const allowed = (sources: string[]): string[] => {
    const on = sources.filter(s => enabled.has(s));
    if (on.length > 0) return on;
    const access = new SourceAccess(sources, options.askConsent ?? (() => false));
    if (access.require("Looking up these identifiers", [{ source: sources[0], why: `look up the ${kind}` }])) {
      return [sources[0]];
    }
    refused = sources[0];
    return [];
  };

  const pubmed = (wanted: string[], tag: "doi" | "pmid", matches: (p: PaperResult, v: string) => boolean) => {
    if (wanted.length === 1) {
      return ask("PubMed", wanted, () => searchPubMed({ query: wanted[0] }), matches);
    }
    return Promise.all(inChunks(wanted).map(chunk => ask("PubMed", chunk, () => searchPubMed({
      query: chunk.map(v => `"${v.replace(/"/g, "")}"[${tag}]`).join(" OR "),
      maxResults: 100,
    }), matches)));
  };

  if (kind === "DOI") {
    const sources = allowed(["CrossRef", "PubMed"]);
    const exact = (p: PaperResult, v: string) => isExactMatch(p, "DOI", v);
    const work: Array<Promise<unknown>> = [];
    if (sources.includes("CrossRef")) {
      // A comma would split the filter of a batch
      const batch = values.filter(v => !v.includes(","));
      if (batch.length > 1) work.push(...inChunks(batch).map(async chunk => {
        // A failed batch decides nothing: each DOI is then asked for by itself
        await ask("CrossRef", chunk, async () => {
          const records = await lookupCrossRefDOIBatch(chunk);
          return { source: "CrossRef", results: [...records.values()], totalCount: records.size, searchTimeMs: 0 };
        }, exact);
        for (const v of chunk) {
          found.get(v)!.failed.delete("CrossRef");
          if (!signal?.aborted && found.get(v)!.results.length) options.onAnswer?.(v, answerOf(v), false);
        }
      }));
    }
    if (sources.includes("PubMed")) work.push(pubmed(values, "doi", exact));
    await Promise.all(work);
    // The rest one by one: a slow one holds back nobody else
    const inBatch = (v: string) => found.get(v)!.results.some(p => p.sources.includes("CrossRef"));
    await Promise.all(values.map(async (v) => {
      // A batch can come back short: only the single record says it is not there
      if (sources.includes("CrossRef") && !inBatch(v)) await ask("CrossRef", [v], () => lookupCrossRefDOI(v), exact);
      for (const [source, lookup] of [["DataCite", lookupDataCiteDoi], ["OpenAIRE", lookupOpenAIREDoi]] as const) {
        if (enabled.has(source) && found.get(v)!.results.length === 0) await ask(source, [v], () => lookup(v), exact);
      }
      if (!signal?.aborted) options.onAnswer?.(v, answerOf(v), true);
    }));
  } else if (kind === "PMID") {
    if (allowed(["PubMed"]).length) await pubmed(values, "pmid", (p, v) => isExactMatch(p, "PMID", v));
  } else if (kind === "PMCID") {
    if (allowed(["EuropePMC"]).length) {
      await each("EuropePMC", values,
        v => searchEuropePMC({ query: `PMCID:${v.toUpperCase().replace(/[^A-Z0-9]/g, "")}`, maxResults: 2 }),
        (p, v) => isExactMatch(p, "PMCID", v));
    }
  } else if (kind === "URL") {
    await Promise.all(values.map(async (url) => {
      const { pii } = identifiersFromURL(url);
      if (pii && enabled.has("CrossRef")) await ask("CrossRef", [url], () => lookupCrossRefPII(pii));
      if (found.get(url)!.results.length || signal?.aborted) return;
      const owner = serviceOfPage(url);
      if (owner && !enabled.has(owner)) {
        refused = owner;
        return;
      }
      await ask("Web", [url], async () => {
        const answer = await translateWebPage(url, { allows: source => enabled.has(source), ask: () => false });
        return { ...answer, results: answer.results.map(p => ({ ...p, unverified: answer.notice })) };
      });
    }));
  } else {
    const catalogues = { OpenLibrary: searchOpenLibrary, BCUB: searchBCUB, CrossRef: searchCrossRef };
    await Promise.all(allowed(Object.keys(catalogues)).map(source =>
      each(source, values, v => catalogues[source as keyof typeof catalogues]({ query: v }))));
  }

  if (signal?.aborted) throw new RequestCancelled();
  return new Map(values.map(v => [v, answerOf(v)]));
}
