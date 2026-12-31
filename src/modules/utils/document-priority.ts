import type { PaperResult } from "../api/types";
import type { CitedWork, DocumentContext } from "../contracts";
import { isExactMatch } from "./match";
import { detectQueryType } from "./query-detector";
import { identifiersFromURL } from "./url-identifiers";

export function getPaperZoteroItemId(paper: PaperResult): number | null {
  const raw = (paper as any)._zoteroItemId;
  const id = typeof raw === "number" ? raw : parseInt(String(raw ?? ""), 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * Provenance tiers, lowest first. This is a hard ordering: a result from a
 * lower tier always outranks one from a higher tier, no matter its relevance
 * score. Relevance only decides the order *inside* a tier.
 */
enum Tier { Exact, Document, Library, External }

/** Scores this close say nothing about which work is meant (a word of the query in the title weighs more) */
const CLOSE_SCORES = 10;

/**
 * Order results as: carrying the identifier searched for → cited in the current
 * document → in the local library → everything else. Stable, so whatever
 * ranking produced `papers` survives within each tier; only among cited works
 * that are about equally relevant do the recent and the often cited come first.
 */
export function sortByProvenance<T extends PaperResult>(
  papers: T[],
  context?: DocumentContext | Set<number>,
  isExact?: (paper: PaperResult) => boolean,
): T[] {
  const works = new Map<T, CitedWork>();
  const tierOf = (paper: T): Tier => {
    const id = getPaperZoteroItemId(paper);
    const work = context && "find" in context ? context.find(paper) : undefined;
    if (work) works.set(paper, work);
    if (isExact?.(paper)) return Tier.Exact;
    if (work || (id && context instanceof Set && context.has(id))) return Tier.Document;
    return id || paper.sources.includes("Zotero") ? Tier.Library : Tier.External;
  };
  const tiers: T[][] = [[], [], [], []];
  for (const paper of papers) tiers[tierOf(paper)].push(paper);
  const last = Math.max(1, ...[...works.values()].map(w => w.lastIndex));
  // Cited twice as often weighs as much as half of the document
  tiers[Tier.Document] = byUse(tiers[Tier.Document], paper => {
    const work = works.get(paper);
    return work ? work.lastIndex / last + Math.log2(Math.max(1, work.count)) / 2 : 0;
  });
  return tiers.flat();
}

/** Only a list that is in the order of relevance is touched: not one sorted by year, nor one without scores */
function byUse<T extends PaperResult>(papers: T[], use: (paper: T) => number): T[] {
  const scores = papers.map(p => p.relevanceScore);
  if (scores.some((s, i) => s === undefined || (i > 0 && s > scores[i - 1]!))) return papers;
  const groups: T[][] = [];
  for (const paper of papers) {
    const group = groups[groups.length - 1];
    if (group && group[0].relevanceScore! - paper.relevanceScore! <= CLOSE_SCORES) group.push(paper);
    else groups.push([paper]);
  }
  return groups.flatMap(group => group.sort((a, b) => use(b) - use(a)));
}

/** Tells which results carry exactly the identifier searched for; undefined when the text is not one */
export function exactMatcher(query: string): ((paper: PaperResult) => boolean) | undefined {
  let { type, value } = detectQueryType(query);
  if (type === "URL") {
    const { doi, pmid, openalexId } = identifiersFromURL(value);
    if (doi) [type, value] = ["DOI", doi];
    else if (pmid) [type, value] = ["PMID", pmid];
    else if (openalexId) [type, value] = ["OPENALEX_ID", openalexId];
  }
  if (type === "DOI" || type === "PMID" || type === "ISBN") {
    const kind = type;
    return p => isExactMatch(p, kind, value);
  }
  if (type === "OPENALEX_ID") return p => p.openalexId?.toLowerCase() === value.toLowerCase();
  return undefined;
}
