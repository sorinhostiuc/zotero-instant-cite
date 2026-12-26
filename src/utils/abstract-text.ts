/** Plain text from the markup the sources wrap abstracts in (JATS, HTML, MathML). */

// Only known element names are markup: "p<or=0.05 and BMI > 3" is text.
const ELEMENTS = "a|abbr|abstract|applet|article|center|wbr|aside|audio|b|base|blockquote|body|bold|br|button|caption|cite|code|col|dd|del|details|dfn|div|dl|dt|em|embed|ext-link|fig|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|inline-formula|input|ins|italic|kbd|label|li|link|list|list-item|main|mark|math|meta|nav|object|ol|option|p|pre|q|s|samp|sc|script|sec|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|textarea|tfoot|th|thead|title|tr|tt|u|ul|underline|var|video|xref";
// Attributes need a value or a known boolean name, so that "a<b and c>d" is not read as a tag.
const TAG_END = `(?:\\s+(?:[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+)|(?:nowrap|hidden|compact|noshade)(?![\\w:.-])))*\\s*/?>`;
const TAG = new RegExp(`</?(?:(?:jats|mml|xhtml|ali|xlink|tex|ns\\d+):[\\w-]+|(?:${ELEMENTS})(?![\\w:-]))${TAG_END}`, "gi");
// Sections and headings keep their own line; paragraphs and cells are only kept apart.
const SECTION = "h[1-6]|title|sec|section|br";
const BLOCK = "p|div|li|list-item|tr|td|th|table|ul|ol|list|abstract|blockquote";
const blockTag = (names: string) => new RegExp(`</?(?:jats:)?(?:${names})(?![\\w:-])${TAG_END}`, "gi");
// Escaped from the first block tag to the last one: the whole text is markup.
const ESCAPED = new RegExp(`^\\s*&lt;(?:jats:)?(?:${SECTION}|${BLOCK})(?![\\w:-])[\\s\\S]*&lt;/(?:jats:)?(?:${SECTION}|${BLOCK})\\s*&gt;\\s*$`, "i");
const SECTION_TAG = blockTag(SECTION);
const BLOCK_TAG = blockTag(BLOCK);
const HIDDEN = /<(script|style)(?![\w-])[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>/gi;

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", thinsp: " ", ensp: " ", emsp: " ",
  ndash: "–", mdash: "—", hyphen: "‐", minus: "−", plusmn: "±", times: "×", divide: "÷", middot: "·",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", sim: "∼", deg: "°", micro: "µ", permil: "‰", prime: "′",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", bull: "•", rarr: "→", larr: "←",
  reg: "®", copy: "©", trade: "™", sup2: "²", sup3: "³", frac12: "½",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", kappa: "κ", lambda: "λ", mu: "μ",
  pi: "π", rho: "ρ", sigma: "σ", tau: "τ", chi: "χ", omega: "ω", Delta: "Δ", Sigma: "Σ", Omega: "Ω",
};

function decode(match: string, name: string): string {
  if (name[0] !== "#") return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? match;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
}

/** Any other name is markup only when it is closed as well: "<made-up>x</made-up>". */
function stripPaired(text: string): string {
  const names = new Set([...text.matchAll(/<\/([a-z][\w-]*)\s*>/gi)].map(m => m[1]));
  return names.size
    ? text.replace(new RegExp(`</?(?:${[...names].join("|")})(?![\\w:-])${TAG_END}`, "gi"), "")
    : text;
}

export function cleanAbstract(raw: string | undefined | null): string {
  if (!raw) return "";
  // Some feeds escape the markup itself: undo that level, then read it as usual.
  if (ESCAPED.test(raw) && !new RegExp(TAG.source, "i").test(raw)) {
    raw = raw.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, decode);
  }
  // A line break in markup is layout; in plain text it separates sections.
  const marked = new RegExp(TAG.source, "i").test(raw);
  return stripPaired((marked ? raw.replace(/\s+/g, " ") : raw)
    .replace(HIDDEN, "")
    .replace(SECTION_TAG, "\n")
    .replace(BLOCK_TAG, " ")
    .replace(TAG, ""))
    // One pass, so that "&amp;lt;" stays the text "&lt;".
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, decode)
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n[ \n]*/g, "\n")
    .trim()
    // OpenAlex and some publishers keep the heading as the first word
    .replace(/^abstract(?:\s*[:.\n]\s*|\s+(?=\p{Lu}))/iu, "");
}
