import { describe, expect, it } from "vitest";
import { titlesAgree } from "../src/modules/utils/doi";
import { titleSimilarity } from "../src/modules/utils/deduplicator";

describe("META-07 titles", () => {
  it("does not treat unrelated non-Latin titles as agreeing", () => {
    expect(titlesAgree("Судебная медицина и биоэтика", "Квантовая теория поля")).toBe(false);
    expect(titlesAgree("Ιατροδικαστική και βιοηθική", "Κβαντική θεωρία πεδίου")).toBe(false);
    expect(titlesAgree("法医学与生命伦理", "量子场论导论")).toBe(false);
    expect(titlesAgree("Судебная медицина", "Forensic medicine in practice")).toBe(false);
  });

  it("agrees with the same non-Latin title", () => {
    expect(titlesAgree("Судебная медицина: учебник", "Судебная медицина — учебник")).toBe(true);
    expect(titlesAgree("法医学与生命伦理：综述", "法医学与生命伦理 综述")).toBe(true);
  });

  it("agrees across Romanian diacritics, comma and cedilla", () => {
    const plain = "Stiinta si constiinta in medicina legala";
    expect(titlesAgree("Știința și conștiința în medicina legală", plain)).toBe(true);
    expect(titlesAgree("Ştiinţa şi conştiinţa în medicina legală", "Știința și conștiința în medicina legală")).toBe(true);
    expect(titlesAgree("Ştiinţa şi conştiinţa în medicina legală", plain)).toBe(true);
  });

  const x = "Informed consent in emergency surgery: a prospective cohort study";
  it.each([
    "Erratum: ", "Erratum to: ", "Corrigendum to ", "Correction: ", "Author Correction: ",
    "Retraction: ", "Retraction notice to: ", "Comment on: ", "Comments on ", "Reply to: ",
    "Authors' reply: ", "Expression of concern: ",
  ])("keeps %s separate from the article", prefix => {
    expect(titlesAgree(x, prefix + x)).toBe(false);
    expect(titlesAgree(prefix + x, x)).toBe(false);
    expect(titleSimilarity(x, prefix + x)).toBeLessThan(0.55);
  });

  it("keeps a retracted original and ordinary titles together", () => {
    expect(titlesAgree(x, "RETRACTED: " + x)).toBe(true);
    expect(titlesAgree("Correction of refractive errors in children", "Correction of refractive errors in children.")).toBe(true);
    expect(titlesAgree("Response to chemotherapy: a review", "Response to chemotherapy - a review")).toBe(true);
  });

  it("separates different editions", () => {
    expect(titlesAgree("Forensic pathology, 2nd edition", "Forensic pathology, 3rd edition")).toBe(false);
    expect(titlesAgree("Forensic pathology", "Forensic pathology, 3rd edition")).toBe(true);
  });
});
