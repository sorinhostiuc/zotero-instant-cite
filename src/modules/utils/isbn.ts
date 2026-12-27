import { normalizeISBN } from "./query-detector";

const checkDigit10 = (core: string) => {
  const sum = [...core].reduce((n, d, i) => n + Number(d) * (10 - i), 0);
  return "0123456789X"[(11 - (sum % 11)) % 11];
};
const checkDigit13 = (core: string) => {
  const sum = [...core].reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0);
  return String((10 - (sum % 10)) % 10);
};

/**
 * The ways a library can hold the ISBNs of a text. Zotero hyphenates the ISBNs
 * it stores, so searching for the bare digits alone finds none of them.
 */
export function isbnForms(raw: string): string[] {
  const whole = normalizeISBN(raw);
  const forms = new Set<string>();
  for (const isbn of whole ? [whole] : raw.split(/[\s,;]+/).map(normalizeISBN)) {
    if (!isbn) continue;
    const same = [isbn];
    if (isbn.length === 10) same.push("978" + isbn.slice(0, 9) + checkDigit13("978" + isbn.slice(0, 9)));
    else if (isbn.startsWith("978")) same.push(isbn.slice(3, 12) + checkDigit10(isbn.slice(3, 12)));
    for (const form of same) {
      forms.add(form);
      const hyphenated = (Zotero.Utilities as any)?.Internal?.hyphenateISBN?.(form);
      if (hyphenated) forms.add(hyphenated);
    }
  }
  return [...forms];
}
