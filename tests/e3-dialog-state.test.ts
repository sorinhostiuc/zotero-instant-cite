import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchAbstract = vi.hoisted(() => vi.fn());
vi.mock("../src/modules/api/abstract-fetch", () => ({ canFetchAbstract: () => true, fetchAbstract, noAbstractMessage: () => "none" }));

import { hideLoading, renderResults, showLoading } from "../src/modules/result-renderer";

const paper = (id: string) => ({ id, title: "Title " + id, authors: [], year: 2020, sources: ["OpenAlex"], isOpenAccess: false }) as any;
const tick = () => new Promise(r => setTimeout(r, 0));
let doc: Document;
let action: ReturnType<typeof vi.fn>;
const draw = (...ids: string[]) => renderResults(doc, ids.map(paper), () => {}, action as any, new Set());
const card = (n: number) => doc.querySelectorAll<HTMLElement>(".result-card")[n];
const button = (n: number, text: string) => [...card(n).querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === text)!;

beforeEach(() => {
  doc = new JSDOM('<div id="results-container"></div>').window.document;
  (globalThis as any).Zotero = { log: () => {} };
  action = vi.fn();
  fetchAbstract.mockReset().mockResolvedValue("The abstract.");
});

describe("UX-07: a late source redraws the list", () => {
  it("keeps an open abstract open, on the same paper, without asking again", async () => {
    draw("a", "b");
    button(0, "Abstract").click();
    await tick();
    draw("c", "a", "b");
    const panel = card(1).querySelector<HTMLElement>(".result-abstract")!;
    expect([panel.hidden, panel.textContent]).toEqual([false, "The abstract."]);
    expect(card(0).querySelector<HTMLElement>(".result-abstract")!.hidden).toBe(true);
    button(1, "Hide abstract").click();
    expect(panel.hidden).toBe(true);
    button(1, "Abstract").click();
    expect(fetchAbstract).toHaveBeenCalledTimes(1);
  });

  it("shows an abstract that arrives after the redraw", async () => {
    let answer!: (text: string) => void;
    fetchAbstract.mockReturnValue(new Promise(r => { answer = r; }));
    draw("a");
    button(0, "Abstract").click();
    draw("b", "a");
    answer("Late abstract.");
    await tick();
    expect(card(1).querySelector(".result-abstract")!.textContent).toBe("Late abstract.");
  });

  it("keeps the keyboard focus on the same control of the same paper", () => {
    draw("a", "b");
    card(1).querySelector<HTMLElement>(".result-checkbox")!.focus();
    draw("c", "a", "b");
    expect(doc.activeElement).toBe(card(2).querySelector(".result-checkbox"));
    button(1, "Edit").focus();
    draw("a", "c");
    expect(doc.activeElement).toBe(button(0, "Edit"));
  });

  it("does not take the focus from the search box, nor give it to another paper", () => {
    draw("a", "b");
    draw("b", "a");
    expect(doc.activeElement).toBe(doc.body);
    card(0).querySelector<HTMLElement>(".result-checkbox")!.focus();
    draw("c");
    expect(doc.activeElement).toBe(doc.body);
  });
});

describe("what is on screen is what gets saved", () => {
  const redraw = (p: any) => renderResults(doc, [p], () => {}, action as any, new Set());

  it("gives the abstract on screen to the merged record of a later source", async () => {
    draw("a");
    button(0, "Abstract").click();
    await tick();
    const merged = paper("a");
    redraw(merged);
    expect(merged.abstract).toBe("The abstract.");
  });

  it("also when it was still loading", async () => {
    let answer!: (text: string) => void;
    fetchAbstract.mockReturnValue(new Promise(r => { answer = r; }));
    draw("a");
    button(0, "Abstract").click();
    const merged = paper("a");
    redraw(merged);
    answer("Late abstract.");
    await tick();
    expect(merged.abstract).toBe("Late abstract.");
  });

  it("shows the merged record's own abstract, also after none was found", async () => {
    for (const found of [undefined, "Text of the first source."]) {
      doc.getElementById("results-container")!.textContent = "";
      fetchAbstract.mockResolvedValue(found);
      draw("a");
      button(0, "Abstract").click();
      await tick();
      const merged = { ...paper("a"), abstract: "Its own." };
      redraw(merged);
      const panel = card(0).querySelector<HTMLElement>(".result-abstract")!;
      expect([panel.textContent, merged.abstract, panel.classList.contains("abstract-pending")]).toEqual(["Its own.", "Its own.", false]);
    }
  });

  it("two cards with the same id keep a panel each", () => {
    draw("a", "a");
    draw("a", "a");
    expect(doc.querySelectorAll(".result-abstract")).toHaveLength(2);
    button(0, "Abstract").click();
    expect(card(0).querySelector<HTMLElement>(".result-abstract")!.hidden).toBe(false);
  });

  it("a redraw while saving allows no second save, shows the outcome, and retries with the current record", async () => {
    let done!: (ok: boolean) => void;
    action.mockReturnValue(new Promise<boolean>(r => { done = r; }));
    draw("a");
    button(0, "Add to Library").click();
    await tick();
    const merged = paper("a");
    redraw(merged);
    button(0, "Add to Library").click();
    await tick();
    expect(action).toHaveBeenCalledTimes(1);
    done(false);
    await tick();
    action.mockResolvedValue(true);
    button(0, "1 paper not added. Retry").click();
    await tick();
    expect(action.mock.lastCall![0]).toBe(merged);
    button(0, "Added!").focus();
    redraw(paper("a"));
    expect(doc.activeElement).toBe(button(0, "Added!"));
  });
});

describe("UX-04: Add to Library says what happened", () => {
  it("shows Added! only once the paper is saved, and takes one click at a time", async () => {
    let done!: (ok: boolean) => void;
    action.mockReturnValue(new Promise<boolean>(r => { done = r; }));
    draw("a");
    const btn = button(0, "Add to Library");
    btn.click();
    btn.click();
    await tick();
    expect(btn.textContent).toBe("Add to Library");
    expect(action).toHaveBeenCalledTimes(1);
    done(true);
    await tick();
    expect(btn.textContent).toBe("Added!");
  });

  it.each([["answers no", () => Promise.resolve(false)], ["throws", () => Promise.reject(new Error("disk"))]])(
    "never shows Added! when saving %s, and can be tried again", async (_name, result) => {
      action.mockImplementation(result);
      draw("a");
      const btn = button(0, "Add to Library");
      btn.click();
      await tick();
      expect(btn.textContent).toBe("1 paper not added. Retry");
      action.mockResolvedValue(true);
      btn.click();
      await tick();
      expect(btn.textContent).toBe("Added!");
    });
});

describe("UX-03: the search indicator", () => {
  it("goes away with its search and leaves results alone", () => {
    showLoading(doc);
    hideLoading(doc);
    expect(doc.querySelector(".loading")).toBeNull();
    draw("a");
    hideLoading(doc);
    expect(card(0)).toBeTruthy();
  });
});
