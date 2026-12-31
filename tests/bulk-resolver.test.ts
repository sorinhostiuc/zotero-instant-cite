import { describe, expect, it, vi } from "vitest";
import { localKey, startBulk, type BulkDeps, type Wanted } from "../src/modules/bulk-resolver";
import { extractIdentifiers } from "../src/modules/utils/identifier-extractor";
import type { PaperResult } from "../src/modules/api/types";
import type { ExtractedId } from "../src/modules/contracts";

const paper = (doi: string, more: Partial<PaperResult> = {}): PaperResult => ({
  id: "x:" + doi, title: "Work " + doi, authors: [], year: 2020, doi, isOpenAccess: false, sources: ["CrossRef"], ...more,
});
const local = (table: Record<string, PaperResult[]> = {}) =>
  vi.fn(async (wanted: Wanted[]) => new Map(wanted.filter(w => table[w.value]).map(w => [localKey(w.kind, w.value), table[w.value]])));
const online = (table: Record<string, PaperResult[] | "fail">) =>
  vi.fn(async (_kind: string, values: string[]) => new Map(values.map((value) => {
    const hit = table[value];
    return [value, hit === "fail" ? { results: [], failed: ["CrossRef"] } : { results: hit ?? [], failed: [] }];
  })));
/** Every value asked online, in order */
const asked = (mock: ReturnType<typeof online>) => mock.mock.calls.flatMap(c => c[1]);
const run = (text: string, deps: Partial<BulkDeps>, onChange = () => {}) =>
  startBulk(extractIdentifiers(text), { findLocal: local(), lookupOnline: online({}), ...deps }, onChange);
const states = (r: ReturnType<typeof run>) => r.entries.map(e => e.state);
const deferred = () => {
  let release!: () => void;
  const wait = new Promise<void>(r => { release = r; });
  return { wait, release };
};

describe("startBulk", () => {
  it("asks the library once for all, then the services for the rest only, in text order", async () => {
    const findLocal = local({ "10.1000/bbb": [paper("10.1000/bbb", { id: "z", _zoteroItemId: 5 } as any)] });
    const lookupOnline = online({ "10.1000/aaa": [paper("10.1000/AAA")], "10.1000/ccc": [] });
    const r = run("10.1000/aaa 10.1000/bbb 10.1000/ccc 10.1000/aaa", { findLocal, lookupOnline });
    await r.done;
    expect(findLocal).toHaveBeenCalledTimes(1);
    expect(asked(lookupOnline)).not.toContain("10.1000/bbb");
    expect(r.entries.map(e => e.id!.value)).toEqual(["10.1000/aaa", "10.1000/bbb", "10.1000/ccc"]);
    expect(states(r)).toEqual(["online", "library", "missing"]);
    expect(r.duplicates).toBe(1);
  });

  it("sends 100 identifiers in chunks, with few calls under way at once", async () => {
    let now = 0, most = 0;
    const lookupOnline = vi.fn(async (_kind: string, values: string[]) => {
      most = Math.max(most, ++now);
      await new Promise(r => setTimeout(r, 1));
      now--;
      return new Map(values.map(v => [v, { results: [paper(v)], failed: [] }]));
    });
    const findLocal = local();
    const text = Array.from({ length: 100 }, (_, i) => `doi:10.1000/item.${i}x`).join("\n")
      + "\n" + Array.from({ length: 12 }, (_, i) => `PMC80059${10 + i}`).join("\n");
    const r = run(text, { findLocal, lookupOnline, concurrency: 2 });
    await r.done;
    expect(r.entries).toHaveLength(112);
    expect(findLocal).toHaveBeenCalledTimes(1);
    expect(lookupOnline.mock.calls.map(c => [c[0], c[1].length])).toEqual([["DOI", 50], ["DOI", 50], ["PMCID", 5], ["PMCID", 5], ["PMCID", 2]]);
    expect(new Set(states(r).slice(0, 100))).toEqual(new Set(["online"]));
    expect(most).toBe(2);
  });

  it("tells a service that did not answer from a work that does not exist, and retries only that", async () => {
    const table: Record<string, any> = { "10.1000/aaa": "fail", "10.1000/bbb": [paper("10.1000/bbb")] };
    const lookupOnline = online(table);
    const r = run("10.1000/aaa 10.1000/bbb 10.1000/ccc", { lookupOnline });
    await r.done;
    expect(states(r)).toEqual(["failed", "online", "missing"]);
    expect(r.entries[0].error).toContain("CrossRef");
    const kept = r.entries[1].paper;
    table["10.1000/aaa"] = [paper("10.1000/aaa")];
    lookupOnline.mockClear();
    r.retry();
    await r.done;
    expect(states(r)).toEqual(["online", "online", "missing"]);
    expect(asked(lookupOnline)).toEqual(["10.1000/aaa"]);
    expect(r.entries[1].paper).toBe(kept);
  });

  it("marks a thrown lookup as failed and never rejects", async () => {
    const r = run("10.1000/aaa", { lookupOnline: async () => { throw new Error("offline"); } }, () => { throw new Error("ui"); });
    await expect(r.done).resolves.toBeUndefined();
    expect(r.entries[0]).toMatchObject({ state: "failed", error: "offline" });
  });

  it("cancels: nothing new is asked, the requests are aborted and late answers ignored", async () => {
    const gate = deferred();
    let signal: any;
    const lookupOnline = vi.fn(async (_kind: string, values: string[], s: any) => {
      signal ??= s;
      await gate.wait;
      return new Map(values.map(v => [v, { results: [paper(v)], failed: [] }]));
    });
    const r = run("10.1000/aaa 10.1000/bbb ISBN 9780306406157 PMC8005924", { lookupOnline, concurrency: 1 });
    await vi.waitFor(() => expect(lookupOnline).toHaveBeenCalledTimes(1));
    r.cancel();
    await r.done;
    expect(signal.aborted).toBe(true);
    gate.release();
    await new Promise(res => setTimeout(res, 5));
    expect(lookupOnline).toHaveBeenCalledTimes(1);
    expect(states(r)).toEqual(Array(4).fill("cancelled"));
    r.retry(["DOI:10.1000/bbb"]);
    await r.done;
    expect(states(r)).toEqual(["cancelled", "online", "cancelled", "cancelled"]);
  });

  it("shows each answer when it comes and keeps what was found when cancelled", async () => {
    const never = new Promise<void>(() => {});
    const lookupOnline: BulkDeps["lookupOnline"] = async (_kind, values, _signal, onAnswer) => {
      onAnswer!(values[0], { results: [paper(values[0])], failed: [] }, true);
      onAnswer!(values[1], { results: [paper(values[1])], failed: [] }, false);
      await never;
      return new Map();
    };
    const r = run("10.1000/aaa 10.1000/bbb 10.1000/ccc", { lookupOnline });
    await new Promise(res => setTimeout(res, 5));
    expect(states(r)).toEqual(["online", "searching", "searching"]);
    r.cancel();
    await r.done;
    expect(states(r)).toEqual(["online", "online", "cancelled"]);
  });

  it("does not choose between two books under one ISBN, but accepts a missing subtitle", async () => {
    const book = (title: string, id: string) => paper("", { id, title, doi: undefined, isbn: "9780306406157", itemType: "book" });
    const state = async (...titles: string[]) => {
      const r = run("ISBN 9780306406157", { lookupOnline: online({ "9780306406157": titles.map((t, i) => book(t, "b" + i)) }) });
      await r.done;
      return states(r)[0];
    };
    expect(await state("Handbook of forensic medicine: Toxicology", "Handbook of forensic medicine: Pathology")).toBe("ambiguous");
    expect(await state("Handbook of forensic medicine", "Handbook of forensic medicine: Pathology")).toBe("online");
    expect(await state("Handbook of forensic medicine", "Handbook of forensic medicine: Pathology", "Handbook of forensic medicine: Toxicology")).toBe("ambiguous");
    expect(await state("Handbook of forensic medicine", "Handbook of forensic medicine, Volume 2")).toBe("ambiguous");
    expect(await state("Law & ethics of the Post-mortem", "Law and ethics of the postmortem")).toBe("online");
  });

  it("cancels while the library is still being searched", async () => {
    const gate = deferred();
    const lookupOnline = online({});
    const r = run("10.1000/aaa", { findLocal: async () => { await gate.wait; return new Map(); }, lookupOnline });
    await Promise.resolve();
    r.cancel();
    gate.release();
    await new Promise(res => setTimeout(res, 5));
    expect(lookupOnline).not.toHaveBeenCalled();
    expect(states(r)).toEqual(["cancelled"]);
  });

  it("tries the other readings only when the main one does not exist", async () => {
    const lookupOnline = online({ "10.1000/abc": [paper("10.1000/abc")] });
    const r = run("See 10.1000/abc.", { lookupOnline });
    await r.done;
    expect(lookupOnline).toHaveBeenCalledTimes(1);

    const second = online({ "10.1038/s41586-020-2649-2": [paper("10.1038/s41586-020-2649-2")] });
    const s = run("10.1038/s41586-020-26\n49-2", { lookupOnline: second });
    await s.done;
    expect(asked(second)).toEqual(["10.1038/s41586-020-26", "10.1038/s41586-020-2649-2"]);
    expect(s.entries[0]).toMatchObject({ state: "online", id: { value: "10.1038/s41586-020-2649-2" } });
  });

  it("does not guess when the main reading could not be asked", async () => {
    const lookupOnline = online({ "10.1000/abc": "fail" });
    const r = run("10.1000/abc.", { lookupOnline });
    await r.done;
    expect(lookupOnline).toHaveBeenCalledTimes(1);
    expect(states(r)).toEqual(["failed"]);
  });

  it("asks when two readings are different works", async () => {
    const id: ExtractedId = { kind: "DOI", value: "10.1000/x", raw: "", start: 0, end: 1, alternatives: ["10.1000/x.1", "10.1000/x.2"] };
    const r = startBulk({ ids: [id], duplicates: 0, loose: [] }, {
      findLocal: local({ "10.1000/x.1": [paper("10.1000/x.1", { title: "First thing about rivers" })] }),
      lookupOnline: online({ "10.1000/x.2": [paper("10.1000/x.2", { title: "Unrelated study of stars" })] }),
    }, () => {});
    await r.done;
    expect(r.entries[0].state).toBe("ambiguous");
    expect(r.entries[0].paper).toBeUndefined();
    expect(r.entries[0].candidates).toHaveLength(2);
  });

  it("ticks a work found by DOI and by PMID once, keeping the library copy", async () => {
    const mine = paper("10.1000/abc", { id: "z", pmid: "33782057", _zoteroItemId: 7 } as any);
    const r = run("10.1000/abc PMID: 33782057", {
      findLocal: local({ "33782057": [mine] }), lookupOnline: online({ "10.1000/abc": [paper("10.1000/abc")] }),
    });
    await r.done;
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ state: "library", paper: mine });
    expect(r.duplicates).toBe(1);
  });

  it("says which source is off instead of calling a work missing", async () => {
    const r = run("10.1000/abc", {
      lookupOnline: async (_k, values) => new Map(values.map(v => [v, { results: [], failed: [], refused: "CrossRef" }])),
    });
    await r.done;
    expect(r.entries[0]).toMatchObject({ state: "failed", error: "CrossRef is switched off" });
  });

  it("does not take a record that carries another identifier", async () => {
    const r = run("10.1000/abc", { lookupOnline: online({ "10.1000/abc": [paper("10.1000/abcd")] }) });
    await r.done;
    expect(states(r)).toEqual(["missing"]);
  });

  it("offers, without ticking, a chapter answering an ISBN and a PMCID record that does not name it", async () => {
    const chapter = paper("10.1000/ch", { itemType: "bookSection", isbn: "9780306406157" });
    const r = run("ISBN 978-0-306-40615-7 PMC8005924", {
      lookupOnline: online({ "9780306406157": [chapter], PMC8005924: [paper("10.1000/p")] }),
    });
    await r.done;
    expect(states(r)).toEqual(["ambiguous", "ambiguous"]);
  });

  it("does not tick the book of a chapter that is in the list", async () => {
    const r = run("10.1000/chapter ISBN 9780306406157", {
      lookupOnline: online({
        "10.1000/chapter": [paper("10.1000/chapter", { itemType: "bookSection", isbn: "9780306406157" })],
        "9780306406157": [paper("", { id: "b", title: "The book", doi: undefined, itemType: "book", isbn: "0-306-40615-2" })],
      }),
    });
    await r.done;
    expect(states(r)).toEqual(["online", "ambiguous"]);
  });

  const reference = "Smith, J. (2019) Hepatic injury after paracetamol overdose in adults. Gut, 1, 2. doi:10.1000/abc";
  it.each([
    ["another work", { title: "Coral bleaching in warming tropical oceans", authors: [{ name: "Ann Reef", lastName: "Reef" }] }, "ambiguous"],
    ["the same title", { title: "Hepatic injury after paracetamol overdose in adults", authors: [] }, "online"],
    ["a translated title by the same author", { title: "Leziuni ale ficatului dupa supradozaj", authors: [{ name: "J Smith", lastName: "Smith" }] }, "online"],
  ])("checks the reference around the DOI: %s", async (_n, more, state) => {
    const r = run(reference, { text: reference, lookupOnline: online({ "10.1000/abc": [paper("10.1000/abc", more)] }) });
    await r.done;
    expect(states(r)).toEqual([state]);
  });

  it("does not hold the reference above against an identifier that is its own list item", async () => {
    const text = "11. " + reference.replace(" doi:10.1000/abc", "") + "\n12. PMID: 33782057";
    const r = run(text, { text, lookupOnline: online({ "33782057": [paper("", { id: "p", pmid: "33782057", title: "Coral bleaching in warming tropical oceans" })] }) });
    await r.done;
    expect(states(r)).toEqual(["online"]);
  });

  it("does not hold ordinary text around a DOI against the record", async () => {
    const text = "Please add this one to the discussion section, thank you: 10.1000/abc";
    const r = run(text, { text, lookupOnline: online({ "10.1000/abc": [paper("10.1000/abc", { title: "Coral bleaching in warming tropical oceans" })] }) });
    await r.done;
    expect(states(r)).toEqual(["online"]);
  });

  it("searches references without identifier only by request, and never ticks them", async () => {
    const text = "Popescu, A. (2018) Medicina legala si bioetica. Bucuresti: Editura Medicala.\n\n10.1000/abc";
    const lookupOnline = online({ "10.1000/abc": [paper("10.1000/abc")] });
    const without = run(text, { lookupOnline });
    await without.done;
    expect(without.entries).toHaveLength(1);
    const searchText = vi.fn(async () => [paper("10.1000/zz")]);
    const r = run(text, { lookupOnline, searchText, text });
    await r.done;
    expect(r.entries.map(e => [e.key, e.state])).toEqual([["text:0", "ambiguous"], ["DOI:10.1000/abc", "online"]]);
    expect(r.entries[0].paper).toBeUndefined();
    expect(r.entries[0].candidates).toHaveLength(1);
  });

  it("is done at once with nothing to resolve", async () => {
    await expect(run("no identifier here", {}).done).resolves.toBeUndefined();
  });
});
