import { expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { translateWebPage } from "../src/modules/api/web-page";
import { fakeZotero } from "./helpers/fake-zotero";

it("reads an old page in the charset its meta tag names", async () => {
  const html = (title: string) => `<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-2"><title>${title}</title></head><body><h1>${title}</h1><p>${"Text. ".repeat(80)}</p></body></html>`;
  // "\u00cengrijirea r\u0103nilor \u015fi" in ISO 8859-2
  const bytes = Uint8Array.from([...html("\u00ce").split("\u00ce").flatMap((part, i) => [...(i ? [0xce, ...Buffer.from("ngrijirea r"), 0xe3, ...Buffer.from("nilor "), 0xba, 0x69] : []), ...Buffer.from(part)])]);
  fakeZotero();
  vi.stubGlobal("DOMParser", new JSDOM("").window.DOMParser);
  const asked: string[] = [];
  Object.assign((globalThis as any).Zotero, {
    HTTP: {
      request: async (_: string, url: string, options: any) => {
        asked.push(options.responseType);
        const front = new URL(url).pathname === "/";
        if (front) return { status: 404, getResponseHeader: () => "text/html" };
        return options.responseType === "arraybuffer" ? { status: 200, response: bytes.buffer }
          : { status: 200, responseURL: url, getResponseHeader: () => "text/html", responseText: new TextDecoder().decode(bytes) };
      },
      wrapDocument: (d: unknown) => d,
    },
    Translate: { Web: class { setDocument() {} setHandler() {} async getTranslators() { return []; } } },
  });
  const { results } = await translateWebPage("https://vechi-exemplu.ro/rani");
  expect(results[0].title).toBe("\u00cengrijirea r\u0103nilor \u015fi");
  expect(asked.filter(t => t === "arraybuffer")).toHaveLength(1);
});
