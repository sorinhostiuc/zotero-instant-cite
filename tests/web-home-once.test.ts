import { beforeEach, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { translateWebPage } from "../src/modules/api/web-page";
import { fakeZotero } from "./helpers/fake-zotero";

const asked: string[] = [];
let home = 200;
beforeEach(() => {
  asked.length = 0;
  fakeZotero();
  vi.stubGlobal("DOMParser", new JSDOM("").window.DOMParser);
  Object.assign((globalThis as any).Zotero, {
    HTTP: {
      request: async (_: string, url: string) => {
        asked.push(url);
        const front = new URL(url).pathname === "/";
        return {
          status: front ? home : 200, responseURL: url, getResponseHeader: () => "text/html",
          responseText: front ? "<html><head><title>Asociația Exemplu</title></head><body><p>Bine ați venit pe pagina noastră.</p></body></html>"
            : `<html><head><title>Pagina ${url}</title></head><body><h1>Ghidul ${new URL(url).pathname.slice(1)}</h1><p>${"Text lung. ".repeat(40)}</p></body></html>`,
        };
      },
      wrapDocument: (d: unknown) => d,
    },
    Translate: { Web: class { setDocument() {} setHandler() {} async getTranslators() { return []; } } },
  });
});

const fronts = () => asked.filter(u => new URL(u).pathname === "/");

it("asks for the front page of a site once for all links of a list", async () => {
  const links = ["https://asociatia-exemplu.ro/a", "https://asociatia-exemplu.ro/b", "https://asociatia-exemplu.ro/c"];
  const found = await Promise.all(links.map(l => translateWebPage(l)));
  expect(fronts()).toEqual(["https://asociatia-exemplu.ro/"]);
  expect(found.map(r => (r.results[0] as any).zoteroJSON.websiteTitle)).toEqual(Array(3).fill("Asociația Exemplu"));
});

it("asks again after a front page that did not answer", async () => {
  home = 500;
  await translateWebPage("https://alt-exemplu.ro/a");
  home = 200;
  await translateWebPage("https://alt-exemplu.ro/b");
  expect(fronts()).toHaveLength(2);
});
