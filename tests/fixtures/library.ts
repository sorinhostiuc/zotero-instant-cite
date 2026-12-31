/** A library of invented works and the ways a user looks for one of them. Always the same: no Math.random. */
import type { PaperResult } from "../../src/modules/api/types";

let seed = 20261230;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];

const SURNAMES = ("Ionescu Popescu Popa Ștefănescu Țurcanu Georgescu Marin Dumitrescu Stan Rădulescu Beliș Dragomir Smith Johnson Lee Kim Wang "
  + "Zhang Garcia Müller Weber Rossi Saukko Madea Byard Henssge Dettmeyer Thali Knight Nguyen Brown Martin Silva Kowalski Novák Hansen").split(" ");
const GIVEN = "Ana Dan Ioana Mihai Elena Radu Maria John Min Li Karl Marco Laura Peter Sofia Andrei Vlad Emma".split(" ");
const FINDING = ["Causes of sudden death", "Pattern of blunt force injuries", "Histology of myocardial infarction", "Postmortem toxicology", "Estimation of the time since death",
  "Virtual autopsy findings", "Genetic testing", "Prevalence of defensive wounds", "Alcohol consumption", "Informed consent", "Medical liability", "Diatom analysis",
  "Vitreous potassium concentration", "Bone mineral density", "Suicide risk factors", "Skull fracture biomechanics", "Organ donation attitudes", "Hyoid bone fractures"];
const GROUP = ["in young athletes", "in elderly patients", "among prison inmates", "in drowning victims", "in carbon monoxide poisoning", "in hospitalised children",
  "after traffic accidents", "in victims of domestic violence", "in chronic opioid users", "among medical students", "in hanging and strangulation", "after cardiac surgery",
  "in decomposed bodies", "during the COVID-19 pandemic"];
const DESIGN = ["", "", ": a systematic review", ": a retrospective autopsy study", ": a multicentre cohort study", ": an update", ": a case series and review of the literature"];
const RO_FINDING = ["Aspecte medico-legale ale leziunilor", "Răspunderea juridică a medicului", "Consimțământul informat", "Moartea subită", "Autopsia medico-legală",
  "Particularități ale traumatismelor", "Expertiza medico-legală psihiatrică"];
const RO_GROUP = ["la vârstnici", "în secțiile de chirurgie", "la copiii instituționalizați", "în accidentele rutiere", "în practica judiciară românească", "în spitalele județene"];
const JOURNALS = ["Forensic Science International", "International Journal of Legal Medicine", "Revista Română de Medicină Legală", "Journal of Forensic Sciences", "Bioethics"];

function work(i: number): PaperResult {
  const ro = random() < 0.2;
  const title = ro ? `${pick(RO_FINDING)} ${pick(RO_GROUP)}` : `${pick(FINDING)} ${pick(GROUP)}${pick(DESIGN)}`;
  const authors = Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
    const lastName = pick(SURNAMES), firstName = pick(GIVEN);
    return { name: `${firstName} ${lastName}`, lastName, firstName };
  });
  const others = `${pick(FINDING)} ${pick(GROUP)}`.toLowerCase();
  return {
    id: "w" + i, title, authors, year: 1996 + Math.floor(random() * 30), journal: pick(JOURNALS), isOpenAccess: random() < 0.4,
    abstract: random() < 0.6 ? `${title.toLowerCase()} were compared with ${others}. Results and conclusions are given.` : undefined,
    citationCount: Math.floor(10 ** (random() * 3.5)) - 1, sources: ["CrossRef"],
  };
}

const seen = new Set<string>();
export const WORKS: PaperResult[] = [];
for (let i = 0; WORKS.length < 420; i++) {
  const w = work(i);
  if (!seen.has(w.title)) WORKS.push(w);
  seen.add(w.title);
}

const SMALL = new Set("a an the of in and by to for after among during la în ale a de".split(" "));
const words = (w: PaperResult) => w.title.replace(/[:,]/g, "").split(" ");
const content = (w: PaperResult) => words(w).filter(x => !SMALL.has(x.toLowerCase()));
export const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
/** Two neighbouring letters changed places, in the longest word */
const mistyped = (text: string) => {
  const long = text.split(" ").reduce((a, b) => b.length > a.length ? b : a);
  const at = Math.floor(long.length / 2);
  return text.replace(long, long.slice(0, at) + long[at + 1] + long[at] + long.slice(at + 2));
};

export const QUERIES: Record<string, (w: PaperResult) => string> = {
  "full title": w => w.title,
  "part of the title": w => words(w).slice(0, 6).join(" "),
  "author + year": w => `${w.authors[0].lastName} ${w.year}`,
  "author + word": w => `${w.authors[0].lastName} ${content(w).at(-1)}`,
  "author + two words": w => `${w.authors[0].lastName} ${content(w)[0]} ${content(w)[2]}`,
  "author + year + word": w => `${w.authors[0].lastName} ${w.year} ${content(w)[1]}`,
  "words in another order": w => content(w).slice(0, 5).reverse().join(" "),
  "no diacritics": w => plain(`${w.authors[0].lastName} ${words(w).slice(0, 4).join(" ")}`),
  "typing mistake in the title": w => mistyped(words(w).slice(0, 7).join(" ")),
  "typing mistake, author + words": w => `${w.authors[0].lastName} ${mistyped(content(w).slice(0, 2).join(" "))}`,
};
/** Every seventh work is looked for */
export const WANTED = WORKS.filter((_, i) => i % 7 === 0);

/** What Zotero's quick search answers: every word in the title, a creator or the year */
export const quickSearch = (library: PaperResult[], query: string) => library.filter((w) => {
  const text = plain([w.title, ...w.authors.map(a => a.name), w.year].join(" "));
  return plain(query).split(/\s+/).every(q => text.includes(q));
});
