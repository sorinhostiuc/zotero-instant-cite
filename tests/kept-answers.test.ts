import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCanceller, inScope, shutdownRequests } from "../src/modules/api/base-client";
import { searchBCUB } from "../src/modules/api/bcub";
import { searchEurLex } from "../src/modules/api/eurlex";
import { orchestrateSearch } from "../src/modules/search-orchestrator";
import hovers from "./fixtures/bcub-hovers.json";

const LIST = readFileSync("tests/fixtures/bcub-navigate-list.txt", "utf8");
const NAV = (text: string) => `<span id="navigationMessage">\n${text}</span>`;
const callback = (id: number, value: string) => `dwr.engine.remote.handleCallback("0","${id}",${JSON.stringify(value)});`;
const ACT = { results: { bindings: [{ title: { value: "Regulation (EU) 2016/679 of 27 April 2016" }, work: { value: "http://publications.europa.eu/resource/cellar/x" } }] } };

let asked: string[], disposed: number, stopped: number, options: any[];
let reply: (url: string, options: any) => unknown;

function bcub(url: string, { body }: any): string {
  if (url.includes("search.do")) return NAV("1-10 din 43");
  if (url.includes("generateId")) return callback(0, "SID");
  if (url.includes("navigateList")) return LIST;
  const n = (body.match(/getHoverDetail/g) ?? []).length;
  return Array.from({ length: n }, (_, i) => callback(i, hovers[i % hovers.length].html)).join("\n");
}

beforeEach(() => {
  shutdownRequests();
  asked = []; options = []; disposed = 0; stopped = 0;
  (globalThis as any).Zotero = {
    log: () => {},
    Prefs: { get: () => undefined },
    HTTP: {
      newCookieContext: () => ({ id: 7, dispose: () => { disposed++; } }),
      request: vi.fn(async (method: string, url: string, o: any) => {
        asked.push(method + " " + url);
        options.push(o);
        o.cancellerReceiver?.(() => { stopped++; });
        return { status: 200, statusText: "OK", responseText: await reply(url, o) };
      }),
    },
  };
});

describe("EUR-Lex", () => {
  beforeEach(() => { reply = () => JSON.stringify(ACT); });

  it("is asked once for the same words, and the years are chosen from what it said", async () => {
    const first = await searchEurLex({ query: "data protection" });
    expect(first.results.map(r => r.year)).toEqual([2016]);
    expect((await searchEurLex({ query: "data protection", yearFrom: 2020 })).results).toEqual([]);
    expect((await searchEurLex({ query: "data protection" })).results).toEqual(first.results);
    expect(asked).toEqual(["POST https://publications.europa.eu/webapi/rdf/sparql"]);
    expect(options[0].body).toContain("query=PREFIX");
    expect(options[0].headers).toMatchObject({ "Content-Type": "application/x-www-form-urlencoded", Accept: "application/sparql-results+json" });
    await searchEurLex({ query: "consumer rights" });
    expect(asked).toHaveLength(2);
  });

  it("does not keep a reply that cannot be read", async () => {
    reply = () => "<html>busy</html>";
    await expect(searchEurLex({ query: "data protection" })).rejects.toThrow();
    reply = () => JSON.stringify(ACT);
    expect((await searchEurLex({ query: "data protection" })).results).toHaveLength(1);
  });

  it.each([{ error: "timeout" }, { head: {} }, null])("does not take an error for no results: %j", async (wrong) => {
    const run = () => orchestrateSearch({ query: "data protection", sources: ["EUR-Lex"], maxResults: 10 });
    reply = () => JSON.stringify(wrong);
    expect((await run()).errors.map(e => e.source)).toEqual(["EUR-Lex"]);
    reply = () => JSON.stringify(ACT);
    expect((await run()).papers).toHaveLength(1);
  });

  it("stops its request when the search is given up", async () => {
    reply = () => new Promise(() => {});
    const { signal, abort } = createCanceller();
    const search = inScope({ signal, urls: [] }, () => searchEurLex({ query: "data protection" }));
    const refused = expect(search).rejects.toThrow("Cancelled");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    abort();
    await refused;
    expect(stopped).toBe(1);
  });
});

describe("BCUB", () => {
  beforeEach(() => { reply = bcub; });

  it("is asked once for the same words, in one session of its own", async () => {
    const first = await searchBCUB({ query: "malpraxis" });
    expect(first.results.length).toBeGreaterThan(0);
    expect(first.totalCount).toBe(43);
    expect(asked.map(a => a.split(" ")[0])).toEqual(["GET", "POST", "POST", "POST"]);
    expect(options.every(o => o.userContextId === 7)).toBe(true);
    expect(options[0].headers.Cookie).toBeUndefined();
    expect(options[3].headers).toMatchObject({ Cookie: "DWRSESSIONID=SID", "Content-Type": "text/plain" });
    expect(disposed).toBe(1);

    const again = await searchBCUB({ query: "malpraxis" });
    expect([again.results, again.totalCount]).toEqual([first.results, 43]);
    expect((await searchBCUB({ query: "malpraxis", yearFrom: 2100 })).results.every(r => !r.year)).toBe(true);
    expect(asked).toHaveLength(4);
  });

  it("keeps that there is nothing, but not a page that says nothing", async () => {
    reply = () => NAV("0-0 din 0");
    await searchBCUB({ query: "zqx" });
    expect(await searchBCUB({ query: "zqx" })).toMatchObject({ results: [], totalCount: 0 });
    expect(asked).toHaveLength(1);
    reply = () => "<p>Mentenanta</p>";
    await searchBCUB({ query: "zqy" });
    await searchBCUB({ query: "zqy" });
    expect(asked).toHaveLength(3);
  });

  it("keeps a search with thousands of titles", async () => {
    reply = (url, o) => url.includes("search.do") ? NAV("1-10 din 2.000") : bcub(url, o);
    expect((await searchBCUB({ query: "drept penal" })).totalCount).toBe(2000);
    await searchBCUB({ query: "drept penal" });
    expect(asked).toHaveLength(4);
  });

  it("does not keep a list that was cut short", async () => {
    const cut = LIST.slice(0, LIST.indexOf("visibleIndexes", LIST.indexOf("visibleIndexes", LIST.indexOf("visibleIndexes") + 20) + 20));
    reply = (url, o) => url.includes("navigateList") ? cut : bcub(url, o);
    await searchBCUB({ query: "malpraxis" });
    await searchBCUB({ query: "malpraxis" });
    expect(asked).toHaveLength(8);
  });

  it("does not keep an answer with records missing", async () => {
    reply = (url, o) => url.includes("Multiple") ? callback(0, hovers[0].html) : bcub(url, o);
    expect((await searchBCUB({ query: "malpraxis" })).results.length).toBeLessThanOrEqual(1);
    await searchBCUB({ query: "malpraxis" });
    expect(asked).toHaveLength(8);
  });

  it.each([1, 2, 3, 4])("goes no further when given up at request %i", async (at) => {
    reply = (url, o) => asked.length === at ? new Promise(() => {}) : bcub(url, o);
    const { signal, abort } = createCanceller();
    const search = inScope({ signal, urls: [] }, () => searchBCUB({ query: "malpraxis" }));
    const refused = expect(search).rejects.toThrow("Cancelled");
    await vi.waitFor(() => expect(asked).toHaveLength(at));
    abort();
    await refused;
    await new Promise(r => setTimeout(r, 20));
    expect([asked.length, stopped, disposed]).toEqual([at, 1, 1]);
    reply = bcub;
    expect((await searchBCUB({ query: "malpraxis" })).results.length).toBeGreaterThan(0);
  });
});

describe("a whole search", () => {
  const run = (cancelled?: () => boolean) =>
    orchestrateSearch({ query: "malpraxis medical", sources: ["EUR-Lex", "BCUB"], maxResults: 10 }, undefined, undefined, cancelled);

  it("asks neither service again within ten minutes", async () => {
    reply = (url, o) => url.includes("europa.eu") ? JSON.stringify(ACT) : bcub(url, o);
    const first = await run();
    expect(asked).toHaveLength(5);
    const again = await run();
    expect(asked).toHaveLength(5);
    expect(again.papers.map(p => p.id)).toEqual(first.papers.map(p => p.id));
  });

  it("stops both when the user leaves it", async () => {
    reply = () => new Promise(() => {});
    let gone = false;
    const search = run(() => gone);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    gone = true;
    await search.catch(() => {});
    expect(stopped).toBe(2);
    expect(asked).toHaveLength(2);
  });
});
