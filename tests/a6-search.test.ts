import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCanceller, fetchJSON, RequestCancelled, shutdownRequests } from "../src/modules/api/base-client";
import { cacheKey, clearCache, getCached, putCached } from "../src/modules/api/cache";
import { searchCourtListener } from "../src/modules/api/courtlistener";
import { lookupIdentifier, lookupIdentifiers, orchestrateSearch, type SearchProgress } from "../src/modules/search-orchestrator";
import { describeError, describeOutcome } from "../src/modules/utils/outcome";

const ok = (body: unknown) => ({ status: 200, statusText: "OK", responseText: typeof body === "string" ? body : JSON.stringify(body) });
const fail = (status: number, retryAfter?: number) => Object.assign(new Error(`HTTP GET x failed with status code ${status}`),
  { xmlhttp: { getResponseHeader: () => retryAfter ? String(retryAfter) : null } });
let prefs: Record<string, unknown> = {};
let local: any[] = [];
type Handler = (url: string, options: any) => any;
function http(handler: Handler) {
  const request = vi.fn(async (_method: string, url: string, options: any) => handler(url, options));
  vi.stubGlobal("Zotero", { HTTP: { request }, Prefs: { get: (k: string) => prefs[k] }, log: () => {} });
  return request;
}
vi.mock("../src/modules/api/zotero-local", () => ({
  searchZoteroLocal: vi.fn(async () => ({ source: "Zotero", results: local, totalCount: local.length, searchTimeMs: 1 })),
}));

const record = (DOI: string, title = "Forensic autopsy findings") =>
  ({ DOI, title: [title], type: "journal-article", author: [{ family: "Online", given: "D" }], issued: { "date-parts": [[2020]] } });

beforeEach(() => { prefs = {}; local = []; shutdownRequests(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("cache", () => {
  it("answers the same address once, whoever asks, and keeps no secret in its key", async () => {
    const request = http(() => ok({ n: 1 }));
    await fetchJSON("https://example.org/a?q=x&mailto=a@b.c");
    expect(await fetchJSON("https://example.org/a?q=x&mailto=d@e.f")).toEqual({ n: 1 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(cacheKey("https://e.org/a?api_key=s&q=x&token=t")).toBe("https://e.org/a?q=x");
  });

  it("keeps neither errors nor replies that cannot be read", async () => {
    let n = 0;
    const request = http(() => { if (++n === 1) throw fail(500); return n === 2 ? ok("{broken") : ok({ n }); });
    await expect(fetchJSON("https://example.org/b")).rejects.toThrow(/500/);
    await expect(fetchJSON("https://example.org/b")).rejects.toThrow(/parse/);
    expect(await fetchJSON("https://example.org/b")).toEqual({ n: 3 });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("expires, is limited, and is emptied at shutdown", () => {
    vi.useFakeTimers();
    putCached("https://e.org/1", "x");
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(getCached("https://e.org/1")).toBeUndefined();
    for (let i = 0; i < 101; i++) putCached("https://e.org/n" + i, "x");
    expect(getCached("https://e.org/n0")).toBeUndefined();
    expect(getCached("https://e.org/n100")).toBe("x");
    shutdownRequests();
    expect(getCached("https://e.org/n100")).toBeUndefined();
    clearCache();
  });

  it("forgets an answer the source client refused", async () => {
    let n = 0;
    const request = http(() => ok(++n === 1 ? { error: "try later" } : { resultList: { result: [] } }));
    await orchestrateSearch({ query: "forensic", sources: ["EuropePMC"] });
    const second = await orchestrateSearch({ query: "forensic", sources: ["EuropePMC"] });
    expect(request).toHaveBeenCalledTimes(2);
    expect(second.errors).toEqual([]);
  });
});

/** A request that only ends when it is cancelled */
function hanging() {
  const cancelled = vi.fn();
  const request = http((_url, options) => new Promise((_resolve, reject) => {
    options.cancellerReceiver(() => { cancelled(); reject(new Error("cancelled by Zotero")); });
  }));
  return { request, cancelled };
}

describe("cancellation", () => {
  it("cancels the request itself when the signal aborts", async () => {
    const { request, cancelled } = hanging();
    const control = createCanceller();
    const running = fetchJSON("https://example.org/c", 15000, { signal: control.signal });
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    control.abort();
    await expect(running).rejects.toBeInstanceOf(RequestCancelled);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it.each(["signal", "cancelled"])("stops the sources of a search given up (%s), with no error and no progress", async how => {
    const { request, cancelled } = hanging();
    const control = createCanceller();
    let gone = false;
    const progress = vi.fn();
    const running = orchestrateSearch(
      { query: "forensic autopsy", sources: ["CrossRef", "OpenAlex"], signal: control.signal }, progress, undefined, () => gone);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    if (how === "signal") control.abort(); else gone = true;
    expect((await running).errors).toEqual([]);
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect(progress).not.toHaveBeenCalled();
  });
});

describe("limits, timeouts and a service that is down", () => {
  it("starts no more requests in a second than the service takes", async () => {
    vi.useFakeTimers();
    const request = http(() => ok({}));
    const all = Array.from({ length: 5 }, (_, i) => fetchJSON("https://eutils.ncbi.nlm.nih.gov/x?" + i));
    await vi.advanceTimersByTimeAsync(10);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1100);
    expect(request).toHaveBeenCalledTimes(5);
    await Promise.all(all);
  });

  it("says so instead of waiting out CourtListener's five a minute", async () => {
    const request = http(() => ok({}));
    for (let i = 0; i < 5; i++) await fetchJSON("https://www.courtlistener.com/x?" + i);
    await expect(fetchJSON("https://www.courtlistener.com/x?5")).rejects.toThrow(/HTTP 429/);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("leaves a service alone after three failures, and tries it again later", async () => {
    vi.useFakeTimers();
    let down = true;
    const request = http(() => { if (down) throw fail(500); return ok({}); });
    for (let i = 0; i < 3; i++) {
      const failing = expect(fetchJSON("https://doaj.org/x?" + i)).rejects.toThrow(/500/);
      await vi.advanceTimersByTimeAsync(1100); // two a second
      await failing;
    }
    const skipped = fetchJSON("https://doaj.org/x?3");
    await expect(skipped).rejects.toThrow(/skipped after repeated failures/);
    expect(describeError("doaj.org skipped after repeated failures")).toBe("not asked for a moment after repeated failures");
    expect(request).toHaveBeenCalledTimes(3);
    down = false;
    await vi.advanceTimersByTimeAsync(31000);
    await fetchJSON("https://doaj.org/x?4");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("does not count a 404 against a service", async () => {
    const request = http(() => { throw fail(404); });
    for (let i = 0; i < 5; i++) await expect(fetchJSON("https://doaj.org/y?" + i)).rejects.toThrow(/404/);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("gives up after the time allowed even if Zotero still waits", async () => {
    vi.useFakeTimers();
    hanging();
    const running = expect(fetchJSON("https://example.org/t", 2000)).rejects.toThrow(/timeout/);
    await vi.advanceTimersByTimeAsync(3100);
    await running;
  });

  it("tries a 503 once more, and a source that stays down blocks the tick of a single result", async () => {
    vi.useFakeTimers();
    const request = http(url => {
      if (url.includes("openalex")) throw fail(503);
      return ok({ message: { items: [record("10.1/a")], "total-results": 1 } });
    });
    const running = orchestrateSearch({ query: "forensic autopsy", sources: ["CrossRef", "OpenAlex"] });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await running;
    expect(request.mock.calls.filter(c => c[1].includes("openalex"))).toHaveLength(2);
    expect(result.papers).toHaveLength(1);
    expect(result.errors.map(e => e.source)).toEqual(["OpenAlex"]);
  });
});

describe("CourtListener without a token", () => {
  it("is not asked and is not a failure", async () => {
    const request = http(() => ok({ message: { items: [record("10.1/a")], "total-results": 1 } }));
    const result = await orchestrateSearch({ query: "forensic autopsy", sources: ["CrossRef", "CourtListener"] });
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.errors).toEqual([]);
    expect(result.unconfigured).toEqual(["CourtListener"]);
    expect(result.sourceCounts).not.toHaveProperty("CourtListener");
    expect(describeOutcome({ unconfigured: ["CourtListener"], papers: [] })).toMatch(/needs a free API token/);
  });

  it("sends the token in a header, and a refused token is a failure", async () => {
    prefs["InstantCite.courtListenerToken"] = "abc";
    const request = http(() => { throw fail(401); });
    const result = await orchestrateSearch({ query: "miranda", sources: ["CourtListener"] });
    expect(request.mock.calls[0][2].headers.Authorization).toBe("Token abc");
    expect(request.mock.calls[0][1]).not.toContain("abc");
    expect(result.errors.map(e => e.source)).toEqual(["CourtListener"]);
  });

  it("asks nothing without one", async () => {
    const request = http(() => ok({}));
    expect((await searchCourtListener({ query: "miranda" })).results).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the library and the internet", () => {
  const item = (id: number, title: string, doi?: string) => ({
    id: "zotero-local:" + id, title, authors: [], year: 2020, doi, isOpenAccess: false, sources: ["Zotero"], _zoteroItemId: id,
  });

  it("shows a good library hit at once and still searches online", async () => {
    local = [item(1, "Forensic autopsy findings")];
    const updates: SearchProgress[] = [];
    http(() => ok({ message: { items: [record("10.1/b", "Forensic autopsy elsewhere")], "total-results": 1 } }));
    const result = await orchestrateSearch({ query: "forensic autopsy", sources: ["Zotero", "CrossRef"] }, p => updates.push(p));
    expect(updates[0].papers.map(p => p.id)).toEqual(["zotero-local:1"]);
    expect(updates[0].pending).toEqual(["CrossRef"]);
    expect(result.papers).toHaveLength(2);
    expect(result.localSufficient).toBe(false);
  });

  it("keeps the id first shown when an earlier source answers later", async () => {
    // EuropePMC comes before CrossRef in source order
    let answerEPMC!: (v: unknown) => void;
    http(url => url.includes("crossref")
      ? ok({ message: { items: [record("10.1/c")], "total-results": 1 } })
      : new Promise(r => { answerEPMC = r; }));
    const updates: SearchProgress[] = [];
    const running = orchestrateSearch({ query: "forensic autopsy", sources: ["EuropePMC", "CrossRef"] }, p => updates.push(p));
    await vi.waitFor(() => expect(updates.at(-1)?.papers).toHaveLength(1));
    const first = updates.at(-1)!.papers[0].id;
    answerEPMC(ok({ resultList: { result: [{ id: "9", doi: "10.1/C", title: "Forensic autopsy findings", pubYear: "2020" }] } }));
    const result = await running;
    expect(result.papers).toHaveLength(1);
    expect(result.papers[0].sources).toEqual(["EuropePMC", "CrossRef"]);
    expect(result.papers[0].id).toBe(first);
  });

  it("keeps cited works first from a document context", async () => {
    local = [item(1, "Forensic autopsy one"), item(2, "Forensic autopsy two")];
    http(() => ok({}));
    const cited = { itemId: 2, count: 1, lastIndex: 0, title: "Forensic autopsy two", authors: [] };
    const documentContext = { status: "ready" as const, works: [cited], itemIds: new Set([2]),
      find: (p: any) => p._zoteroItemId === 2 ? cited : undefined };
    const result = await orchestrateSearch({ query: "forensic autopsy", sources: ["Zotero"], documentContext });
    expect(result.papers.map(p => p.id)).toEqual(["zotero-local:2", "zotero-local:1"]);
  });
});

describe("lookupIdentifiers", () => {
  const xml = (dois: string[]) => "<PubmedArticleSet>" + dois.map((d, i) =>
    `<PubmedArticle><MedlineCitation><PMID>${i + 1}</PMID><Article><ArticleTitle>Forensic autopsy findings</ArticleTitle></Article></MedlineCitation>` +
    `<PubmedData><ArticleIdList><ArticleId IdType="doi">${d}</ArticleId></ArticleIdList></PubmedData></PubmedArticle>`).join("") + "</PubmedArticleSet>";

  it("asks a list in one request per service and gives each DOI only its own record", async () => {
    const { JSDOM } = await import("jsdom");
    vi.stubGlobal("DOMParser", new JSDOM("").window.DOMParser);
    const request = http(url => {
      if (url.includes("/works?")) return ok({ message: { items: [record("10.1000/a"), record("10.1000/zz")] } });
      if (url.includes("/works/")) throw fail(404);
      if (url.includes("esearch")) return ok({ esearchresult: { idlist: ["1"], count: "1" } });
      return ok(xml(["10.1000/A"]));
    });
    const found = await lookupIdentifiers("DOI", ["10.1000/a", "10.1000/b"], { sources: ["CrossRef", "PubMed"] });
    const [a, b] = [found.get("10.1000/a")!, found.get("10.1000/b")!];
    expect(a.results).toHaveLength(1);
    expect(a.results[0].sources.sort()).toEqual(["CrossRef", "PubMed"]);
    expect(b).toEqual({ results: [], failed: [], refused: undefined });
    const urls = request.mock.calls.map(c => decodeURIComponent(c[1]));
    expect(urls.filter(u => u.includes("esearch"))).toHaveLength(1);
    expect(urls.find(u => u.includes("esearch"))).toContain('"10.1000/a"[doi] OR "10.1000/b"[doi]');
    // The one the batch missed is asked for by itself
    expect(urls.filter(u => u.includes("/works/"))).toHaveLength(1);
  });

  it("names a source that did not answer, and falls back to single requests after a failed batch", async () => {
    http(url => {
      if (url.includes("/works?")) throw fail(500);
      const doi = decodeURIComponent(url.match(/works\/([^?]+)/)![1]);
      if (doi === "10.1000/b") throw fail(500);
      return ok({ message: record(doi) });
    });
    const found = await lookupIdentifiers("DOI", ["10.1000/a", "10.1000/b"], { sources: ["CrossRef"] });
    expect(found.get("10.1000/a")!.failed).toEqual([]);
    expect(found.get("10.1000/a")!.results).toHaveLength(1);
    expect(found.get("10.1000/b")!.failed).toEqual(["CrossRef"]);
  });

  it("asks once about sources that are off, and nothing after a no", async () => {
    const request = http(() => ok({}));
    const askConsent = vi.fn(() => false);
    const found = await lookupIdentifier("DOI", "10.1000/a", { sources: ["Zotero"], askConsent });
    expect(found).toEqual({ results: [], failed: [], refused: "CrossRef" });
    expect(askConsent).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects when cancelled", async () => {
    hanging();
    const control = createCanceller();
    const running = lookupIdentifier("DOI", "10.1000/a", { sources: ["CrossRef"], signal: control.signal });
    control.abort();
    await expect(running).rejects.toBeInstanceOf(RequestCancelled);
  });
});
