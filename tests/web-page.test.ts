import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import {
  applyCitationTags, citationTags, fillThinItem, isBotCheckPage, paperFromTranslatorItem, translatorItemForSaving,
  describePage, webpageFromMeta, webpageFromURL,
} from "../src/modules/api/web-page";
import { nameOfFront, namesOfTags } from "../src/modules/utils/web-metadata";

const journalItem = {
  itemType: "journalArticle",
  title: "Informed consent in forensic practice",
  creators: [
    { firstName: "Sorin", lastName: "Hostiuc", creatorType: "author" },
    { lastName: "World Health Organization", fieldMode: 1, creatorType: "author" },
  ],
  date: "2021-03-04",
  publicationTitle: "Frontiers in Medicine",
  volume: "8",
  pages: "612345",
  ISBN: "978-3-0365-4193-8 3036541939",
  extra: "PMID: 33445566\nDOI: https://doi.org/10.3389/fmed.2021.612345",
  url: "https://www.frontiersin.org/articles/10.3389/fmed.2021.612345/full",
  accessDate: "CURRENT_TIMESTAMP",
  tags: ["consent", { tag: " ethics " }, { tag: "" }],
  attachments: [{ title: "Full Text PDF", mimeType: "application/pdf", url: "https://x.org/a.pdf" }],
  notes: [{ note: "n" }],
  seeAlso: [],
  id: "x1",
  complete: true,
};

describe("translator items", () => {
  it("maps fields for the result list and keeps the JSON for saving", () => {
    const paper = paperFromTranslatorItem(journalItem, "https://page.example");
    expect(paper).toMatchObject({
      id: "web:10.3389/fmed.2021.612345",
      title: "Informed consent in forensic practice",
      year: 2021,
      journal: "Frontiers in Medicine",
      doi: "10.3389/fmed.2021.612345",
      isbn: "9783036541938",
      pdfUrl: "https://x.org/a.pdf",
      sources: ["Web"],
      itemType: "journalArticle",
      url: journalItem.url,
    });
    expect(paper.authors).toEqual([
      { name: "Sorin Hostiuc", firstName: "Sorin", lastName: "Hostiuc", creatorType: "author" },
      { name: "World Health Organization", lastName: "World Health Organization", isCorporate: true, creatorType: "author" },
    ]);
    expect(paper.zoteroJSON).toBe(journalItem);
  });

  it("prepares the JSON the way Zotero's own saver does", () => {
    const json = translatorItemForSaving(journalItem, new Date("2026-10-25T09:00:00.123Z"));
    for (const field of ["attachments", "notes", "seeAlso", "id", "complete"]) expect(json).not.toHaveProperty(field);
    expect(json.creators).toEqual([
      { firstName: "Sorin", lastName: "Hostiuc", creatorType: "author" },
      { name: "World Health Organization", creatorType: "author" },
    ]);
    expect(json.tags).toEqual([{ tag: "consent", type: 1 }, { tag: "ethics", type: 1 }]);
    expect(json.accessDate).toBe("2026-10-25T09:00:00Z");
    expect(journalItem.accessDate).toBe("CURRENT_TIMESTAMP");
  });
});

describe("pages without a translator", () => {
  const parse = (html: string) => new JSDOM(html).window.document as unknown as Document;

  it.each([
    ["Realizat de <a>Pixel Forge</a>", []], ["Web design: Pixel Forge", []], ["Design și dezvoltare web de Pixel Forge", []], ["Site web realizat și întreținut de către Pixel Forge", []],
    ["Conținutul site-ului este scris de Pixel Forge", [{ firstName: "Pixel", lastName: "Forge", creatorType: "author" }]], ["Website developed and maintained by Pixel Forge", []],
    ["Autor: Pixel Forge", [{ firstName: "Pixel", lastName: "Forge", creatorType: "author" }]],
  ])("does not take whoever built the site for the author: %s", (credit, creators) => {
    const doc = parse(`<html><head><title>Program de lucru</title><meta name="author" content="Pixel Forge"></head>
      <body class="post-template-default single-post"><h1>Program de lucru</h1><footer>${credit}</footer></body></html>`);
    expect(webpageFromMeta(doc, "https://clinica-exemplu.ro/program").creators).toEqual(creators);
  });

  it.each([
    "<article><h1>Spitalele</h1><p>Text.</p><footer>Material realizat de Ana Popescu</footer></article><footer>\u00a9 Ziarul Exemplu</footer>",
    "<h1>Spitalele</h1><p>Text.</p><footer>Articol realizat de Ana Popescu</footer>",
    "<h1>Spitalele</h1><p>Text.</p><div class='article-footer'>Reportaj realizat de: Ana Popescu. Foto: Ion Pop</div>",
    "<h1>Spitalele</h1><p>Text.</p><div class='post-footer'>Written and created by Ana Popescu</div>",
    "<article><h1>Spitalele</h1><p>Text.</p><div class='credits'>Realizat de Ana Popescu</div></article>",
    "<h1>Spitalele</h1><p class='byline'>Ana Popescu</p><p>Text.</p><footer>Realizat de Ana Popescu</footer>",
  ])("keeps the journalist whose piece is signed at its end %#", (body) => {
    const doc = parse(`<html><head><title>Spitalele</title><meta name="author" content="Ana Popescu"></head><body>${body}</body></html>`);
    expect(webpageFromMeta(doc, "https://ziarul-exemplu.ro/spitale").creators).toEqual([{ firstName: "Ana", lastName: "Popescu", creatorType: "author" }]);
  });

  it.each([
    ["2025-04-06T23:00:00+00:00", "Page last reviewed: 07 April 2025", "2025-04-07"],
    ["2025-04-06T23:00:00.000Z", "Publicat la 7 aprilie 2025", "2025-04-07"],
    ["2025-04-07T01:30:00Z", "April 6, 2025", "2025-04-06"],
    ["2025-04-06T23:00:00Z", "6 April 2025. Events: 7 April 2025", "2025-04-06"],
    ["2025-04-06T23:00:00Z", "No day is shown", "2025-04-06"],
    ["2025-04-06T14:00:00Z", "Next meeting: 7 April 2025", "2025-04-06"],
    ["2025-04-06T23:00:00+03:00", "Next meeting: 7 April 2025", "2025-04-06"],
    ["2025-04-06", "Next meeting: 7 April 2025", "2025-04-06"],
  ])("takes the day the page shows: %s, %s", (declared, text, date) => {
    const head = (meta: string) => parse(`<html><head><title>Asthma</title>${meta}</head><body><h1>Asthma</h1><p>${text}</p></body></html>`);
    expect(webpageFromMeta(head(`<meta property="article:published_time" content="${declared}">`), "https://x.org/a").date).toBe(date);
    expect(webpageFromMeta(head(`<script type="application/ld+json">${JSON.stringify({ "@type": "WebPage", dateModified: declared })}</script>`), "https://x.org/a").date).toBe(date);
  });

  const page = (head: string, body: string) => parse(`<html><head>${head}</head><body>${body}</body></html>`);

  it.each([
    ["Bun venit", "", ""], ["Welcome to our website", "", ""], ["Retete si povesti", "", ""], ["Sănătate pentru toți", "", ""], ["Cel mai bun spital din oraș", "", ""],
    ["Bine ați venit pe site-ul Spitalului Județean Exemplu", "", ""], ["Asociația Medicilor Exemplu", "", ""],
    ["Bun venit la Alt Domeniu", "Alt Domeniu", "Alt Domeniu"],
  ])("takes from the front page %s only a name", (front, site, org) => {
    expect(nameOfFront(front, "alt-domeniu.ro")).toBe(site);
    const { record } = describePage(page("<title>Program</title>", "<h1>Program</h1>"), "https://alt-domeniu.ro/p", { site: nameOfFront(front, "alt-domeniu.ro"), org: "" });
    expect(record.creators).toEqual(org ? [{ name: org, creatorType: "author" }] : []);
    expect(record.websiteTitle).toBe(site || "alt-domeniu.ro");
  });

  it.each([
    ['<p>Data evenimentului: <time datetime="2026-10-15">15 octombrie 2026</time></p>', ""],
    ['<div class="event-date"><time datetime="2026-10-15">15 octombrie</time></div>', ""],
    ['<p>Publicat: <time datetime="2026-09-01">1 septembrie 2026</time></p><p>Când: <time datetime="2026-10-15">15 octombrie 2026</time></p>', "2026-09-01"],
    ['<p><time datetime="2026-09-01">1 septembrie 2026</time></p>', "2026-09-01"],
    ['<div class="prevent-scroll"><time datetime="2026-09-01">1 septembrie 2026</time></div>', "2026-09-01"],
  ])("does not date a page by the event it announces: %s", (body, date) => {
    expect(webpageFromMeta(page("<title>Conferința de toamnă</title>", "<h1>Conferința de toamnă</h1>" + body), "https://x.org/a").date).toBe(date);
  });

  it("knows the day of an event from its JSON-LD", () => {
    const ld = `<script type="application/ld+json">{"@type":"Event","name":"Conferința","startDate":"2026-10-15T09:00"}</script>`;
    expect(webpageFromMeta(page("<title>Conferința</title>" + ld, '<h1>Conferința</h1><p><time datetime="2026-10-15">joi</time></p>'), "https://x.org/a").date).toBe("");
  });

  it.each([
    ["John Smith, MD", ["Smith/John"]], ["Dr. John Smith, M.D., Ph.D.", ["Smith/John"]], ["John Smith MD and Jane Doe, PhD", ["Smith/John", "Doe/Jane"]],
    ["Prof. univ. dr. Ion Popescu", ["Popescu/Ion"]], ["Smith, John", ["Smith/John"]], ["Jane Doe, MD, John Smith, MPH", ["Doe/Jane", "Smith/John"]],
    ["Brown, MA; Kim, DO", ["Brown/MA", "Kim/DO"]], ["Yo-Yo Ma", ["Ma/Yo-Yo"]], ["Kim Do", ["Do/Kim"]], ["Drew Profit", ["Profit/Drew"]],
  ])("leaves out academic titles: %s", (author, names) => {
    const { creators } = webpageFromMeta(page(`<title>A</title><meta name="author" content="${author}">`, "<h1>A</h1>"), "https://x.org/a");
    expect(creators.map((c: any) => `${c.lastName}/${c.firstName}`)).toEqual(names);
  });

  it("takes the day a signed text came out from its own words", () => {
    expect(webpageFromMeta(page('<title>A</title><meta name="author" content="Ana Pop">',
      "<h1>A</h1><p>Publicat la 3 februarie 2025, actualizat la 9 februarie 2025</p>"), "https://x.org/a").date).toBe("2025-02-03");
  });

  it("keeps the initials in scholarly tags", () => {
    const tags = ["Van den Berg, MA", "Kim, DO", "Brown, J, PhD"].map(a => `<meta name="citation_author" content="${a}">`).join("");
    expect(webpageFromMeta(page("<title>A</title>" + tags, "<h1>A</h1>"), "https://x.org/a").creators.map((c: any) => `${c.lastName}/${c.firstName}`))
      .toEqual(["Van den Berg/MA", "Kim/DO", "Brown/J"]);
  });

  it.each([
    ['<article><h1>Ministrul a plecat de la conferință</h1><time datetime="2026-09-01">1 septembrie 2026</time><p>Text</p></article>', "2026-09-01"],
    ['<article><h1>Știre</h1><p>Ministrul a plecat mai devreme de la conferință <time datetime="2026-09-01">1 septembrie 2026</time></p></article>', ""],
    ['<article><h1>Știre</h1><span class="categorie">Evenimente</span> <time datetime="2026-03-03">3 martie 2026</time><p>T</p></article>', ""],
    ['<meta property="article:section" content="Evenimente"><article><h1>Știre</h1><span>Evenimente</span> <time datetime="2026-03-03">3 martie 2026</time><p>T</p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p>Rezumatul zilei: cum începe</p><time datetime="2026-03-03">3 martie 2026</time></article>', "2026-03-03"],
    ['<div class="js-event-tracker"><article><h1>Știre</h1><time datetime="2026-03-03">3 martie 2026</time></article></div>', "2026-03-03"],
    ['<article><h1>Știre</h1><p>de <a rel="author">Ana Pop</a>, <time datetime="2026-03-03">3 martie 2026</time></p></article>', "2026-03-03"],
    ['<article><time datetime="2026-03-03">3 martie 2026</time><h1>Știre</h1></article>', "2026-03-03"],
    ['<article><h1>Festival</h1><p>Are loc pe <time datetime="2025-05-20">20 mai 2025</time></p></article>', ""],
    ['<article><h1>Spectacol</h1><p>Premiera: <time datetime="2026-02-14">14 februarie 2026</time></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time>, ora 18:00, Sala Mare</p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time>, Ateneul Exemplu</p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time></p><p>Ora 18:00, Sala Mare</p></article>', ""],
    ['<div><h1>Recital</h1><p class="date">14 februarie 2026, ora 18:00, Sala Mare</p></div>', ""],
    ['<article><h1>Știre</h1><p><time datetime="2026-03-03">3 martie 2026</time>, ora 10:30</p><p>Text.</p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p><time datetime="2026-03-03">3 martie 2026</time>, 10:30 | 5 comentarii</p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p><time datetime="2026-03-03">3 martie 2026</time> de <a rel="author">Ana Pop</a></p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p><time datetime="2026-03-03">3 martie 2026</time> <a href="/categorie/sanatate">Sănătate</a></p></article>', ""],
    ['<article><h1>Știre</h1><p>Publicat: <time datetime="2026-03-03">3 martie 2026</time>, 10:30 | Actualizat: 4 martie 2026, 11:00</p></article>', "2026-03-04"],
    ['<article><h1>Știre</h1><p class="author">Ana Pop</p><p>Publicat: <time datetime="2026-03-03">3 martie 2026</time>, 10:30 | Actualizat: 4 martie 2026, 11:00</p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p><time datetime="2026-03-03">3 martie 2026</time> · 5 min read · by <span class="author">Ana Pop and Ion Rus</span></p></article>', "2026-03-03"],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time>, de la ora 19, la Filarmonică</p></article>', ""],
    ['<article><h1>Curs</h1><p><time datetime="2026-02-14">14 februarie 2026</time> <a href="/i">Înscrie-te</a></p></article>', ""],
    ['<article><h1>Curs</h1><p><time datetime="2026-02-14">14 februarie 2026</time>, 19.00 – 22.00</p></article>', ""],
    ['<article><h1>Gala</h1><p><b>Premiera</b> <time datetime="2026-02-14">14 februarie 2026</time></p></article>', ""],
    ['<article><h1>Gala</h1><p>Gala <time datetime="2026-02-14">14 februarie 2026</time></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> <a href="/categorie/bilete/recital">Cumpără bilete</a></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> <a href="/autori/inscriere-atelier">Înscrie-te la atelier</a></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> · <a class="tag" href="/locuri/t">Teatrul de Stat Proba</a></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> <span class="event-category">Sala Mică, etaj 2</span></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> · <a class="author-guest" href="/invitati/r">Invitat: Radu Popa</a></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> · <span class="comments">Locuri limitate</span></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> · 90 min</p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> de Teatrul Mic</p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time> – <time datetime="2026-02-16">16 februarie 2026</time></p></article>', ""],
    ['<article><h1>Festival</h1><p><time datetime="2026-02-14">14</time> – <time datetime="2026-02-16">16 februarie 2026</time></p></article>', ""],
    ['<article><h1>Festival</h1><p><time datetime="2026-02-14">14 februarie 2026, ora 19, Sala Mare</time></p></article>', ""],
    ['<article><h1>Recital</h1><p>Data: <time datetime="2026-02-14">14 februarie 2026</time>, Sala Mare</p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time></p><p><a href="/harta">Vezi pe hartă</a></p></article>', ""],
    ['<article><h1>Recital</h1><p><time datetime="2026-02-14">14 februarie 2026</time></p><ul><li>Casa de Cultură</li><li>Intrare liberă</li></ul></article>', ""],
    ['<article><h1>Știre</h1><p class="byline">By <a>Ana Pop</a> on <time datetime="2026-03-03">3 martie 2026</time></p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p>Publicat de <a rel="author">Ana Pop</a> pe <time datetime="2026-03-03">3 martie 2026</time>, 10:30</p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p>Marți, <time datetime="2026-03-03">3 martie 2026</time> <a>Distribuie pe Facebook</a> · Timp de citire: 5 minute</p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p><time class="published" datetime="2026-03-03">3 martie 2026</time><time class="updated" datetime="2026-03-04">4 martie 2026</time></p></article>', "2026-03-03"],
    ['<article><h1>Știre</h1><p><time datetime="2026-03-03">acum 2 zile</time></p></article>', "2026-03-03"],
    ['<article><h1>Anunț</h1><p><strong><time datetime="2026-02-14">14 februarie 2026</time></strong>, Ateneul Probei</p></article>', ""],
    ['<article><h1>Anunț</h1><p><span class="icon-calendar"><time datetime="2026-02-14">14 februarie 2026</time></span> <span class="icon-pin">Ateneul Probei</span></p></article>', ""],
    ['<article><h1>Anunț</h1><p><a href="/calendar"><time datetime="2026-02-14">14 februarie 2026</time></a> · Cumpără bilete</p></article>', ""],
    ['<article><h1>Anunț</h1><p>Vă așteptăm <strong><time datetime="2026-02-14">14 februarie 2026</time></strong></p></article>', ""],
    ['<article><h1>Anunț</h1><p><em><strong><time datetime="2026-02-14">14 februarie 2026</time></strong></em>, ora 19, la sediu</p></article>', ""],
    ['<article><h1>Anunț</h1><p>Când: <b><time datetime="2026-02-14">14 februarie 2026</time></b></p></article>', ""],
    ['<article><h1>Anunț</h1><p><b><time datetime="2026-02-14">14 februarie 2026</time></b></p><p>Ora 18:00, Sala Mare</p></article>', ""],
    ['<article><h1>Anunț</h1><p><strong><time datetime="2026-02-14">14 februarie 2026</time></strong></p></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><p>Publicat: <strong><time datetime="2026-02-14">14 februarie 2026</time></strong></p></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><div><span><time datetime="2026-02-14">14 februarie 2026</time></span> <span>10:30</span></div></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><div><span class="posted-on"><a href="/p"><time class="entry-date published" datetime="2026-03-03">3 martie 2026</time></a></span> <span class="byline">de <a>Ioana Mureșan</a></span></div></article>', "2026-03-03"],
    ['<article><h1>Anunț</h1><div>Publicat pe <span class="posted-on"><a href="/p"><time class="entry-date published" datetime="2026-03-03">3 martie 2026</time><time class="updated" datetime="2026-03-05">5 martie 2026</time></a></span> <span class="byline">de <a>Ioana Mureșan</a></span></div></article>', "2026-03-03"],
    ['<article><h1>Anunț</h1><div><span class="posted-on"><a href="/p"><time class="entry-date published" datetime="2026-03-03">3 martie 2026</time></a></span> <span class="byline">de <a>Ioana Mureșan</a></span> <span class="cat-links">Posted in <a>Sănătate</a></span></div></article>', "2026-03-03"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T19:00">14 februarie, ora 19, Ateneul Probei</time></article>', ""],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T19:00">sâmbătă, ora 19:00, în Parcul Central</time></article>', ""],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T19:00">Porțile se deschid la 19:00</time></article>', ""],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T19:00">19:00</time></article>', ""],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T19:00">14 februarie 2026</time> <time datetime="2026-02-14T22:00">ora 22:00, Sala Mare</time></article>', ""],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T18:00">14 februarie 2026, 18:00</time> – <time datetime="2026-02-14T20:00">20:00</time></article>', ""],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14">14 februarie 2026</time> <time datetime="2026-02-14">Sala Mare</time></article>', ""],
    ['<article><h1>Anunț</h1><ul><li>Data: <time datetime="2026-02-14">14 februarie 2026</time></li><li>Organizator: Asociația Proba</li></ul></article>', ""],
    ['<article><h1>Anunț</h1><p>Data: <time datetime="2026-02-14">14 februarie 2026</time></p><p>Durata: 90 de minute</p></article>', ""],
    ['<article><h1>Anunț</h1><dl><dt>Data</dt><dd><time datetime="2026-02-14">14 februarie 2026</time></dd></dl></article>', ""],
    ['<article><h1>Anunț</h1><p>Data publicării: <time datetime="2026-02-14">14 februarie 2026</time></p></article>', "2026-02-14"],
    ['<article><h1>Știre</h1><p>Publicat: <time datetime="2026-02-14T10:30">14 februarie 2026, 10:30</time> Actualizat: <time datetime="2026-02-14T11:00">14 februarie 2026, 11:00</time></p></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14">14 februarie</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T10:30">sâmbătă, 14 feb.</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14">Feb 14</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14">3 days ago</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14">acum o săptămână</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14"></time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T10:30">14 februarie 2026</time> <time datetime="2026-02-14T10:30">10:30</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14">14 februarie 2026</time> <time datetime="2026-02-14">14 feb.</time></article>', "2026-02-14"],
    ['<article><h1>Anunț</h1><time datetime="2026-02-14T10:30">14 februarie 2026</time><time class="updated" datetime="2026-02-14T12:00">14 februarie 2026</time></article>', "2026-02-14"],
    ['<div><h1>Știre</h1><p class="date">3 martie 2026, 10:30</p></div>', "2026-03-03"],
    ['<h1>Spectacol</h1><p><b>Premiera:</b> <time datetime="2026-02-14">14 februarie 2026</time></p>', ""],
    [`<article><h1>Istoric</h1><p>${"Text lung. ".repeat(60)}</p><p><time datetime="2025-05-20">20 mai 2025</time></p></article>`, ""],
    ['<h1>Conferința</h1><dl><dt>Când</dt><dd><time datetime="2026-10-15">15 octombrie 2026</time></dd></dl>', ""],
    ["<h1>Ordinul 12</h1><p>Ordinul a fost publicat la 5 mai 2015 în Monitorul Oficial.</p>", ""],
    ["<h1>Ordinul 12</h1><p>Publicat la 5 mai 2015 în Monitorul Oficial nr. 3.</p>", ""],
    ["<h1>The order</h1><p>The order was published on 5 May 2015.</p>", ""],
  ])("tells the day of the page from other days: %s", (body, date) => {
    expect(webpageFromMeta(page("<title>A</title>", body), "https://x.org/a").date).toBe(date);
  });

  it.each([
    ["Servicii medicale și analize", "servicii.ro", ""], ["Ultimele știri", "stiri-zi.ro", ""], ["My Website", "x.ro", ""],
    ["Tot Ce Trebuie Să Știe Viitoarele Mame", "mame.ro", ""], ["Cele Mai Bune Rețete Pentru Iarnă", "retete.ro", ""], ["Rețete Simple Pentru Iarnă", "retete.ro", ""],
    ["Cum alegi un Spital bun", "alegeri-bune.ro", ""], ["Grădina mea de legume", "gradina-mea.ro", ""], ["Best Hospital for You", "x.org", ""], ["Find the Right School", "x.org", ""],
    ["Centers for Disease Control and Prevention", "cdc.gov", "Centers for Disease Control and Prevention"], ["Școala Gimnazială Exemplu", "x.ro", ""],
    ["Grădina Mea", "gradina-mea.ro", "Grădina Mea"], ["Just another WordPress site", "x.ro", ""],
    ["Sănătatea Azi", "sanatatea-azi.ro", "Sănătatea Azi"], ["World Medical Association", "wma.net", "World Medical Association"],
    ["The Hastings Center", "thehastingscenter.org", "The Hastings Center"], ["TRIBUNALUL EXEMPLU", "te.ro", "TRIBUNALUL EXEMPLU"],
    ["Spitalul tău de încredere din 1998", "spital-exemplu.ro", ""], ["Asociația care te ajută când ai nevoie", "ajutor.ro", ""], ["Ministerele și bugetele lor", "buget.ro", ""], ["Cum am slăbit acasă", "casa.ro", ""], ["General Medical Council", "gmc-uk.org", "General Medical Council"], ["Cum am slăbit acasă", "casa-mea.ro", ""], ["European Data Protection Board", "edpb.europa.eu", "European Data Protection Board"], ["Ten Ideas Parents Share", "tips.com", ""],
  ])("reads the undeclared title %s of %s as %s", (title, host, name) => {
    expect(nameOfFront(title, host)).toBe(name);
  });

  it("does not take a likely name of the site for its owner", () => {
    const { record } = describePage(page("<title>Informed Consent (Stanford Encyclopedia of Philosophy)</title>", "<h1>Informed Consent</h1>"), "https://plato.stanford.edu/x");
    expect([record.websiteTitle, record.creators]).toEqual(["Stanford Encyclopedia of Philosophy", []]);
  });

  it("tells degrees from initials in scholarly tags", () => {
    const names = (...tags: string[]) => namesOfTags(tags).map(c => `${c.lastName}/${c.firstName}`);
    expect(names("Jane Roe, PhD", "John Poe, MD")).toEqual(["Roe/Jane", "Poe/John"]);
    expect(names("García Márquez, MD", "Kim, DO")).toEqual(["García Márquez/MD", "Kim/DO"]);
    expect(names("de la Cruz, JD", "Jane Roe, PhD")).toEqual(["de la Cruz/JD", "Roe/Jane"]);
    expect(names("Brown, J, PhD", "Jane Roe")).toEqual(["Brown/J", "Roe/Jane"]);
  });

  it("trusts a name the site declares, and town halls", () => {
    expect(nameOfFront("Povești de seară", "alt-domeniu.ro", true)).toBe("Povești de seară");
    expect(nameOfFront("Bun venit", "alt-domeniu.ro", true)).toBe("");
    expect(nameOfFront("Primăria Comunei Exemplu", "alt-domeniu.ro", true)).toBe("Primăria Comunei Exemplu");
  });

  it("does not date a page by a list of news, and takes its own revision", () => {
    const news = "<h1>Comunicate</h1><p>Publicat la 29.12.2026 Posturi</p><p>Publicat la 17.12.2026 Comunicat</p>";
    const date = (body: string, url: string) => webpageFromMeta(page("<title>A</title>", body), url).date;
    expect(date(news, "https://x.ro/comunicate")).toBe("");
    expect(date("<h1>Consiliul</h1><p>Publicat la 29.12.2026 Posturi</p>", "https://x.ro/")).toBe("");
    expect(date("<h1>Introduction</h1><p>Updated: 3 February 2026. Latest changes. First published February 2005.</p>", "https://x.org/intro")).toBe("2026-02-03");
  });

  it("prefers the heading to the name the site puts in every title", () => {
    const head = '<title>Spitalul Județean Exemplu</title><meta property="og:title" content="Spitalul Județean Exemplu"><meta property="og:site_name" content="Spitalul Județean Exemplu">';
    expect(webpageFromMeta(page(head, "<h1>Secția de urgență</h1>"), "https://sje.ro/urgente").title).toBe("Secția de urgență");
  });

  it("leaves out a day that does not exist", () => {
    expect(webpageFromMeta(page('<title>A</title><meta name="date" content="2025-02-30">', "<h1>A</h1>"), "https://x.org/a").date).toBe("2025-02");
  });

  it("builds a webpage record from the meta tags", () => {
    const doc = parse(`<html lang="ro"><head>
      <title>Ignored tab title</title>
      <meta property="og:title" content="Proiecte  IT">
      <meta property="og:site_name" content="medleg.ro">
      <meta name="author" content="Sorin Hostiuc; Pop, Maria; https://x.org/me; Redacția">
      <meta property="article:published_time" content="2026-05-01T10:00:00Z">
      <meta name="description" content="Instrumente pentru cercetare.">
      </head><body></body></html>`);
    expect(webpageFromMeta(doc, "https://medleg.ro/it")).toEqual({
      itemType: "webpage",
      title: "Proiecte IT",
      websiteTitle: "medleg.ro",
      creators: [
        { firstName: "Sorin", lastName: "Hostiuc", creatorType: "author" },
        { lastName: "Pop", firstName: "Maria", creatorType: "author" },
      ],
      date: "2026-05-01",
      abstractNote: "Instrumente pentru cercetare.",
      language: "ro",
      url: "https://medleg.ro/it",
      accessDate: "CURRENT_TIMESTAMP",
    });
  });

  it("falls back to the tab title, then the link", () => {
    const titled = parse("<title> A page </title>");
    expect(webpageFromMeta(titled, "https://a.org").title).toBe("A page");
    const bare = parse("<p>x</p>");
    expect(webpageFromMeta(bare, "https://a.org").title).toBe("https://a.org");
  });

  it("recognises robot-check pages served as HTTP 200", () => {
    const akamai = `<html><head><meta http-equiv="refresh" content="5; URL='/x?bm-verify=AAQ'" />
      <title>&nbsp;</title><script>var i = 1;</script></head><body></body></html>`;
    expect(isBotCheckPage(parse(akamai), akamai)).toBe(true);
    const cloudflare = "<html><head><title>Just a moment...</title></head><body></body></html>";
    expect(isBotCheckPage(parse(cloudflare), cloudflare)).toBe(true);
    const page = "<html><head><title>Proiecte IT</title></head><body><p>text</p></body></html>";
    expect(isBotCheckPage(parse(page), page)).toBe(false);
  });

  it("recognises a robot check whose title is in another language", () => {
    const localized = `<html><head><title>Doar un moment...</title></head><body>
      <div id="challenge-stage"></div><script>window._cf_chl_opt = { cType: "managed" };</script>
      ${"<p>.</p>".repeat(800)}</body></html>`;
    expect(isBotCheckPage(parse(localized), localized)).toBe(true);
  });

  it("reads title, authors, date and site from JSON-LD", () => {
    const doc = parse(`<html lang="en"><head><title>Ignored</title>
      <script type="application/ld+json">{ "@context": "https://schema.org", "@graph": [
        { "@type": "WebSite", "name": "Wrong" },
        { "@type": "NewsArticle", "headline": "Autopsy findings in 2025",
          "author": [{ "@type": "Person", "name": "Jane Doe" },
                     { "@type": "Person", "givenName": "Ion", "familyName": "Popescu" },
                     { "@type": "Organization", "name": "News Desk" }],
          "datePublished": "2025-02-03T08:00:00+02:00",
          "publisher": { "@type": "Organization", "name": "Example News" },
          "description": "What the report found." } ] }</script>
      <script type="application/ld+json">{ broken</script>
      </head><body></body></html>`);
    const record = webpageFromMeta(doc, "https://news.example.org/a");
    expect(record).toMatchObject({
      title: "Autopsy findings in 2025",
      websiteTitle: "Example News",
      date: "2025-02-03",
      abstractNote: "What the report found.",
      language: "en",
      accessDate: "CURRENT_TIMESTAMP",
    });
    expect(record.creators).toEqual([
      { firstName: "Jane", lastName: "Doe", creatorType: "author" },
      { lastName: "Popescu", firstName: "Ion", creatorType: "author" },
      { name: "News Desk", creatorType: "author" },
    ]);
  });

  it("reads the heading, byline and date from the body when nothing declares them", () => {
    const doc = parse(`<html><head><title>Story about bones | Example</title></head><body>
      <aside><span class="author">Comment Writer</span></aside>
      <article><h1> Story about bones </h1>
        <p class="byline">By Jane Doe and John Smith</p>
        <time datetime="2024-11-30T09:15">30 Nov</time></article></body></html>`);
    const record = webpageFromMeta(doc, "https://www.example.org/story");
    expect(record).toMatchObject({ title: "Story about bones", websiteTitle: "Example", date: "2024-11-30" });
    expect(record.creators.map((c: any) => c.lastName)).toEqual(["Doe", "Smith"]);
  });

  it("reads the citation the page declares in property= tags", () => {
    const doc = parse(`<html><head>
      <meta property="og:title" content="(PDF) Consent in prison">
      <meta property="citation_title" content="Consent in prison">
      <meta property="citation_author" content="Hostiuc Sorin">
      <meta property="citation_author" content="Dermengiu D.">
      <meta property="citation_publication_date" content="2015/06/01">
      <meta property="citation_journal_title" content="Romanian Journal of Legal Medicine">
      <meta property="citation_publisher" content="Romanian Society of Legal Medicine">
      <meta property="citation_issn" content="1221-8618">
      <meta property="citation_firstpage" content="12"><meta property="citation_lastpage" content="18">
      <script type="application/ld+json">{ "@type": "ScholarlyArticle", "author": [
        { "@type": "Person", "name": "Sorin Hostiuc" }, { "@type": "Person", "name": "Dan Dermengiu" }] }</script>
      </head><body></body></html>`);
    const tags = citationTags(doc);
    expect(tags).toEqual({
      title: "Consent in prison",
      creators: [
        { lastName: "Hostiuc", firstName: "Sorin", creatorType: "author" },
        { lastName: "Dermengiu", firstName: "Dan", creatorType: "author" },
      ],
      date: "2015-06-01",
      publicationTitle: "Romanian Journal of Legal Medicine",
      pages: "12-18",
      ISSN: "1221-8618",
      publisher: "Romanian Society of Legal Medicine",
    });
    expect(webpageFromMeta(doc, "https://rg.example/p").creators).toEqual(tags.creators);

    const guessed: Record<string, any> = { itemType: "journalArticle", title: "(PDF) Consent in prison",
      creators: [], date: "2026-09-26", publicationTitle: "ResearchGate" };
    applyCitationTags(guessed, tags);
    expect(guessed).toMatchObject({ title: "Consent in prison", date: "2015-06-01",
      publicationTitle: "Romanian Journal of Legal Medicine", pages: "12-18" });
    expect(guessed).not.toHaveProperty("publisher");
    const page: Record<string, any> = { itemType: "webpage", title: "T" };
    applyCitationTags(page, tags);
    expect(page).not.toHaveProperty("publicationTitle");
    expect(page.date).toBe("2015-06-01");
  });

  it("keeps the order of citation authors written with a comma", () => {
    const doc = parse(`<meta name="citation_author" content="de la Cruz, Ana Maria">
      <script type="application/ld+json">{ "@type": "ScholarlyArticle", "author": { "@type": "Person", "name": "Ana Maria de la Cruz" } }</script>`);
    expect(citationTags(doc).creators).toEqual([{ lastName: "de la Cruz", firstName: "Ana Maria", creatorType: "author" }]);
  });

  it("drops the site name the title ends with", () => {
    const doc = parse(`<meta property="og:title" content="Story - Example News">
      <meta property="og:site_name" content="Example News">`);
    expect(webpageFromMeta(doc, "https://example.org/s").title).toBe("Story");
  });
});

describe("pages that cannot be read", () => {
  it("builds a record from the link alone", () => {
    expect(webpageFromURL("https://www.example.org/news/2025/02/forensic-autopsy-findings-12345.html")).toEqual({
      itemType: "webpage",
      title: "Forensic autopsy findings",
      websiteTitle: "example.org",
      creators: [],
      url: "https://www.example.org/news/2025/02/forensic-autopsy-findings-12345.html",
      accessDate: "CURRENT_TIMESTAMP",
    });
    expect(webpageFromURL("https://example.org/a/123").title).toBe("example.org");
  });

  it("fills only the gaps of a thin translator record", () => {
    const fromPage = { title: "T", creators: [{ name: "Desk", creatorType: "author" }], date: "2025-01-02",
      websiteTitle: "Site", abstractNote: "A", language: "ro", url: "https://s.org/x" };
    const thin: Record<string, any> = { itemType: "webpage", title: "Own title", creators: [], url: "https://s.org/x" };
    fillThinItem(thin, fromPage);
    expect(thin).toMatchObject({ title: "Own title", creators: fromPage.creators, date: "2025-01-02",
      websiteTitle: "Site", accessDate: "CURRENT_TIMESTAMP" });
    const blog: Record<string, any> = { itemType: "blogPost", title: "B", creators: [], date: "2020" };
    fillThinItem(blog, fromPage);
    expect(blog).toMatchObject({ date: "2020", blogTitle: "Site" });
    const article: Record<string, any> = { itemType: "journalArticle", title: "J", creators: [] };
    fillThinItem(article, fromPage);
    expect(article.creators).toEqual([]);
  });
});
