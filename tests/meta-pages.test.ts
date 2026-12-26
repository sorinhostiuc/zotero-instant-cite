import { beforeAll, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

vi.mock("../src/modules/api/crossref", () => ({ lookupCrossRefDOI: vi.fn(), searchCrossRef: vi.fn() }));
vi.mock("../src/modules/api/europepmc", () => ({ searchEuropePMC: vi.fn() }));

import { samePages } from "../src/modules/utils/match";
import { parsePubMedArticles } from "../src/modules/api/pubmed";
import { lookupCrossRefDOI } from "../src/modules/api/crossref";
import { updateSingleItem } from "../src/modules/item-updater";
import { createItem, installZotero, rec, resp, au } from "./meta-helpers";

beforeAll(() => {
  (globalThis as any).DOMParser = new JSDOM().window.DOMParser;
});

const xml = (pagination: string) => `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article>
<ArticleTitle>A title</ArticleTitle><Pagination>${pagination}</Pagination></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`;
const pages = (p: string) => parsePubMedArticles(xml(p))[0].pages;

describe("META-04 pages", () => {
  it("uses StartPage/EndPage of the same reply", () => {
    expect(pages("<StartPage>1023</StartPage><EndPage>1030</EndPage><MedlinePgn>1023-30</MedlinePgn>")).toBe("1023-1030");
  });
  it("expands an abbreviated MedlinePgn", () => {
    expect(pages("<MedlinePgn>1234-41</MedlinePgn>")).toBe("1234-1241");
    expect(pages("<StartPage>1234</StartPage><EndPage>41</EndPage>")).toBe("1234-1241");
    expect(pages("<MedlinePgn>123.e1-5</MedlinePgn>")).toBe("123.e1-123.e5");
    expect(pages("<MedlinePgn>e0123456</MedlinePgn>")).toBe("e0123456");
    expect(pages("<MedlinePgn>S11-4</MedlinePgn>")).toBe("S11-S14");
    expect(pages("<MedlinePgn>12-5, 20-1</MedlinePgn>")).toBe("12-15, 20-21");
  });
  it("compares equal ranges", () => {
    expect(samePages("1023-1030", "1023-30")).toBe(true);
    expect(samePages("1023–1030", "1023--1030")).toBe(true);
    expect(samePages("S1-S4", "S1-4")).toBe(true);
    expect(samePages("E0123456", "e0123456")).toBe(true);
    expect(samePages("xii-xv", "XII–XV")).toBe(true);
    expect(samePages("123.e1-123.e5", "123.e1-5")).toBe(true);
    expect(samePages("1023-1030", "1023-1031")).toBe(false);
    expect(samePages("1023", "1023-1030")).toBe(false);
    expect(samePages("e123", "123")).toBe(false);
  });
  it("updateSingleItem keeps the full range against an abbreviated one", async () => {
    installZotero();
    const title = "Informed consent in emergency surgery";
    vi.mocked(lookupCrossRefDOI).mockResolvedValue(resp(rec({
      title, doi: "10.1234/a.1", pages: "1023-30", authors: [au("Pop", "Ion")],
    })) as any);
    const item = createItem("journalArticle", { title, DOI: "10.1234/a.1", pages: "1023-1030" }, [{ firstName: "Ion", lastName: "Pop" }]);
    await updateSingleItem(item);
    expect(item.fields.pages).toBe("1023-1030");
  });
});
