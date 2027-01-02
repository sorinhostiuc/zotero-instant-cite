import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { describePage, ordinaryPage, pdfDetails } from "../src/modules/api/web-page";
import { bareTitle, cleanCreators, isoDate, nameOfFront, namesHost } from "../src/modules/utils/web-metadata";

const parse = (html: string) => new JSDOM(html).window.document as unknown as Document;
const read = (html: string, url: string, home?: { site: string; org: string }) => describePage(parse(html), url, home);
const names = (record: Record<string, any>) => record.creators.map((c: any) => c.name ?? `${c.firstName}|${c.lastName}`);

describe("who is responsible for a page", () => {
  it("is the organisation when nobody signs it", () => {
    const { record, unnamed } = read(`<title>What we do | European Medicines Agency (EMA)</title>
      <meta property="og:site_name" content="European Medicines Agency (EMA)"><h1>What we do</h1>`, "https://www.ema.europa.eu/en/about-us/what-we-do");
    expect(record).toMatchObject({ itemType: "webpage", title: "What we do", websiteTitle: "European Medicines Agency" });
    expect(names(record)).toEqual(["European Medicines Agency"]);
    expect(unnamed).toBe(false);
  });

  it("is found on the front page when the page names nobody", () => {
    const html = `<title>Dementia</title><meta property="og:title" content="Dementia"><article><div><h1>Dementia</h1>
      <div class="date"><span class="timestamp">26 October 2026</span></div></div></article>`;
    const url = "https://www.who.int/news-room/fact-sheets/detail/dementia";
    expect(read(html, url)).toMatchObject({ unnamed: true, record: { websiteTitle: "who.int", creators: [] } });
    const { record } = read(html, url, { site: "World Health Organization", org: "" });
    expect(record).toMatchObject({ title: "Dementia", websiteTitle: "World Health Organization", date: "2026-10-26" });
    expect(names(record)).toEqual(["World Health Organization"]);
  });

  it("stays empty rather than being the address", () => {
    const { record } = read("<title>Notes on consent</title><h1>Notes on consent</h1>", "https://example.org/notes");
    expect(record).toMatchObject({ creators: [], date: "", websiteTitle: "example.org" });
  });

  it("is the person who signs, not the desk, the account or the web designer", () => {
    expect(cleanCreators([{ name: "Redacția" }, { firstName: "Valentin", lastName: "Naumescu" }], ["G4Media"]).map(c => c.lastName)).toEqual(["Naumescu"]);
    expect(cleanCreators([{ name: "mihaicatalind" }, { name: "admin4" }, { firstName: "CooZ advertising", lastName: "cooz.ro" }, { name: "Redacția" }], [])).toEqual([]);
  });

  it.each([["United", "Nations"], ["Mayo Clinic", "Staff"], ["Societatea de Stiinte", "Juridice"], ["", "CDC"],
    ["Universitatea", "București"], ["The Information Architects of Encyclopaedia", "Britannica"]])("keeps %s %s in one piece", (firstName, lastName) => {
    expect(cleanCreators([{ firstName, lastName, creatorType: "author" }], [])).toEqual([{ name: `${firstName} ${lastName}`.trim(), creatorType: "author" }]);
  });

  it.each([["Jane", "Doe"], ["Ana Maria", "de la Cruz"], ["Ion", "Ministeru"], ["Frank", "Press"]])("leaves %s %s a person", (firstName, lastName) => {
    expect(cleanCreators([{ firstName, lastName, creatorType: "author" }], [])).toEqual([{ firstName, lastName, creatorType: "author" }]);
  });

  it("is the institution on its front page, whoever made the site", () => {
    const made = read(`<title>Autoritatea de Supraveghere</title><meta name="author" content="Ion Matei; Ana Pop">`, "https://www.as.ro/");
    expect(names(made.record)).toEqual(["Autoritatea de Supraveghere"]);
    const personal = read(`<title>Ana Pop</title><script type="application/ld+json">{ "@type": "WebPage", "name": "Ana Pop", "author": { "@type": "Person", "name": "Ana Pop" } }</script>`, "https://anapop.ro/");
    expect(personal.record.creators).toEqual([{ firstName: "Ana", lastName: "Pop", creatorType: "author" }]);
  });

  it("keeps the latest news out of the title of a front page", () => {
    const { record } = read(`<title>Discursul prim-ministrului</title><meta property="og:site_name" content="Guvernul României"><h1>Discursul prim-ministrului</h1>`, "https://www.gov.ro/");
    expect(record).toMatchObject({ title: "Guvernul României", websiteTitle: "Guvernul României" });
  });

  it("is given in full when the front page spells it out", () => {
    const html = `<title>Overview | Dementia: assessment | Guidance | NICE</title><meta property="og:site_name" content="NICE"><h1>Dementia: assessment</h1>`;
    const url = "https://www.nice.org.uk/guidance/ng97";
    expect(read(html, url).unnamed).toBe(true);
    const { record } = read(html, url, { site: "National Institute for Health and Care Excellence", org: "" });
    expect(record).toMatchObject({ title: "Dementia: assessment", websiteTitle: "NICE" });
    expect(names(record)).toEqual(["National Institute for Health and Care Excellence"]);
    expect(names(read(html, url, { site: "NICE services", org: "" }).record)).toEqual(["NICE"]);
  });

  it("is never a sentence about the site", () => {
    const { record } = read(`<title>Ethics - BMA</title><meta property="og:site_name" content="The British Medical Association is the trade union and professional body for doctors in the UK.">
      <h1>Ethics</h1>`, "https://www.bma.org.uk/advice/ethics");
    expect(record).toMatchObject({ title: "Ethics", websiteTitle: "BMA" });
  });

  it("writes a surname in capitals as a name", () => {
    expect(cleanCreators([{ firstName: "Marius", lastName: "PETER-POP" }], [])[0].lastName).toBe("Peter-Pop");
  });

  it("does not take the writers of a list of articles", () => {
    const { record } = read(`<title>News - Example</title><h1>News</h1><article><h2>One</h2><span class="author">Jane Doe</span></article>
      <article><h2>Two</h2><span class="author">John Roe</span></article>`, "https://example.org/news");
    expect(names(record)).toEqual(["Example"]);
  });

  it("follows references inside JSON-LD, two blocks in a row included", () => {
    const { record } = read(`<title>T</title><script type="application/ld+json">{ "@type": "http://schema.org/NewsArticle", "headline": "Story of a case", "author": { "@id": "#p" }, "datePublished": "2026-05-04" }
      { "@type": "Person", "@id": "#p", "name": "Ana Pop" }</script>`, "https://example.org/s");
    expect(record).toMatchObject({ title: "Story of a case", date: "2026-05-04" });
    expect(names(record)).toEqual(["Ana|Pop"]);
  });
});

describe("the name behind an address", () => {
  it.each([["World Medical Association", "www.wma.net"], ["Ministerul Sănătății", "www.ms.ro"], ["Digi24", "www.digi24.ro"],
    ["Council of Europe", "www.coe.int"], ["European Data Protection Board", "www.edpb.europa.eu"], ["NHS", "www.nhs.uk"],
    ["Agenția Națională a Medicamentului și a Dispozitivelor Medicale din România", "www.anm.ro"], ["GMC", "www.gmc-uk.org"]])("%s is %s", (name, host) => {
    expect(namesHost(name, host)).toBe(true);
  });
  it.each([["Symptoms and causes", "www.mayoclinic.org"], ["Health", "www.who.int"], ["European Union", "www.edpb.europa.eu"]])("%s is not %s", (name, host) => {
    expect(namesHost(name, host)).toBe(false);
  });
  it("is the fullest on the front page", () => {
    expect(nameOfFront("WMA - The World Medical Association-Home", "www.wma.net")).toBe("World Medical Association");
    expect(nameOfFront("Portal", "www.coe.int")).toBe("");
  });
  it("can be in the footer", () => {
    const { record } = read(`<title>Oviedo Convention - Human Rights and Biomedicine - www.coe.int</title>
      <meta property="og:site_name" content="Human Rights and Biomedicine"><footer>© Council of Europe 2026 - Legal notice</footer>`, "https://www.coe.int/en/web/oviedo");
    expect(record).toMatchObject({ title: "Oviedo Convention", websiteTitle: "Human Rights and Biomedicine" });
    expect(names(record)).toEqual(["Council of Europe"]);
  });
});

describe("titles", () => {
  it.each([
    ["Flu - NHS", ["NHS"], "www.nhs.uk", "Flu", "Flu"],
    ["Dementia - Symptoms and causes", ["Mayo Clinic"], "www.mayoclinic.org", "Dementia", "Dementia - Symptoms and causes"],
    ["WMA - The World Medical Association-WMA Declaration of Helsinki – Principles", ["World Medical Association"], "www.wma.net",
      "WMA Declaration of Helsinki – Principles", "WMA Declaration of Helsinki – Principles"],
    ["Home - Colegiul Medicilor din România", ["Colegiul Medicilor din România"], "www.cmr.ro", "", "Colegiul Medicilor din România"],
    ["Story - World", ["World Health Organization"], "www.who.int", "", "Story - World"],
  ])("%s", (raw, known, host, heading, title) => {
    expect(bareTitle(raw as string, known as string[], host as string, heading as string)).toBe(title);
  });
});

describe("dates", () => {
  const now = new Date("2027-01-01T12:00:00Z");
  it.each([
    ["2026-12-31T13:26:01+00:00", "2026-12-31"], ["23 Oct 2017, 12:51 p.m.", "2017-10-23"], ["March 19, 2025", "2025-03-19"],
    ["3 februarie 2026", "2026-02-03"], ["24.12.2026 11:06", "2026-12-24"], ["31/07/2024", "2024-07-31"], ["03/04/2026", "2026"],
    ["2011/09/20", "2011-09-20"], ["noiembrie 2024", "2024-11"], ["2019", "2019"], ["1970-01-01", ""], ["2027-01-26", ""], ["12:51", ""], ["", ""],
  ])("%s", (raw, iso) => expect(isoDate(raw, now)).toBe(iso));

  const page = (head: string, body = "") => read(`<title>T</title>${head}<h1>T</h1>${body}`, "https://example.org/t").record.date;
  it("is the last revision for a page kept up to date", () => {
    expect(page(`<meta property="article:published_time" content="2009-12-31"><meta property="article:modified_time" content="2025-11-06">`)).toBe("2025-11-06");
    expect(page("", "<p>Page last reviewed: 03 February 2026 Next review due: 03 February 2029</p>")).toBe("2026-02-03");
    expect(page("", "<p>Ultima actualizare: 24.12.2026</p>")).toBe("2026-12-24");
  });
  it("is the day of publication for news", () => {
    expect(page(`<meta property="og:type" content="article"><meta property="article:published_time" content="2024-12-24">
      <meta property="article:modified_time" content="2024-12-26">`)).toBe("2024-12-24");
    expect(page(`<meta name="author" content="Jane Doe"><meta property="article:published_time" content="2020-01-02">
      <meta property="article:modified_time" content="2026-01-02">`)).toBe("2020-01-02");
  });
  it("is not that of events announced on the page", () => {
    expect(page("", `<section><time datetime="2022-04-06">6</time><time datetime="2026-01-26">26</time></section>`)).toBe("");
  });
});

describe("what the generic translator says", () => {
  const item = { itemType: "blogPost", title: "Story - Site.ro", blogTitle: "Site.ro", date: "2026-12-31T10:00:00", extra: "Section: News", websiteType: "Text",
    creators: [], tags: ["a"], abstractNote: "About." };
  const html = `<title>Story - Site.ro</title><meta property="og:site_name" content="Site.ro"><h1>Story</h1>`;
  it("does not make a newspaper a blog", () => {
    const record = ordinaryPage(item, read(html, "https://site.ro/story").record, parse(html));
    expect(record).toMatchObject({ itemType: "webpage", title: "Story", websiteTitle: "Site.ro", abstractNote: "About.", tags: ["a"] });
    for (const field of ["blogTitle", "extra", "websiteType"]) expect(record).not.toHaveProperty(field);
  });
  it("leaves a blog a blog", () => {
    const record = ordinaryPage(item, read(html, "https://blog.site.ro/story").record, parse(html));
    expect(record).toMatchObject({ itemType: "blogPost", blogTitle: "Site.ro" });
    expect(record).not.toHaveProperty("websiteTitle");
  });
});

describe("PDF files", () => {
  const packet = (inner: string) => `<rdf:RDF><rdf:Description>${inner}<pdf:Producer>x</pdf:Producer></rdf:Description></rdf:RDF>`;
  it("are read from their own packet, not from that of a picture", () => {
    const text = "%PDF-1.7 <rdf:RDF><dc:title>Logo</dc:title></rdf:RDF>"
      + packet("<dc:title><rdf:Alt><rdf:li xml:lang='x-default'>Ghid &amp; norme</rdf:li></rdf:Alt></dc:title><xmp:CreateDate>2024-05-06T10:00:00</xmp:CreateDate><prism:doi>10.1234/x.1</prism:doi>");
    expect(pdfDetails(text)).toEqual({ title: "Ghid & norme", date: "2024-05-06", doi: "10.1234/x.1", language: "" });
  });
  it("give no title of a template and no day of an old original", () => {
    expect(pdfDetails("%PDF /Title (Microsoft Word - raport.doc) /CreationDate (D:20040927) /ModDate (D:20150617)")).toEqual({ title: "", date: "", doi: "", language: "" });
    expect(pdfDetails("%PDF /Title (Annual report \\(draft\\)) /CreationDate (D:20240927101010Z)")).toMatchObject({ title: "Annual report (draft)", date: "2024-09-27" });
  });
});
