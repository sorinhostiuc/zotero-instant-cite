/**
 * Which outside services an operation may contact. A service whose source is
 * switched off is only contacted after the user agrees, for that operation
 * alone; the saved selection is never changed.
 */
import { getDisabledSources } from "./preferences";

// Gecko's global, which the project's typings lack; only what is used here
declare const Services: {
  prompt?: {
    confirm(parent: unknown, title: string, text: string): boolean;
    alert(parent: unknown, title: string, text: string): void;
  };
  wm?: { getMostRecentWindow(type: null): unknown };
};

export interface Need {
  source: string;
  /** What the service is needed for, completing "to ..." */
  why: string;
}

export type AskConsent = (operation: string, needs: Need[]) => boolean;

/** Services without a switch of their own, and the sources they follow */
const FOLLOWS: Record<string, string[]> = {
  GoogleBooks: ["OpenLibrary"],
  SemanticScholar: ["PubMed", "OpenAlex", "EuropePMC", "CrossRef"],
};

export class SourceAccess {
  private readonly disabled: Set<string>;
  private readonly granted = new Set<string>();

  constructor(disabled: Iterable<string> = getDisabledSources(), private readonly ask: AskConsent = askUser) {
    this.disabled = new Set(disabled);
  }

  /** Sources that are off but were allowed for this operation. */
  consented(): string[] {
    return [...this.granted];
  }

  allows(source: string): boolean {
    return (FOLLOWS[source] ?? [source]).every(s => !this.disabled.has(s) || this.granted.has(s));
  }

  /** One question for everything the operation lacks; true when all of it may be used. */
  require(operation: string, needs: Need[]): boolean {
    const missing = needs.filter((n, i) =>
      !this.allows(n.source) && needs.findIndex(m => m.source === n.source) === i);
    if (missing.length === 0) return true;
    if (!this.ask(operation, missing)) return false;
    for (const need of missing) this.granted.add(need.source);
    return true;
  }

  /** One question for the uses no source that is on can serve. */
  requireUses(operation: string, uses: Use[]): boolean {
    return this.require(operation, this.lacking(uses));
  }

  lacking(uses: Use[]): Need[] {
    return uses.filter(u => !u.sources.some(s => this.allows(s))).map(u => ({ source: u.sources[0], why: u.why }));
  }

  /** The lookup itself when its source may be used, an empty answer otherwise. */
  gate<A, R>(source: string, lookup: (query: A) => Promise<R>): (query: A) => Promise<R | { results: never[] }> {
    return query => this.allows(source) ? lookup(query) : Promise.resolve({ results: [] as never[] });
  }
}

/**
 * Ask for what a library tool needs. After a no, the tool goes on when one of
 * `others` is on and says what it leaves out; otherwise nothing is done.
 */
export function consentOrSay(access: SourceAccess, operation: string, uses: Use[], others: string[] = []): boolean {
  const refused = access.lacking(uses).map(n => n.source);
  if (access.requireUses(operation, uses)) return true;
  const goOn = others.some(source => access.allows(source));
  const said = refusalMessage([...new Set(refused)]);
  Services.prompt?.alert(
    Services.wm?.getMostRecentWindow(null) ?? null,
    `Instant Cite: ${operation}`,
    goOn ? `${said}. The rest goes on with the sources that are on.` : `Nothing was looked up or changed: ${said}.`,
  );
  return goOn;
}

export interface Use {
  /** Any of these can do the job; the first is the one asked for */
  sources: string[];
  why: string;
}

/** What looking one library item up takes, by the identifier it will be looked up by. */
export function useFor(work: { doi?: string; pmid?: string; isbn?: string; title?: string }, isBook: boolean): Use[] {
  if (work.doi) return [{ sources: ["CrossRef"], why: "look up DOIs" }];
  if (work.pmid) return [{ sources: ["PubMed", "EuropePMC"], why: "look up PMIDs" }];
  if (work.isbn && isBook) return [{ sources: ["OpenLibrary"], why: "look up books by ISBN (Google Books too)" }];
  if (work.title) return [{ sources: ["CrossRef", "EuropePMC"], why: "search by title" }];
  return [];
}

export function refusalMessage(sources: string[]): string {
  return `${sources.join(", ")} ${sources.length > 1 ? "are" : "is"} switched off and you did not allow it`;
}

/** Ask over the window the operation belongs to; nothing is asked or used once it is gone. */
export function askFrom(win: unknown, stale: () => boolean = () => false): AskConsent {
  const gone = () => !!(win as { closed?: boolean } | null)?.closed || stale();
  return (operation, needs) => !gone() && askUser(operation, needs, win) && !gone();
}

/** Without a way to ask, the answer is no. */
export function askUser(operation: string, needs: Need[], parent?: unknown): boolean {
  if (typeof Services === "undefined" || !Services.prompt) return false;
  const lines = needs.map(n => `- ${n.source}, to ${n.why}`).join("\n");
  return Services.prompt.confirm(
    parent ?? Services.wm?.getMostRecentWindow(null) ?? null,
    "Instant Cite: source switched off",
    `${operation} needs services you have switched off:\n\n${lines}\n\n` +
      "Contact them for this operation only? Your source settings stay as they are.",
  );
}
