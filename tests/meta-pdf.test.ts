import { describe, expect, it, vi } from "vitest";

vi.mock("../src/modules/preferences", () => ({ isAutoDownloadPDF: () => false }));

import { downloadAndOpenPDF } from "../src/modules/zotero-bridge";

describe("PDF download after the name parser moved", () => {
  it("attaches the direct PDF", async () => {
    const attachments: number[] = [];
    (globalThis as any).Zotero = {
      log: vi.fn(), launchFile: vi.fn(), launchURL: vi.fn(),
      Items: { get: () => ({ attachmentContentType: "application/pdf", getFilePathAsync: async () => "x.pdf" }) },
      Attachments: { importFromURL: vi.fn(async () => { attachments.push(1); }) },
    };
    const item = { id: 1, libraryID: 1, getAttachments: () => attachments, getField: () => "" };
    await expect(downloadAndOpenPDF(item as any, { pdfUrl: "https://example.invalid/a.pdf" } as any)).resolves.toBe("downloaded");
    expect((globalThis as any).Zotero.Attachments.importFromURL).toHaveBeenCalledOnce();
  });
});
