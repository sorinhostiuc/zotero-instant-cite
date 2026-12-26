import { beforeEach, describe, expect, it, vi } from "vitest";

const off = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock("../src/modules/preferences", async load => ({ ...(await load<object>()), getDisabledSources: () => off.list }));
vi.mock("../src/modules/api/base-client", async load => ({ ...(await load<object>()), fetchJSON: vi.fn() }));

import { fetchJSON } from "../src/modules/api/base-client";
import { scanLibraryForDoiIssues } from "../src/modules/doi-fixer";

const TITLE = "A forensic study of something long enough";
const NOT_FOUND = new Error("HTTP 404: Not Found");
const DOWN = new Error("HTTP 503: Service Unavailable");
const NO_HITS = { message: { items: [], "total-results": 0 } };
const NO_EPMC = { hitCount: 0, resultList: { result: [] } };
const EPMC_ERROR = { version: "6.9", errCode: 500, errMsg: "Internal error" };
const OTHER = { message: { items: [{ DOI: "10.1234/abc", title: ["Wholly different galaxy survey topic here"], type: "journal-article",
  author: [{ family: "Z", given: "Q" }], issued: { "date-parts": [[2001]] } }] } };

/** Replies by service: the DOI batch, one DOI, a title search, Europe PMC. */
let reply: { batch: unknown; one: unknown; search: unknown; epmc: unknown };
let hosts: string[];
let title: string;
let doi: string;

beforeEach(() => {
  off.list = [];
  hosts = [];
  title = TITLE;
  doi = "10.1234/abc";
  const item = {
    id: 1, itemType: "journalArticle", itemTypeID: 1, libraryID: 1, deleted: false,
    getField: (f: string) => ({ title, DOI: doi } as Record<string, string>)[f] ?? "",
    getCreators: () => [], getCreatorsJSON: () => [], getTags: () => [], hasTag: () => false, getCollections: () => [],
    isNote: () => false, isAttachment: () => false, isRegularItem: () => true,
  };
  vi.mocked(fetchJSON).mockImplementation((async (url: string) => {
    hosts.push(new URL(url).host);
    const r = /europepmc/.test(url) ? reply.epmc : /filter=doi/.test(url) ? reply.batch : /works\/10/.test(decodeURIComponent(url)) ? reply.one : reply.search;
    if (r instanceof Error) throw r;
    return r;
  }) as any);
  (globalThis as any).Zotero = {
    log: () => {}, Prefs: { get: () => undefined }, Libraries: { userLibraryID: 1 }, Items: { get: () => item },
    ItemTypes: { getName: () => "journalArticle", getID: () => 1 }, CreatorTypes: { getName: () => "author", getID: () => 1 },
    ItemFields: { getID: () => 1, isValidForType: () => true },
    Search: class { addCondition() {} async search() { return [1]; } },
  };
});

const scan = async () => (await scanLibraryForDoiIssues()).map(f => ({ verdict: f.verdict, plan: f.plan?.kind ?? null, note: f.note }));

describe("DOI Fixer when a service gives no answer", () => {
  it("calls a DOI dead only when every service answered that it does not exist", async () => {
    reply = { batch: NO_HITS, one: NOT_FOUND, search: NO_HITS, epmc: NO_EPMC };
    expect(await scan()).toMatchObject([{ verdict: "dead", plan: null }]);
  });

  it.each([
    ["all services are down", { batch: DOWN, one: DOWN, search: DOWN, epmc: DOWN }, []],
    ["CrossRef is down and Europe PMC has no such DOI", { batch: DOWN, one: DOWN, search: DOWN, epmc: NO_EPMC }, []],
    ["CrossRef has no such DOI and Europe PMC is down", { batch: NO_HITS, one: NOT_FOUND, search: NO_HITS, epmc: DOWN }, []],
    ["CrossRef has no such DOI and Europe PMC is switched off", { batch: NO_HITS, one: NOT_FOUND, search: NO_HITS, epmc: NO_EPMC }, ["EuropePMC"]],
    ["Europe PMC replies with an error object", { batch: NO_HITS, one: NOT_FOUND, search: NO_HITS, epmc: EPMC_ERROR }, []],
  ])("calls it unchecked, not dead, when %s", async (_name, r, disabled) => {
    reply = r; off.list = disabled;
    expect(await scan()).toMatchObject([{ verdict: "unchecked", plan: null, note: expect.stringContaining("could not be checked") }]);
    if (disabled.length) expect(hosts).not.toContain("www.ebi.ac.uk");
  });

  it("does not offer to clear a wrong DOI when Europe PMC is switched off", async () => {
    reply = { batch: OTHER, one: NOT_FOUND, search: NO_HITS, epmc: NO_EPMC }; off.list = ["EuropePMC"];
    expect(await scan()).toMatchObject([{ verdict: "mismatch", plan: null, note: expect.stringContaining("EuropePMC is switched off") }]);
    expect(hosts).not.toContain("www.ebi.ac.uk");
  });

  it("does not offer to clear a wrong DOI when Europe PMC replies with an error object", async () => {
    reply = { batch: OTHER, one: NOT_FOUND, search: NO_HITS, epmc: EPMC_ERROR };
    expect(await scan()).toMatchObject([{ verdict: "mismatch", plan: null, note: expect.stringContaining("got no answer") }]);
  });

  it.each([["wrong", "10.1234/abc", "mismatch"], ["malformed", "10.1016/j.pec.2021.", "malformed"]])(
    "does not offer to clear a %s DOI when the title is too short to search for", async (_name, value, verdict) => {
      title = "Drowning"; doi = value;
      reply = { batch: OTHER, one: NOT_FOUND, search: NO_HITS, epmc: NO_EPMC };
      expect(await scan()).toMatchObject([{ verdict, plan: null, note: expect.stringContaining("too short to search") }]);
    });

  it("still offers it, as uncertain, when both services found nothing", async () => {
    reply = { batch: OTHER, one: NOT_FOUND, search: NO_HITS, epmc: NO_EPMC };
    expect(await scan()).toMatchObject([{ verdict: "mismatch", plan: "orphan" }]);
  });
});
