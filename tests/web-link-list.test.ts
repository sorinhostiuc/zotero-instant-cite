import { describe, expect, it } from "vitest";
import { extractIdentifiers } from "../src/modules/utils/identifier-extractor";
import { isList } from "../src/modules/bulk-panel";
import { detectQueryType } from "../src/modules/utils/query-detector";
import { urlMatchKey, withoutTracking } from "../src/modules/utils/url-identifiers";

const ids = (text: string) => extractIdentifiers(text).ids.map(i => i.kind + ":" + i.value);

describe("one link with what bibliographies write around it", () => {
  const who = "https://www.who.int/news-room/fact-sheets/detail/dementia";
  it.each([
    who, `<${who}>`, `${who}.`, `Available at: ${who} (Accessed: 3 May 2026).`, `Disponibil la: ${who}, accesat la 3 mai 2026`,
    `[online] ${who} [accesat în 03.05.2026]`, `1. ${who}`, `[Dementia](${who})`, `Sursa: ${who}`, `URL: ${who}\nAccessed 2026-05-03`,
  ])("reads the link of %s", (text) => {
    expect(detectQueryType(text)).toEqual({ type: "URL", value: who });
    expect(isList(extractIdentifiers(text))).toBe(false);
  });

  it("keeps the parentheses that belong to the link", () => {
    expect(detectQueryType("(https://en.wikipedia.org/wiki/Consent_(law))").value).toBe("https://en.wikipedia.org/wiki/Consent_(law)");
  });

  it("searches for words that come with a link", () => {
    expect(detectQueryType("informed consent " + who).type).toBe("KEYWORD");
  });
});

describe("links in a list", () => {
  it("takes each line that is a link", () => {
    expect(ids("https://www.who.int/a\nhttps://www.ema.europa.eu/b\nwww.ms.ro/c")).toEqual(
      ["URL:https://www.who.int/a", "URL:https://www.ema.europa.eu/b", "URL:https://www.ms.ro/c"]);
  });

  it("takes links and DOIs together, in their order", () => {
    expect(ids("1. https://www.who.int/a\n2. https://doi.org/10.1234/abc.1\n3. https://www.ema.europa.eu/b")).toEqual(
      ["URL:https://www.who.int/a", "DOI:10.1234/abc.1", "URL:https://www.ema.europa.eu/b"]);
  });

  const A = "https://www.who.int/a", B = "https://www.ema.europa.eu/b", D = "10.5555/marmot.01";
  it.each([
    [[A, D], ["URL:" + A, "DOI:" + D]],
    [[D, A], ["DOI:" + D, "URL:" + A]],
    [[A, "https://doi.org/" + D], ["URL:" + A, "DOI:" + D]],
    [["https://doi.org/" + D, A], ["DOI:" + D, "URL:" + A]],
    [[A, "https://doi.org/" + D, B], ["URL:" + A, "DOI:" + D, "URL:" + B]],
    [[A, D, B, "www.ms.ro/c"], ["URL:" + A, "DOI:" + D, "URL:" + B, "URL:https://www.ms.ro/c"]],
    [[A, "doi:" + D, B], ["URL:" + A, "DOI:" + D, "URL:" + B]],
    [[A, "PMID: 12345678", B], ["URL:" + A, "PMID:12345678", "URL:" + B]],
    [["World Health Organization (2026) Dementia. Available at: " + A + " (Accessed: 3 May 2026).", D], ["URL:" + A, "DOI:" + D]],
    [["World Health Organization (2026) Dementia. Available at: " + A + " (Accessed: 3 May 2026).", "https://doi.org/" + D], ["URL:" + A, "DOI:" + D]],
    [["https://doi.org/" + D, "World Health Organization (2026) Dementia. Available at: " + A + " (Accessed: 3 May 2026)."], ["DOI:" + D, "URL:" + A]],
    [["Smith J. Consent in care. J Med Ethics. 2020;46(3):120-5. Available from: " + A, "https://doi.org/" + D], ["DOI:" + D]],
  ])("loses nothing of neighbouring lines %#", (lines, expected) => {
    for (const end of ["\n", "\r\n", "\n\n"]) expect(ids(lines.join(end))).toEqual(expected);
  });

  it("counts a link given twice once", () => {
    const found = extractIdentifiers("https://a.org/x\nhttps://a.org/x\nhttps://a.org/y");
    expect([found.ids.length, found.duplicates]).toEqual([2, 1]);
  });

  it("reads the page of a reference that says when it was visited", () => {
    const text = "World Health Organization (2026) Dementia. Available at: https://www.who.int/dementia (Accessed: 3 May 2026).\n"
      + "Ministerul Sănătății (2025) Ghiduri. Disponibil la: https://www.ms.ro/ghiduri [accesat la 4 mai 2026]";
    const found = extractIdentifiers(text);
    expect(found.ids.map(i => i.value)).toEqual(["https://www.who.int/dementia", "https://www.ms.ro/ghiduri"]);
    expect(found.loose).toEqual([]);
  });

  it("leaves the link of a journal reference to the search for the article", () => {
    const found = extractIdentifiers("Smith J, Doe A. Consent in care. J Med Ethics. 2020;46(3):120-5. Available from: https://jme.bmj.com/content/46/3/120");
    expect(found.ids).toEqual([]);
    expect(found.loose).toHaveLength(1);
  });

  it.each(["Imagine preluată de la https://www.who.int/a", "Figura 2. Schema. Disponibil la: https://www.who.int/a (accesat la 3 mai 2026)",
    "Photo: retrieved from https://www.who.int/a", "Sursa imaginii: https://www.who.int/a, accesat la 3 mai 2026", "Credit foto: https://www.who.int/a (accesat la 3 mai 2026)",
    "Supplementary Figure S2. Flow of patients, retrieved from https://www.who.int/a (accessed 3 May 2026)"])("leaves out the source of a picture: %s", (caption) => {
    expect(ids(caption + "\n\n10.5555/marmot.01")).toEqual(["DOI:10.5555/marmot.01"]);
  });

  it("keeps a page whose title starts with a word of captions", () => {
    expect(ids("Image rights in medicine (2024). Available at: https://www.who.int/a\n\n10.5555/marmot.01")).toEqual(
      ["URL:https://www.who.int/a", "DOI:10.5555/marmot.01"]);
  });

  it("says which link it took for that of the reference above", () => {
    const ref = "Smith J. A title. doi:10.1234/abc.1\nhttps://www.who.int/a";
    expect(extractIdentifiers(ref).unused).toEqual(["https://www.who.int/a"]);
    expect(extractIdentifiers(ref.replace("\n", "\n\n")).unused).toBeUndefined();
    expect(ids(ref.replace("\n", "\n\n"))).toEqual(["DOI:10.1234/abc.1", "URL:https://www.who.int/a"]);
  });

  it.each([
    ["the page of an article whose DOI is given", "Smith J. A title. doi:10.1234/abc.1\nhttps://publisher.org/articles/99"],
    ["a link in a sentence", "The guideline at https://example.org/x was followed. doi:10.1234/abc.1"],
  ])("leaves out %s", (_name, text) => {
    expect(ids(text)).toEqual(["DOI:10.1234/abc.1"]);
  });
});

describe("tracking parameters", () => {
  it("drops them and keeps the rest of the link", () => {
    expect(withoutTracking("https://a.org/p?id=7&utm_source=x&fbclid=y#s2")).toBe("https://a.org/p?id=7#s2");
    expect(withoutTracking("https://a.org/p?utm_source=x#:~:text=some%20words")).toBe("https://a.org/p");
    expect(urlMatchKey("http://www.a.org/p/?gclid=1")).toBe("a.org/p");
  });
});
