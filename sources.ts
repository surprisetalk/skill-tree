import { DOMParser, type Element } from "@b-fuze/deno-dom";
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  ALIASES,
  BUILD,
  cleanDef,
  col,
  decodeEntities,
  embeddingFallback,
  ESCO_GROUP,
  escoRef,
  gunzipText,
  heldOut,
  LC_EXTRACT,
  LC_IDS,
  lcClashes,
  type LcNode,
  lcNode,
  lightcastItem,
  LIST_REJECTED,
  loadAliasesCollapsed,
  loadTsvCache,
  onetItem,
  onetTechRef,
  readCoursePairs,
  readCsv,
  readJson,
  readLearningCommons,
  readTable,
  readTsv,
  resolveConcept,
  resumableClaude,
  SEEDS,
  Skill,
  SKILL_LIST,
  skillIndex,
  slugBase,
  slugify,
  spineApart,
  spineKind,
  STOPWORDS,
  stronglyConnected,
  TAGGED_DEDUPED,
  tagGrades,
  TOPIC_REFS,
  writeTable,
  writeTables,
} from "./lib.ts";

// ---------- stage list ----------

// textContent glues blocks: "<p>variable.</p><p>Use" reads "variable.Use".
const BLOCKS =
  "br, p, div, li, ul, ol, tr, td, th, table, blockquote, h1, h2, h3, h4, h5, h6";
const DOM = new DOMParser();
const htmlText = (s: string, where: string): string => {
  // Without `<` or `&` the parse changes nothing, and parsing all ~200k fields
  // multiplies the stage's time by 5.
  if (!/[<&]/.test(s)) return s;
  const doc = DOM.parseFromString(s, "text/html");
  // Head elements drop their text from body; script and style leak code into it.
  const bad = doc.querySelector("script, style, title, meta, link, base");
  if (bad) {
    throw new Error(
      `${where}: expected statement markup, received a <${bad.tagName.toLowerCase()}> element in ${
        JSON.stringify(s.slice(0, 120))
      }. Drop the item from the framework file, or teach htmlText to read the element.`,
    );
  }
  for (const b of doc.querySelectorAll(BLOCKS)) (b as Element).before(" ");
  return doc.body.textContent;
};

const normalizeText = (s: string, decode = true): string => {
  if (!s) return "";
  let t = decode ? decodeEntities(s) : s;
  t = t.replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(
    /[\u201C\u201D\u201E\u201F]/g,
    '"',
  );
  t = t.replace(/[\u2010\u2011\u2012\u2013\u2014]/g, "-");
  t = t.replace(/\*\*([^*]+)\*\*/g, "$1");
  t = t.replace(/\s+/g, " ").trim();
  return t;
};

const denoiseTitle = (s: string): string => {
  if (!s) return "";
  let t = s;
  t = t.replace(/\s*\((?:e\.g\.|i\.e\.)[^)]*\)/gi, "");
  t = t.replace(/\s*\([^)]{60,}\)/g, "");
  t = t.replace(/,?\s+such as\b[^.]*\.?$/i, ".");
  t = t.replace(
    /^(perform|conduct|provide|ensure|coordinate)\s+(the|an?|of)\s+/i,
    "$1 ",
  );
  t = t.replace(/[\s:;\-–—]+$/g, "");
  t = t.replace(/^[•▪►■◆]\s*/, "");
  t = t.replace(/^\d+\.\s+/, "");
  t = t.replace(/\s+\([A-Z]\)$/g, "");
  t = t.replace(/\s+\(Supplemental\)$/gi, "");
  t = t.replace(/\.$/g, "");
  t = t.replace(/;?\s+and$/i, "");
  t = t.replace(/\$([^$]+)\$/g, "$1");
  t = t.replace(/\\bmod\b/g, "mod").replace(/\\small\b\s*/g, "");
  t = t.replace(/\s+/g, " ").trim();
  return t;
};

const sentenceCase = (s: string): string => {
  if (!s) return s;
  if (s[0] === s[0].toUpperCase() && s[0] !== s[0].toLowerCase()) return s;
  return s[0].toUpperCase() + s.slice(1);
};

const stripStudentPrefix = (s: string): string => {
  if (!s) return s;
  const t = s.replace(/^(the\s+)?students?\s+will\s+(be\s+able\s+to\s+)?/i, "")
    .replace(/^students?\s+can\s+/i, "")
    .replace(/^by\s+the\s+end\s+of[^,.]+,\s*/i, "")
    .replace(/^upon\s+completion[^,.]+,\s*/i, "")
    .replace(/^(tswbat|swbat)[:\s]+/i, "")
    .trim();
  if (!t) return s;
  return t[0].toUpperCase() + t.slice(1);
};

// Deno.readDirSync order is the filesystem's; sort so builds match across hosts.
const readDirSorted = (path: string): Deno.DirEntry[] =>
  [...Deno.readDirSync(path)].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

function pct(arr: number[], p: number): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

const INFILL_CACHE = `${BUILD}/1b_infill.tsv`;
// The model's answer for a Lightcast name it cannot define.
const INFILL_SKIP = "SKIP";
const SUMMARIZE_CACHE = `${BUILD}/1c_summarize.tsv`;
// The prompt asks for 3-6 words. Past 15, the model thinks out loud ("Wait,
// that exceeds 7 words. Shortened version: ...").
// A summary exists to give an id without a hex suffix, so its slug fits 80.
const isSummary = (t: string) =>
  t.split(/\s+/).filter(Boolean).length <= 15 && slugBase(t).length <= 80;
const ONET_DESC_CACHE = `${BUILD}/1d_onet_desc.tsv`;
const OPENSALT_DESC_CACHE = `${BUILD}/1e_opensalt_desc.tsv`;

// ---------- CSP (Common Standards Project) ----------

// Stage enrich asks Claude whether each set reads as English (keyed by set
// id), then translates the standards of each set that does not (keyed by
// standard id). Stage list titles such a standard by its translation.
// NOTE: Claude names the language, one prompt per set. Alternative: a
// language-detection library. It costs nothing per run but adds a
// dependency, and a short statement misleads it. Alternative: one prompt per
// standard. It finds a mixed set's English statements, at about 40 times the
// prompts.
const CSP_ENGLISH_CACHE = `${BUILD}/1h_csp_english.tsv`;
const CSP_TRANSLATE_CACHE = `${BUILD}/1i_csp_translate.tsv`;

// deno-lint-ignore no-explicit-any -- CSP standards, read field by field
type CspStandard = any;
// Plain text: a JavaScript standard names "<script>" as text.
const cspText = (st: CspStandard): string =>
  unmojibake(String(st.description ?? "")).replace(/\s+/g, " ").trim();

// Calls `each` with every current set's leaf standards: a standard that
// parents another is a heading. Each file is one JSON line. `subject` is the
// set's normalizedSubject ("Math"), or "" when it has none. `names` joins its
// raw subject, document title, and set title with " | " ("CTE (2009-) |
// Agriculture | Grade 9").
function forEachCspSet(
  each: (
    set: {
      id: string;
      levels: string[];
      subject: string;
      names: string;
      leaves: CspStandard[];
    },
  ) => void,
): { sets: number; deprecated: number; headings: number } {
  const files = readDirSorted("data/csp").filter((e) =>
    e.name.endsWith(".json.gz")
  ).map((e) => `data/csp/${e.name}`);
  let sets = 0, deprecated = 0, headings = 0;
  for (let c = 0; c < files.length; c += 2000) {
    const chunk = files.slice(c, c + 2000);
    gunzipJson(chunk).forEach((body, k) => {
      const path = chunk[k];
      // deno-lint-ignore no-explicit-any -- CSP sets, read field by field
      const set = body as any;
      if (
        typeof set?.standards !== "object" || !set.standards ||
        typeof set.id !== "string" || !set.id
      ) {
        throw new Error(
          `${path}: expected a CSP set with an id and a standards object, received keys ${
            JSON.stringify(Object.keys(set ?? {}))
          }. Re-download it: deno run -A data/download.ts`,
        );
      }
      const subject = set.normalizedSubject ?? "";
      if (typeof subject !== "string") {
        throw new Error(
          `${path}: expected normalizedSubject as text or null, received ${
            JSON.stringify(subject)
          }. Re-download it: deno run -A data/download.ts`,
        );
      }
      const names = [set.subject, set.document?.title, set.title].map((v) => {
        if (v !== undefined && v !== null && typeof v !== "string") {
          throw new Error(
            `${path}: expected subject, document.title, and title as text or null, received ${
              JSON.stringify(v)
            }. Re-download it: deno run -A data/download.ts`,
          );
        }
        return v ?? "";
      }).join(" | ");
      sets++;
      if (set.document?.publicationStatus === "Deprecated") {
        deprecated++;
        return;
      }
      const stds = Object.values(set.standards) as CspStandard[];
      const parents = new Set(stds.map((st) => st.parentId));
      const leaves = stds.filter((st) => !parents.has(st.id));
      headings += stds.length - leaves.length;
      each({
        id: set.id,
        levels: Array.isArray(set.educationLevels)
          ? set.educationLevels.map(String)
          : [],
        subject,
        names,
        leaves,
      });
    });
  }
  return { sets, deprecated, headings };
}

// The subject fields of each current CSP set: set id → its normalizedSubject
// ("" when it has none) and its names (forEachCspSet). Stage downward decodes
// them.
export function cspSubjects(): Map<string, { subject: string; names: string }> {
  const out = new Map<string, { subject: string; names: string }>();
  forEachCspSet((set) => {
    out.set(set.id, { subject: set.subject, names: set.names });
  });
  return out;
}

// The title and subjects of each OpenSALT item's framework, joined with
// " | ": item identifier → "Florida Science Standards - Grade 3 | Science".
// Stage downward decodes them.
export function opensaltFrameworks(): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readDirSorted("data/opensalt")) {
    if (!e.name.endsWith(".json") || e.name === "index.json") continue;
    const path = `data/opensalt/${e.name}`;
    // deno-lint-ignore no-explicit-any -- CASE packages, read field by field
    const j = readJson(path) as any;
    const subject = j?.CFDocument?.subject ?? [];
    if (
      typeof j?.CFDocument?.title !== "string" || !Array.isArray(j.CFItems) ||
      !Array.isArray(subject) ||
      !subject.every((x: unknown) => typeof x === "string")
    ) {
      throw new Error(
        `${path}: expected a CASE package with a CFDocument title, CFItems, and subject as an array of text or absent, received keys ${
          JSON.stringify(Object.keys(j ?? {}))
        }. Re-download it: deno run -A data/download.ts`,
      );
    }
    const names = [j.CFDocument.title, ...subject].join(" | ");
    for (const it of j.CFItems) out.set(String(it?.identifier), names);
  }
  return out;
}

// ---------- BNCC (Brazil's national curriculum) ----------

const BNCC_TRANSLATE_CACHE = `${BUILD}/1g_bncc_translate.tsv`;
// A Portuguese function word means the model echoed or half-translated.
const PORTUGUESE_RE = /\b(?:não|para|uma|pelos?|pelas?|dos|das)\b|ções\b/i;
const isBnccTranslation = (t: string | undefined): t is string =>
  !!t?.trim() && !PORTUGUESE_RE.test(t) && !/[\t\r\n]/.test(t);

const BNCC_SUBJECTS: Record<string, string> = {
  AR: "Art",
  CI: "Science",
  EF: "Physical education",
  ER: "Religious education",
  GE: "Geography",
  HI: "History",
  LI: "English language",
  LP: "Portuguese language",
  MA: "Mathematics",
  LGG: "Languages",
  MAT: "Mathematics",
  CNT: "Natural sciences",
  CHS: "Human and social sciences",
};
// Early-childhood fields of experience: EI01CG01 is field CG.
const BNCC_FIELDS: Record<string, string> = {
  CG: "Body, gestures, and movement",
  EO: "The self, the other, and us",
  TS: "Traces, sounds, colors, and shapes",
  EF: "Listening, speaking, thinking, and imagination",
  ET: "Spaces, times, quantities, relations, and transformations",
};

type BnccRow = {
  code: string;
  text: string;
  grades: string[];
  subject: string;
};

// The code carries grade and subject: EF67LP08 is grades 6–7, Portuguese.
// EI01–EI03 are age bands from babies to 5-year-olds; all three map to PK.
// EM13 spans the three upper-secondary years, grades 10–12.
function readBncc(): BnccRow[] {
  const rows: BnccRow[] = [];
  const seen = new Map<string, string>();
  const fix = "Re-download it: rm -r data/bncc; deno run -A data/download.ts";
  for (
    const [file, key] of [
      ["educacao-infantil", "objetivos"],
      ["ensino-fundamental", "habilidades"],
      ["ensino-medio", "habilidades"],
    ]
  ) {
    const path = `data/bncc/${file}.json.gz`;
    const gunzipped = gunzipText(path, fix);
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(gunzipped);
    } catch (e) {
      throw new Error(
        `${path}: expected gzipped JSON, received ${
          (e as Error).message
        }. ${fix}`,
      );
    }
    const list = doc[key];
    if (!Array.isArray(list) || !list.length) {
      throw new Error(
        `${path}: expected a non-empty "${key}" array, received ${
          JSON.stringify(list)?.slice(0, 80)
        }. ${fix}`,
      );
    }
    for (const r of list as Record<string, unknown>[]) {
      const where = `${path} ${JSON.stringify(r.codigo)}`;
      const code = String(r.codigo);
      const text = typeof r.texto === "string" ? r.texto.trim() : "";
      const status = (r.vigencia as { status?: unknown } | undefined)?.status;
      if (!text || status !== "vigente") {
        throw new Error(
          `${where}: expected a non-empty texto and vigencia.status "vigente", received ${
            JSON.stringify([r.texto, status]).slice(0, 120)
          }. A revoked row needs a filter here. ${fix}`,
        );
      }
      const ei = code.match(/^EI0([1-3])(CG|EO|TS|EF|ET)\d{2}$/);
      const ef = code.match(/^EF(\d)(\d)(AR|CI|EF|ER|GE|HI|LI|LP|MA)\d{2}$/);
      // Areas number with 3 digits (EM13MAT101), Portuguese with 2 (EM13LP01).
      const em = code.match(/^EM13(?:(LGG|MAT|CNT|CHS)\d{3}|(LP)\d{2})$/);
      let row: BnccRow | undefined;
      if (ei && r.grupo_etario === `ei-grupo-0${ei[1]}`) {
        row = { code, text, grades: ["PK"], subject: BNCC_FIELDS[ei[2]] };
      } else if (ef) {
        const [lo, hi] = ef[1] === "0" ? [+ef[2], +ef[2]] : [+ef[1], +ef[2]];
        const anos = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
        if (JSON.stringify(anos) === JSON.stringify(r.anos)) {
          row = {
            code,
            text,
            grades: anos.map(String),
            subject: BNCC_SUBJECTS[ef[3]],
          };
        }
      } else if (em) {
        row = {
          code,
          text,
          grades: ["10", "11", "12"],
          subject: BNCC_SUBJECTS[em[1] ?? em[2]],
        };
      }
      if (!row) {
        throw new Error(
          `${where}: expected a code EI0[1-3]<field>NN with its age group, EF<years><subject>NN with matching anos, EM13<area>NNN, or EM13LPNN, received ${
            JSON.stringify([code, r.grupo_etario ?? r.anos])
          }. ${fix}`,
        );
      }
      const first = seen.get(code);
      if (first) {
        throw new Error(
          `${where}: expected a unique code, received a second "${code}" (first in ${first}). ${fix}`,
        );
      }
      seen.set(code, path);
      rows.push(row);
    }
  }
  return rows;
}

// Each file holds one JSON line, as data/download.ts writes it.
function gunzipJson(paths: string[]): unknown[] {
  const fix = "Re-download: deno run -A data/download.ts";
  return paths.map((path) => {
    const line = gunzipText(path, fix).trim();
    if (!line || line.includes("\n")) {
      throw new Error(
        `${path}: expected one JSON line, received ${
          line ? "several lines" : "an empty file"
        }. ${fix}`,
      );
    }
    try {
      return JSON.parse(line);
    } catch (e) {
      throw new Error(
        `${path}: expected JSON, received ${(e as Error).message}. ${fix}`,
      );
    }
  });
}

// Decoders for the raw API bodies of the keyed crawls. A shape that does not
// match stops the stage: the API changed.
const bodyFail = (where: string, expected: string, got: unknown): never => {
  throw new Error(
    `${where}: expected ${expected}, received ${
      JSON.stringify(got)?.slice(0, 120)
    }. The API changed: update the reader in sources.ts, or re-download with data/download.ts.`,
  );
};
const obj = (v: unknown, where: string): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? v as Record<string, unknown>
    : bodyFail(where, "an object", v);
const arr = (v: unknown, where: string): unknown[] =>
  Array.isArray(v) ? v : bodyFail(where, "an array", v);
const str = (v: unknown, where: string): string =>
  typeof v === "string" && v.trim()
    ? v.trim()
    : bodyFail(where, "a non-empty string", v);
const int = (v: unknown, where: string): number =>
  Number.isInteger(v) ? v as number : bodyFail(where, "an integer", v);
// A key outside the known set means the API renamed or added a field.
const onlyKeys = (
  o: Record<string, unknown>,
  keys: string[],
  where: string,
) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) bodyFail(where, `only the keys ${keys.join(", ")}`, extra);
};
const unique = (xs: string[], where: string): string[] => {
  const seen = new Set<string>();
  for (const x of xs) {
    if (seen.has(x)) bodyFail(where, "each entry once", x);
    seen.add(x);
  }
  return xs;
};

// A question title ("How to analyze performance") names a skill after its
// verb, as cleanStandard does for OpenSALT.
const unquestion = (title: string, where: string): string => {
  const t = title.replace(/^(Can|Could|Should|How to|What is|Why does)\s+/i, "")
    .replace(/\?$/, "");
  if (!t) {
    throw new Error(
      `${where}: expected a title with words after the question prefix, received ${
        JSON.stringify(title)
      }. Fix the title in the source, or drop the prefix from unquestion in sources.ts.`,
    );
  }
  return t[0].toUpperCase() + t.slice(1);
};

// ---------- Oak National Academy (England, KS1-KS4) ----------

type OakUnit = {
  slug: string;
  title: string;
  description: string;
  // England's school year, 1-11.
  year: number;
  prior: string[];
};
// A position holds one unit, or the options a school picks one unit from.
type OakPosition = { slugs: string[]; threads: string[] };

// A track is one path through a subject: the primary sequence, then one
// secondary sequence (exam board), one exam subject, and one tier.
// `subjectOf` maps each unit slug to the subject of the sequences that hold
// it ("maths"); stage downward reads it.
export function readOak(): {
  units: OakUnit[];
  tracks: OakPosition[][];
  subjectOf: Map<string, string>;
} {
  const dir = "data/oak";
  const index = obj(
    gunzipJson([`${dir}/index.json.gz`])[0],
    `${dir}/index.json.gz`,
  );
  const bySubject = obj(index.sequences, `${dir}/index.json.gz sequences`);
  const unitSlugs = unique(
    arr(index.units, `${dir}/index.json.gz units`).map((u) =>
      str(u, `${dir}/index.json.gz units`)
    ),
    `${dir}/index.json.gz units`,
  );
  const units = gunzipJson(unitSlugs.map((u) => `${dir}/units/${u}.json.gz`))
    .map((body, i): OakUnit => {
      const w = `${dir}/units/${unitSlugs[i]}.json.gz`;
      const u = obj(body, w);
      const year = int(u.year, `${w} year`);
      if (year < 1 || year > 11) bodyFail(`${w} year`, "a year of 1-11", year);
      if (u.unitSlug !== unitSlugs[i]) {
        bodyFail(w, `unitSlug "${unitSlugs[i]}"`, u.unitSlug);
      }
      return {
        slug: unitSlugs[i],
        title: str(u.unitTitle, `${w} unitTitle`),
        description: typeof u.description === "string"
          ? u.description.trim()
          : bodyFail(`${w} description`, "a string", u.description),
        year,
        prior: arr(u.priorKnowledgeRequirements, `${w} prior`).map((p) =>
          str(p, `${w} priorKnowledgeRequirements`)
        ),
      };
    });
  const known = new Set(unitSlugs);
  const position = (v: unknown, w: string): OakPosition => {
    const u = obj(v, w);
    onlyKeys(u, [
      "unitTitle",
      "unitOrder",
      "unitSlug",
      "unitOptions",
      "threads",
      "categories",
    ], w);
    if ("unitOptions" in u === "unitSlug" in u) {
      bodyFail(w, "unitSlug or unitOptions, not both", Object.keys(u));
    }
    const slugs = "unitOptions" in u
      ? arr(u.unitOptions, `${w} unitOptions`).map((o) =>
        str(obj(o, w).unitSlug, `${w} unitOptions`)
      )
      : [str(u.unitSlug, `${w} unitSlug`)];
    if (!slugs.length) bodyFail(`${w} unitOptions`, "at least one option", []);
    for (const s of slugs) {
      if (!known.has(s)) bodyFail(w, `a unit of index.json.gz`, s);
    }
    return {
      slugs,
      // 207 units belong to no thread: they make no thread pair.
      threads: "threads" in u
        ? arr(u.threads, `${w} threads`).map((t) =>
          str(obj(t, w).threadSlug, `${w} threadSlug`)
        )
        : [],
    };
  };
  const ordered = (v: unknown, w: string): OakPosition[] =>
    arr(v, w).map((u, i) => ({
      order: int(obj(u, `${w}[${i}]`).unitOrder, `${w}[${i}].unitOrder`),
      p: position(u, `${w}[${i}]`),
    })).sort((a, b) => a.order - b.order).map((x) => x.p);
  // A year holds units, tiers, or exam subjects that hold units or tiers.
  type Block = { all: OakPosition[] } | {
    variants: Map<string, OakPosition[]>;
  };
  const blocks = (q: string): Block[] => {
    const w = `${dir}/sequences/${q}.json.gz`;
    return arr(gunzipJson([w])[0], w).map((y, i) => {
      const yw = `${w}[${i}]`, b = obj(y, yw);
      const kinds = ["units", "tiers", "examSubjects"].filter((k) => k in b);
      if (kinds.length !== 1) {
        bodyFail(yw, "one of units, tiers, or examSubjects", kinds);
      }
      onlyKeys(b, ["year", "title", ...kinds], yw);
      if ("units" in b) return { all: ordered(b.units, `${yw}.units`) };
      const variants = new Map<string, OakPosition[]>();
      const add = (k: string, units: unknown, vw: string) => {
        if (variants.has(k)) bodyFail(vw, "a variant named once", k);
        variants.set(k, ordered(units, `${vw}.units`));
      };
      // A slug holds no space, so "biology foundation" names one variant.
      const tiers = (v: unknown, prefix: string, tw: string) => {
        for (const [j, t] of arr(v, tw).entries()) {
          const o = obj(t, `${tw}[${j}]`);
          add(
            prefix + str(o.tierSlug, `${tw}[${j}].tierSlug`),
            o.units,
            `${tw}[${j}]`,
          );
        }
      };
      if ("tiers" in b) tiers(b.tiers, "", `${yw}.tiers`);
      else if ("examSubjects" in b) {
        for (
          const [j, e] of arr(b.examSubjects, `${yw}.examSubjects`)
            .entries()
        ) {
          const ew = `${yw}.examSubjects[${j}]`, o = obj(e, ew);
          const s = str(o.examSubjectSlug, `${ew}.examSubjectSlug`);
          if ("tiers" in o) tiers(o.tiers, `${s} `, `${ew}.tiers`);
          else add(s, o.units, ew);
        }
      } else bodyFail(yw, "units, tiers, or examSubjects", Object.keys(b));
      if (!variants.size) bodyFail(yw, "at least one tier or exam subject", []);
      return { variants };
    });
  };
  const flatten = (q: string): OakPosition[][] => {
    const bs = blocks(q);
    const keys = new Set(
      bs.flatMap((b) => "variants" in b ? [...b.variants.keys()] : []),
    );
    return (keys.size ? [...keys] : [""]).map((k) =>
      bs.flatMap((b) => {
        if ("all" in b) return b.all;
        const v = b.variants.get(k);
        // Every tiered year of one sequence names the same variants.
        return v ?? bodyFail(`${dir}/sequences/${q}.json.gz`, `variant ${k}`, [
          ...b.variants.keys(),
        ]);
      })
    );
  };
  const tracks: OakPosition[][] = [];
  const subjectOf = new Map<string, string>();
  for (const [subject, v] of Object.entries(bySubject)) {
    const seqs = arr(v, `${dir}/index.json.gz ${subject}`).map((q) =>
      str(q, `${dir}/index.json.gz ${subject}`)
    );
    const primary = seqs.filter((q) => q.endsWith("-primary"))
      .flatMap(flatten);
    if (primary.length > 1) {
      bodyFail(`${dir}/index.json.gz ${subject}`, "one primary track", seqs);
    }
    const secondary = seqs.filter((q) => !q.endsWith("-primary"))
      .flatMap(flatten);
    const lead = primary[0] ?? [];
    for (const p of [...primary, ...secondary].flat()) {
      for (const slug of p.slugs) {
        const had = subjectOf.get(slug);
        if (had !== undefined && had !== subject) {
          bodyFail(
            `${dir}/index.json.gz unit ${slug}`,
            "a unit in the sequences of one subject",
            [had, subject],
          );
        }
        subjectOf.set(slug, subject);
      }
    }
    if (secondary.length) {
      for (const t of secondary) tracks.push([...lead, ...t]);
    } else tracks.push(lead);
  }
  return { units, tracks, subjectOf };
}

// Unit slug → the skill that carries its oak:<slug> tag.
const oakSkillOf = (tagged: { id: string; tags: string }[]) => {
  const bySlug = new Map<string, string>();
  for (const s of tagged) {
    for (const t of s.tags.split(",")) {
      if (t.startsWith("oak:") && !bySlug.has(t.slice(4))) {
        bySlug.set(t.slice(4), s.id);
      }
    }
  }
  return bySlug;
};

// REVIEW: Each Oak prior-knowledge statement is a named prereq of its unit's
// skill, matched by stage snap as Claude's expand names are. Alternative: a
// seed pair through the seed-edges resolver. It resolved 390 of 8,800, and
// 110 of those 388 kept edges contradicted the grade anchors.
export function oakPriorNames(
  tagged: { id: string; tags: string }[],
): { dep: string; name: string }[] {
  const bySlug = oakSkillOf(tagged);
  return readOak().units.flatMap((u) => {
    const dep = bySlug.get(u.slug);
    return dep ? u.prior.map((name) => ({ dep, name })) : [];
  });
}

// NOTE: A thread pair is a seed edge only when Claude judges the first unit
// a prereq of the second (stage enrich, Sonnet 5.5, keyed by "src>dst"). On a
// sample of 200 pairs it accepted 27: a thread is a strand such as "Number",
// so "Trigonometry" precedes "Percentages". Alternative: every pair is a seed
// edge. Then `rotary-engine` needs `it-like-to-live-in-tanzania`. Alternative:
// drop thread order. Stage prereq picked only 8 of the 27 true pairs itself.
const OAK_THREAD_CACHE = `${BUILD}/1f_oak_thread.tsv`;

// Within one track, a unit precedes the next unit that shares one of its
// threads. Each option of a position pairs with each option of the next.
export function oakThreadPairs(
  tracks: OakPosition[][],
): { src: string; dst: string }[] {
  const out = new Map<string, { src: string; dst: string }>();
  for (const track of tracks) {
    const last = new Map<string, string[]>();
    for (const p of track) {
      for (const t of p.threads) {
        for (const src of last.get(t) ?? []) {
          for (const dst of p.slugs) {
            if (src !== dst) out.set(`${src}>${dst}`, { src, dst });
          }
        }
        last.set(t, p.slugs);
      }
    }
  }
  return [...out.values()];
}

// The thread pairs that Claude judged prereqs.
export function oakJudgedPairs(
  pairs: { src: string; dst: string }[],
  judged: Map<string, string>,
  yearOf: Map<string, number>,
): { src: string; dst: string }[] {
  return pairs.filter((p) => {
    const verdict = judged.get(`${p.src}>${p.dst}`);
    if (verdict !== "yes" && verdict !== "no") {
      throw new Error(
        `Oak thread pair ${p.src}>${p.dst}: expected "yes" or "no" in ${OAK_THREAD_CACHE}, received ${
          JSON.stringify(verdict)
        }. Run stage enrich: deno run -A pipeline.ts enrich`,
      );
    }
    const [a, b] = [yearOf.get(p.src), yearOf.get(p.dst)];
    if (verdict === "yes" && !(a !== undefined && b !== undefined && a <= b)) {
      throw new Error(
        `Oak thread pair ${p.src}>${p.dst}: expected a prereq unit from an earlier or the same year as its dependent, received year ${a} before year ${b}, judged "yes" in ${OAK_THREAD_CACHE}. The thread order of readOak (sources.ts) broke, or the cache row is stale: delete it and run stage enrich.`,
      );
    }
    return verdict === "yes";
  });
}

// ---------- Skills England (apprenticeship standards) ----------

type SeItem = {
  text: string;
  // The standard's code and the statement's id: ST0001/K1.
  ref: string;
  occupation: string;
  // The standard's level, 2 (GCSE) to 7 (master's).
  level: number;
};

// The API leaves out a list that a standard does not have: 147 occupations
// (one approved) have none.
// REVIEW: Read knowledge and skill statements, not behaviours. A behaviour
// ("Collaborative and inclusive - builds strong working relationships") is a
// trait, not a learnable skill. Alternative: keep the 7,662 behaviours. They
// add prereq spend and no prereq order.
function readSkillsEngland(): { items: SeItem[]; empty: number } {
  const dir = "data/skillsengland";
  const codes = unique(
    arr(gunzipJson([`${dir}/index.json.gz`])[0], `${dir}/index.json.gz`)
      .map((c) => str(c, `${dir}/index.json.gz`)),
    `${dir}/index.json.gz`,
  );
  const paths = codes.map((c) => `${dir}/occupations/${c}.json.gz`);
  const bodies = gunzipJson(paths);
  const fullNames = bodies.map((b, i) =>
    str(obj(b, paths[i]).name, `${paths[i]} name`)
  );
  // NOTE: A name whose slug passes the 80-character cap goes by its option
  // alone: "Base - Option", code OCC0154G. That holds when no other standard
  // has the option's name; else, or when the option still passes the cap,
  // the name loses whole words from its end. So slugify adds no hex suffix.
  // Alternative: name every option by the option alone. It renames 443
  // standards that fit, and their names lose the base occupation.
  const optionOf = (i: number) =>
    /^OCC\d+[A-Z]$/.test(codes[i]) && fullNames[i].includes(" - ")
      ? fullNames[i].slice(fullNames[i].indexOf(" - ") + 3)
      : "";
  const uses = new Map<string, number>();
  for (const n of [...fullNames, ...codes.map((_, i) => optionOf(i))]) {
    if (n) uses.set(slugBase(n), (uses.get(slugBase(n)) ?? 0) + 1);
  }
  const occupations = fullNames.map((full, i) => {
    const opt = optionOf(i);
    let n = slugBase(full).length <= 80
      ? full
      : opt && uses.get(slugBase(opt)) === 1
      ? opt
      : full;
    // Each pass drops the last word, so the loop ends.
    while (slugBase(n).length > 80 && n.includes(" ")) {
      n = n.slice(0, n.lastIndexOf(" "));
    }
    if (!slugBase(n) || slugBase(n).length > 80) {
      bodyFail(
        `${paths[i]} name`,
        "a name whose first words fit an 80-character slug",
        full,
      );
    }
    return n;
  });
  const indexOf = new Map<string, number>();
  occupations.forEach((n, i) => {
    const s = slugBase(n), prev = indexOf.get(s);
    if (prev !== undefined) {
      throw new Error(
        `${dir}: expected one standard per occupation slug, received "${s}" for ${
          codes[prev]
        } ("${fullNames[prev]}") and ${codes[i]} ("${
          fullNames[i]
        }"). The names match, or match in their first 80 slug characters; name one apart in readSkillsEngland.`,
      );
    }
    indexOf.set(s, i);
  });
  const items: SeItem[] = [];
  let empty = 0;
  bodies.forEach(
    (body, i) => {
      const w = paths[i];
      const o = obj(body, w);
      const keys = ["knowledges", "skills", "behaviours"] as const;
      // A renamed list would read as missing; any other array key stops.
      for (const [k, v] of Object.entries(o)) {
        if (Array.isArray(v) && ![...keys, "duties"].includes(k)) {
          bodyFail(w, "list keys knowledges, skills, behaviours, duties", k);
        }
      }
      const occupation = occupations[i];
      const stdCode = str(o.stdCode, `${w} stdCode`);
      const level = int(o.level, `${w} level`);
      if (level < 2 || level > 7) {
        bodyFail(`${w} level`, "a level of 2-7", level);
      }
      if (keys.every((k) => !(k in o))) empty++;
      for (const key of ["knowledges", "skills"] as const) {
        if (!(key in o)) continue;
        for (const [j, x] of arr(o[key], `${w} ${key}`).entries()) {
          const dw = `${w} ${key}[${j}].detail`;
          const idKey = key === "skills" ? "skillId" : "knowledgeId";
          const sid = str(obj(x, dw)[idKey], `${w} ${key}[${j}].${idKey}`);
          items.push({
            ref: `${stdCode}/${sid}`,
            level,
            // "Core - " and "Option 2 - " name the part of the standard. The
            // source writes "manufacturer™s" for "manufacturer's" 13 times.
            text: str(
              str(obj(x, dw).detail, dw)
                .replace(/^(Core|Option \d+)\s*[-–:]\s*/, "")
                .replace(/™s\b/g, "'s"),
              `${dw} after its "Core -" or "Option N -" label`,
            ),
            occupation,
          });
        }
      }
    },
  );
  return { items, empty };
}

const SHORT_TECH_WHITELIST = new Set([
  "r",
  "go",
  "c#",
  "c++",
  "ada",
  "apl",
  "awk",
  "css",
  "db2",
  "git",
  "ios",
  "jet",
  "lua",
  "mdx",
  "mmx",
  "php",
  "qml",
  "sql",
  "tcl",
  "xml",
  "yml",
  "vim",
  "tex",
  "rsa",
]);

type Foundations = {
  foundations: {
    id: string;
    title: string;
    description: string;
    grade_start?: number;
    grade_end?: number;
  }[];
  seed_edges: {
    prereq: string;
    dependent?: string;
    dependent_pattern?: string;
  }[];
};

const FOUNDATIONS_PATH = "data/_foundations.json";

function readFoundations(): Foundations {
  const f = readJson(FOUNDATIONS_PATH) as Foundations;
  const bad = (expected: string, received: unknown) =>
    new Error(
      `${FOUNDATIONS_PATH}: expected ${expected}.\n  received: ${
        JSON.stringify(received)
      }\n  Fix that record.`,
    );
  if (!Array.isArray(f.foundations) || !Array.isArray(f.seed_edges)) {
    throw bad("{foundations: [...], seed_edges: [...]}", Object.keys(f));
  }
  const ids = new Set<string>();
  for (const fd of f.foundations) {
    if (ids.has(fd.id)) throw bad("unique ids", fd);
    if (
      typeof fd.title !== "string" || typeof fd.description !== "string" ||
      !fd.description
    ) {
      throw bad("a title and a non-empty description", fd);
    }
    if (fd.id !== slugify(fd.title)) {
      throw bad(`id "${slugify(fd.title)}", the slug of the title`, fd);
    }
    for (const g of [fd.grade_start, fd.grade_end]) {
      if (g !== undefined && !(Number.isInteger(g) && g >= -1 && g <= 12)) {
        throw bad("grades as integers from -1 (PK) to 12", fd);
      }
    }
    if ((fd.grade_start ?? -1) > (fd.grade_end ?? 12)) {
      throw bad("grade_start at or below grade_end", fd);
    }
    ids.add(fd.id);
  }
  for (const e of f.seed_edges) {
    const dep = e.dependent, pat = e.dependent_pattern;
    const depOk = typeof dep === "string" && ids.has(dep) && dep !== e.prereq &&
      pat === undefined;
    const patOk = typeof pat === "string" && pat !== "" && dep === undefined;
    if (!ids.has(e.prereq) || !(depOk || patOk)) {
      throw bad(
        "a foundation prereq plus exactly one of another foundation as dependent or a non-empty dependent_pattern",
        e,
      );
    }
    if (patOk) {
      try {
        new RegExp(pat);
      } catch (err) {
        throw bad(`a valid regex (${(err as Error).message})`, e);
      }
    }
  }
  return f;
}

const SCAFFOLDING_TYPES = new Set([
  "Grade Level",
  "Domain",
  "Strand",
  "Course",
  "Topic",
  "Cluster",
  "Component",
  "Section",
  "Module",
  "Chapter",
  "Unit",
  "Sub-Domain",
  "Category",
  "Connection",
  "Grade",
  "Grade Band",
  "Quarter",
  "Section Heading",
  "Pathway",
  "Subject",
  "Dimension",
  "Cognitive Complexity",
  "Performance Level",
  "Assignment",
  "Lesson",
  "Job Role",
  "Employee",
  "Team Leader",
  "People Leader",
  "Senior Leader",
  // Kentucky social studies: "E: Microeconomics" heads a kindergarten strand.
  "Concepts and Practices",
]);
const SCAFFOLDING_RE =
  /^(\s*)?(grade|kindergarten|pre-?k|elementary|middle school|high school|[0-9]+(st|nd|rd|th)\s+grade|unit\s+\d|chapter\s+\d|section\s+\d|module\s+\d|standard\s+\d|topic\s+\d|strand|domain)\b/i;
const SCAFFOLDING_SIMPLE_RE = new RegExp(
  [
    /^DEPRECATED\b/,
    /^(?:Use the (?:clock|timer)|Click the|Press the|Drag the|Open the app)/,
    /^(?:Constructed Response|Hook Activity|Background Information|Vocabulary Activity|Document Analysis)\s*:/,
    /^(?:Sample Problem|Example)\s*:/,
    /^Particular Topics in /,
    /^(?:CFItemType|Course|Subject)\s*:/,
    /\?\s*(?:Hook Activity|Background Information|Vocabulary Activity|Document Analysis|Writing)$/,
    /\s+(?:Hook Activity|Writing Activity|Vocabulary Activity|Assessment Activity)$/,
    /^(?:Unit|Lesson|Chapter|Benchmark|Standard)\s+[\d.]*/,
    /^with\s+(?:prompting|guidance|support)\b/,
    /^by\s+(?:date|the\s+end\s+of)\b/,
    /^(?:train|instruct|teach)\s+\w+s?\s+to\b/,
  ].map((r) => r.source).join("|"),
  "i",
);
// Learning Commons statements carry Markdown emphasis ("Encode words with
// _or_ after _w_") and a scaffold lead ("*With modeling, prompting, and
// support* ask and answer questions"). The skill is the text after the lead.
// A lead with no comma or marker after it names no skill, and stays.
const LEAD_WORD =
  "(?:verbal\\s+)?(?:modeling|prompting|prompts|guidance|support)\\b";
const SCAFFOLD_LEAD = new RegExp(
  `^[*_]*with\\s+${LEAD_WORD}(?:(?:\\s*,\\s*|\\s+)(?:(?:and|or)\\s+)?${LEAD_WORD})*` +
    `[^,*_]*[,*_][,*_\\s]*`,
  "i",
);
// CSP writes some leads with no comma: "With modeling and support break words
// into syllables". With no comma or marker in the title, the skill starts at
// the word after the lead, unless that word continues the lead ("from").
const SCAFFOLD_LEAD_BARE = new RegExp(
  `^with\\s+${LEAD_WORD}(?:\\s+(?:(?:and|or)\\s+)?${LEAD_WORD})*\\s+` +
    `(?!(?:from|of|by|as|in|at|for|to|the|an?|and|or)\\b)(?=\\S)`,
  "i",
);
const EMPHASIS =
  /(^|[\s("'“])[*_]+([^*_\s](?:[^*_]*[^*_\s])?)[*_]+(?=[\s,.;:)!?"'”]|$)/g;
// "* recognize own name in print" leads with a bullet, and "*Identify fitness
// components (*Body composition …)" (CSP) with a footnote mark. A star that
// still leads once emphasis pairs are gone is one of those.
const unmark = (t: string) =>
  t.replace(/^\*\s+/, "").replace(
    /[,*_]/.test(t) ? SCAFFOLD_LEAD : SCAFFOLD_LEAD_BARE,
    "",
  ).replace(EMPHASIS, "$1$2").replace(/^\*+\s*/, "");

// Some CSP text is UTF-8 that went through cp1252 once: "rÃ©sumÃ©" for
// "résumé". Each run of non-ASCII characters maps back to its cp1252 bytes,
// and the run becomes their UTF-8 text when they decode; "café" stays, since
// a lone "é" byte is no UTF-8. The platform's codecs supply both tables.
const CP1252 = new Map(
  [
    ...new TextDecoder("windows-1252").decode(
      Uint8Array.from({ length: 256 }, (_, b) => b),
    ),
  ].map((ch, b) => [ch, b]),
);
const HIGH_RUN = new RegExp(
  `[${
    [...CP1252].filter(([, b]) => b >= 0x80).map(([ch]) =>
      `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
    ).join("")
  }]+`,
  "g",
);
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const unmojibake = (t: string) =>
  t.replace(HIGH_RUN, (run) => {
    // One byte of 0x80 or more is never valid UTF-8, and a throw is slow.
    if (run.length < 2) return run;
    try {
      return UTF8.decode(Uint8Array.from([...run], (ch) => CP1252.get(ch)!));
    } catch {
      return run;
    }
  });
// CASE educationLevel uses "KG" and "TK"; stage difficulty expects "K".
const normGrade = (g: string): string => {
  const u = g.trim().toUpperCase();
  if (u === "KG" || u === "TK") return "K";
  if (u === "PR" || u === "PRE-K" || u === "PRE-KINDERGARTEN") return "PK";
  return u;
};
const truncTitle = (t: string, cap: number): string => {
  if (t.length <= cap) return t;
  const head = t.slice(0, cap);
  const lastDot = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf("? "),
    head.lastIndexOf("! "),
  );
  if (lastDot > cap * 0.5) return head.slice(0, lastDot + 1).trim();
  const lastSpace = head.lastIndexOf(" ");
  return (lastSpace > cap * 0.5 ? head.slice(0, lastSpace) : head).trim() +
    "…";
};
type Standard = {
  title: string;
  description: string;
  stuPrefix: boolean;
  truncated: boolean;
};

// The OpenSALT and Learning Commons statements share these filters. A bare
// statement has no abbreviation or notes; typed means the source gave a type.
function cleanStandard(
  fullStmt: string,
  abbrev: string,
  notes: string,
  typed: boolean,
): Standard | "scaffPat" | "pureVerb" {
  if (!fullStmt && !abbrev) {
    return "scaffPat";
  }
  const CODE_RE = /^[A-Z0-9\u2013\u2014–-][\w.\u2013\u2014–-]*$/;
  let title: string, description: string;
  if (
    abbrev && (!fullStmt || abbrev.length < fullStmt.length) &&
    !(abbrev.length <= 20 && CODE_RE.test(abbrev))
  ) {
    title = abbrev;
    description = fullStmt && fullStmt !== abbrev ? fullStmt : notes;
  } else {
    title = fullStmt;
    description = notes && notes !== fullStmt ? notes : "";
  }
  // CSP repeats a statement's code as its lead: "TEI2.J.10.f: identify ...".
  title = unmark(
    title.replace(/^[•▪►■◆]\s*/, "").replace(/^\d+\.\s+/, "").replace(
      /^[A-Z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+:\s+/,
      "",
    ),
  );
  const before = title;
  title = stripStudentPrefix(title);
  title = title.replace(
    // Repeated: one CSP statement reads "I can I can examine ...".
    /^((I can,?|Can|Could|Should|How to|What is|Why does)\s+)+/i,
    "",
  );
  if (title && title[0] === title[0].toLowerCase()) {
    title = title[0].toUpperCase() + title.slice(1);
  }
  const stuPrefix = title !== before;
  title = title.replace(
    /^(Benchmark|Standard|Indicator)\s+[\d.]+\s*:\s*/i,
    "",
  ).trim();
  let truncated = false;
  if (title.length > 300) {
    title = truncTitle(title, 300);
    truncated = true;
  }
  if (title.length <= 2 || (title.length <= 20 && CODE_RE.test(title))) {
    return "scaffPat";
  }
  if (SCAFFOLDING_SIMPLE_RE.test(title)) {
    return "scaffPat";
  }
  if (
    /^(Essential|Proficient|Advanced|Intermediate|Beginning|Emerging|Developing|Extending|Exceeding|Level)\s+[IVX0-9]+/i
      .test(title) && title.length < 30
  ) {
    return "scaffPat";
  }
  if (/^You\s+[a-z]/i.test(title) && title.length > 20) {
    return "scaffPat";
  }
  // A bare acronym ("WCAG", "IoT") is a label, not a standard.
  if (!/\s/.test(title) && title.length < 30) {
    return "scaffPat";
  }
  if (SCAFFOLDING_RE.test(title) && title.length < 50 && !typed) {
    return "scaffPat";
  }
  if (
    /^(understand|recognize|demonstrate|apply|identify|know|explain|describe)\s+(the|how|that|what|why|when|where|a|an)\s/i
      .test(title) &&
    title.length < 60 && !typed
  ) {
    return "pureVerb";
  }
  description = description.replace(
    /^(Students?\s+(will|demonstrate)|The student|This unit|Module \d+|The course|Courses)\s[^.]*?\.\s+/i,
    "",
  );
  return { title, description, stuPrefix, truncated };
}

// Stage finalize shows a code:* tag as a display title, so a sub-item label
// like "a" must not become one.
const codeTag = (raw: string): string | null => {
  const code = raw.trim().replace(/^Khan\s+/i, "");
  return code.length >= 4 && (/[A-Z]/.test(code) || /\./.test(code))
    ? `code:${code}`
    : null;
};

export function stageList() {
  const foundations = readFoundations();
  console.log("[list] reading sources…");
  const infill = loadTsvCache(INFILL_CACHE);
  const summarize = loadTsvCache(SUMMARIZE_CACHE);
  const onetDesc = loadTsvCache(ONET_DESC_CACHE);
  const opensaltDesc = loadTsvCache(OPENSALT_DESC_CACHE);
  console.log(
    `[list] caches: infill=${infill.size} summarize=${summarize.size} onet_desc=${onetDesc.size} opensalt_desc=${opensaltDesc.size}`,
  );
  const raw: Skill[] = [];
  // Each source item this stage drops, with the reason (LIST_REJECTED).
  const rejected = new Map<string, string>();
  const reject = (refs: string[], reason: string) => {
    for (const r of refs) {
      const old = rejected.get(r);
      if (old !== undefined) {
        throw new Error(
          `list: expected each source ref once, received ${r} rejected twice (${old}, then ${reason}). The source repeats an item id; give the repeat its own ref in stageList.`,
        );
      }
      rejected.set(r, reason);
    }
  };

  // ESCO
  {
    const path = "data/esco/skills_en.csv";
    const rows = readCsv(path);
    const iLabel = col(rows, "preferredLabel", path),
      iUri = col(rows, "conceptUri", path),
      iDesc = col(rows, "description", path),
      iDef = col(rows, "definition", path),
      iType = col(rows, "skillType", path),
      iModified = col(rows, "modifiedDate", path);
    // The export lists 21 concepts twice, with two modifiedDate values: the
    // later row is the concept.
    const latest = new Map<string, number>();
    for (let i = 1; i < rows.length; i++) {
      const old = latest.get(rows[i][iUri]);
      if (old === undefined || rows[old][iModified] < rows[i][iModified]) {
        latest.set(rows[i][iUri], i);
      }
    }
    let n = 0;
    for (const i of [...latest.values()].sort((a, b) => a - b)) {
      const r = rows[i];
      const refs = [escoRef(r[iUri], `${path}:${i + 1}`)];
      if (!r[iLabel]) {
        reject(refs, "no-label");
        continue;
      }
      raw.push({
        id: "",
        title: sentenceCase(r[iLabel].trim()),
        description: (r[iDesc] || r[iDef] || "").trim(),
        sources: ["esco"],
        tags: r[iType] ? [`esco:${r[iType]}`] : ["esco"],
        refs,
      });
      n++;
    }
    console.log(`  esco: ${n}`);
  }

  // O*NET files come from one release: each SOC code names an occupation of
  // Occupation Data. The pre-commit test checks the files no stage list
  // reader holds (Tasks to DWAs, UNSPSC Reference, Read Me).
  const ONET_OCC = "data/onet/Occupation Data.txt";
  const onetOcc = (() => {
    const rows = readTsv(ONET_OCC);
    const i = col(rows, "O*NET-SOC Code", ONET_OCC);
    return new Set(rows.slice(1).map((r) => r[i]));
  })();
  const onetFix =
    "The O*NET files come from two releases; re-download them all: rm -r data/onet; deno run -A data/download.ts";
  const needOcc = (path: string, rows: string[][]) => {
    const i = col(rows, "O*NET-SOC Code", path);
    const k = rows.findIndex((r, j) => j > 0 && !onetOcc.has(r[i]));
    if (k > 0) {
      throw new Error(
        `${path}:${
          k + 1
        }: expected an O*NET-SOC Code of ${ONET_OCC}, received "${
          rows[k][i]
        }". ${onetFix}`,
      );
    }
  };

  // O*NET Skills/Knowledge/Abilities
  {
    const cmrRows = readTsv("data/onet/Content Model Reference.txt");
    const ci = col(
        cmrRows,
        "Element ID",
        "data/onet/Content Model Reference.txt",
      ),
      cn = col(
        cmrRows,
        "Element Name",
        "data/onet/Content Model Reference.txt",
      ),
      cd = col(cmrRows, "Description", "data/onet/Content Model Reference.txt");
    const cmr = new Map<string, { name: string; desc: string }>();
    for (let i = 1; i < cmrRows.length; i++) {
      const r = cmrRows[i];
      cmr.set(r[ci], { name: r[cn], desc: r[cd] || "" });
    }
    const SCALES = "data/onet/Scales Reference.txt";
    const scaleRows = readTsv(SCALES);
    const [si, slo, shi] = ["Scale ID", "Minimum", "Maximum"].map((c) =>
      col(scaleRows, c, SCALES)
    );
    const scales = new Map(
      scaleRows.slice(1).map((r) => [r[si], [Number(r[slo]), Number(r[shi])]]),
    );
    for (
      const { path, tag } of [
        { path: "data/onet/Skills.txt", tag: "onet:skill" },
        { path: "data/onet/Knowledge.txt", tag: "onet:knowledge" },
        { path: "data/onet/Abilities.txt", tag: "onet:ability" },
      ]
    ) {
      const rows = readTsv(path);
      const idI = col(rows, "Element ID", path);
      needOcc(path, rows);
      const [nameI, scaleI, valueI] = ["Element Name", "Scale ID", "Data Value"]
        .map((c) => col(rows, c, path));
      rows.forEach((r, k) => {
        if (k === 0) return;
        const range = scales.get(r[scaleI]);
        const v = r[valueI] === "" ? NaN : Number(r[valueI]);
        const name = cmr.get(r[idI])?.name;
        if (name !== r[nameI] || !range || !(v >= range[0] && v <= range[1])) {
          throw new Error(
            `${path}:${
              k + 1
            }: expected an Element ID of data/onet/Content Model Reference.txt with its Element Name, and a Data Value within the range of its Scale ID in ${SCALES}, received ${
              JSON.stringify([r[idI], r[nameI], r[scaleI], r[valueI]])
            }; the reference gives name ${JSON.stringify(name)} and range ${
              JSON.stringify(range)
            }. ${onetFix}`,
          );
        }
      });
      const seen = new Set<string>();
      let n = 0;
      for (let i = 1; i < rows.length; i++) {
        const eid = rows[i][idI];
        if (seen.has(eid)) continue;
        seen.add(eid);
        const m = cmr.get(eid)!;
        raw.push({
          id: "",
          title: m.name.trim(),
          description: m.desc.trim(),
          sources: ["onet"],
          tags: [tag],
          refs: [`onet:${eid}`],
        });
        n++;
      }
      console.log(`  ${path}: ${n}`);
    }
  }

  // O*NET Tasks
  {
    const path = "data/onet/Task Statements.txt";
    const rows = readTsv(path);
    needOcc(path, rows);
    const iTask = col(rows, "Task", path),
      iId = col(rows, "Task ID", path),
      iType = col(rows, "Task Type", path);
    const seen = new Map<string, Skill>();
    let n = 0, dup = 0, naDropped = 0, supplemental = 0;
    for (let i = 1; i < rows.length; i++) {
      const refs = [`onet:${rows[i][iId]}`];
      const task = rows[i][iTask]?.trim();
      if (!task) {
        reject(refs, "no-text");
        continue;
      }
      const taskType = rows[i][iType]?.trim() || "";
      if (!taskType) {
        reject(refs, "no-task-type");
        naDropped++;
        continue;
      }
      // NOTE: A supplemental task does not map: O*NET marks a task
      // supplemental when the occupation's workers rate it of low relevance or
      // importance, and its skill mostly repeats a core task or a DWA.
      // Alternative: map it as a core task. It costs 4,308 more prompts, and
      // adds rows that few workers of the occupation do.
      if (taskType === "Supplemental") {
        reject(refs, "supplemental-task");
        supplemental++;
        continue;
      }
      const key = task.toLowerCase();
      const old = seen.get(key);
      if (old) {
        old.refs.push(...refs);
        dup++;
        continue;
      }
      const skill: Skill = {
        id: "",
        title: task,
        description: "",
        sources: ["onet"],
        tags: ["onet:task", `onet:${taskType.toLowerCase()}`],
        refs,
      };
      seen.set(key, skill);
      raw.push(skill);
      n++;
    }
    console.log(
      `  onet tasks: ${n} (dup=${dup}, n/a=${naDropped}, supplemental=${supplemental})`,
    );
  }

  // O*NET DWAs
  {
    const path = "data/onet/DWA Reference.txt";
    const rows = readTsv(path);
    const iTitle = col(rows, "DWA Title", path),
      iId = col(rows, "DWA ID", path);
    {
      const IWA = "data/onet/IWA Reference.txt";
      const iwaRows = readTsv(IWA);
      const ii = col(iwaRows, "IWA ID", IWA);
      const iwas = new Set(iwaRows.slice(1).map((r) => r[ii]));
      const di = col(rows, "IWA ID", path);
      const k = rows.findIndex((r, j) => j > 0 && !iwas.has(r[di]));
      if (k > 0) {
        throw new Error(
          `${path}:${k + 1}: expected an IWA ID of ${IWA}, received "${
            rows[k][di]
          }". ${onetFix}`,
        );
      }
    }
    const seen = new Map<string, Skill>();
    let n = 0;
    for (let i = 1; i < rows.length; i++) {
      const refs = [`onet:${rows[i][iId]}`];
      const title = rows[i][iTitle]?.trim();
      if (!title) {
        reject(refs, "no-text");
        continue;
      }
      const k = title.toLowerCase();
      const old = seen.get(k);
      if (old) {
        old.refs.push(...refs);
        continue;
      }
      const skill: Skill = {
        id: "",
        title,
        description: "",
        sources: ["onet"],
        tags: ["onet:dwa"],
        refs,
      };
      seen.set(k, skill);
      raw.push(skill);
      n++;
    }
    console.log(`  onet dwas: ${n}`);
  }

  // O*NET tools, one item per UNSPSC commodity, and technologies, one item per
  // example: a technology commodity is too broad ("Analytical or scientific
  // software"). Stage onet maps each one onto the spine.
  // NOTE: A tool takes the onet:tech tag too, so the tech filter of stage
  // postproc covers it. Alternative: a filter of its own. It repeats the tech
  // filter line for line.
  {
    const path = "data/onet/Tools Used.txt";
    const rows = readTsv(path);
    needOcc(path, rows);
    const [iEx, iCode, iTitle] = [
      "Example",
      "Commodity Code",
      "Commodity Title",
    ]
      .map((c) => col(rows, c, path));
    const tools = new Map<string, { title: string; examples: string[] }>();
    for (let i = 1; i < rows.length; i++) {
      const [ex, code, title] = [iEx, iCode, iTitle].map((j) =>
        rows[i][j]?.trim() ?? ""
      );
      if (!/^\d{8}$/.test(code) || !title) {
        throw new Error(
          `${path}:${
            i + 1
          }: expected an 8-digit commodity code and a title, received ${
            JSON.stringify([code, title])
          }. Re-download O*NET: deno run -A data/download.ts`,
        );
      }
      const t = tools.get(code) ?? tools.set(code, { title, examples: [] })
        .get(code)!;
      if (ex && !t.examples.includes(ex)) t.examples.push(ex);
    }
    for (const [code, { title, examples }] of tools) {
      raw.push({
        id: "",
        title,
        description: examples.length
          ? `${title}, for example ${examples.slice(0, 3).join("; ")}`
          : "",
        sources: ["onet"],
        tags: ["onet:tool", "onet:tech"],
        refs: [`onet:tool/${code}`],
      });
    }
    console.log(`  onet tools: ${tools.size}`);
  }
  {
    const path = "data/onet/Technology Skills.txt";
    const rows = readTsv(path);
    needOcc(path, rows);
    const iEx = col(rows, "Example", path),
      iCat = col(rows, "Commodity Title", path);
    const seen = new Map<string, { orig: string; desc: string }>();
    for (let i = 1; i < rows.length; i++) {
      const ex = rows[i][iEx]?.trim();
      if (!ex) continue;
      const key = ex.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, { orig: ex, desc: rows[i][iCat]?.trim() || "" });
      }
    }
    for (const [key, { orig, desc }] of seen) {
      raw.push({
        id: "",
        title: orig,
        description: desc ? `${orig} — ${desc}` : "",
        sources: ["onet"],
        tags: ["onet:tech", ...(desc ? [`onet:tech:${slugify(desc)}`] : [])],
        refs: [onetTechRef(key)],
      });
    }
    console.log(`  onet tech: ${seen.size}`);
  }

  // Lightcast
  {
    const path = "data/lightcast/skills.json";
    // deno-lint-ignore no-explicit-any -- checked field by field below
    const j = readJson(path) as any;
    if (!Array.isArray(j?.data) || !j.data.length) {
      throw new Error(
        `${path}: expected {"data": [skill, …]}, received keys ${
          JSON.stringify(Object.keys(j ?? {}))
        }. Re-download the file.`,
      );
    }
    let n = 0, infilled = 0, certsDropped = 0;
    const TYPES: Record<string, string> = {
      ST1: "Specialized Skill",
      ST2: "Common Skill",
      ST3: "Certification",
    };
    for (const s of j.data) {
      const ok = typeof s === "object" && s !== null &&
        Object.keys(s).sort().join() === "id,infoUrl,name,type" &&
        typeof s.id === "string" && /^[A-Z0-9]{20}$/.test(s.id) &&
        typeof s.infoUrl === "string" && s.infoUrl.endsWith(`/${s.id}`) &&
        typeof s.name === "string" && s.name.trim() !== "" &&
        typeof s.type === "object" && s.type !== null &&
        Object.keys(s.type).sort().join() === "id,name" &&
        Object.hasOwn(TYPES, s.type.id) && TYPES[s.type.id] === s.type.name;
      if (!ok) {
        throw new Error(
          `${path}: expected each skill as {id: 20 capital letters or digits, infoUrl ending in "/<id>", name: non-empty text, type: {id, name} as one of ${
            JSON.stringify(TYPES)
          }}, received ${
            JSON.stringify(s).slice(0, 200)
          }. Re-download the file (rm ${path}; deno run -A data/download.ts); if the API changed its shape, update this reader in stageList (sources.ts).`,
        );
      }
      const title = s.name.trim();
      const id = slugify(title);
      const typeName: string = s.type.name;
      const refs = [`lightcast:${s.id}`];
      // NOTE: A Lightcast certification (type ST3) becomes no row: a
      // certification is a credential that tests skills, not a skill, so it
      // belongs with Cert Atlas, whose objectives tag the skills they test.
      // Stage certatlas puts the ref of a certification whose name matches one
      // Cert Atlas exam on the rows that the exam tags (certLinks, graph.ts).
      // Alternative: a row under the spine. Then stage lightcast pays to place
      // 3,411 credentials that teach nothing, and stage prereq pays again for
      // their edges.
      if (typeName === "Certification") {
        reject(refs, "certification");
        certsDropped++;
        continue;
      }
      let desc = infill.get(id) ?? "";
      if (desc === INFILL_SKIP) desc = "";
      const tags = [`lightcast:${typeName}`];
      if (desc && desc.trim() !== typeName) infilled++;
      else {
        desc = "";
        tags.push("desc:placeholder");
      }
      raw.push({
        id: "",
        title,
        description: desc,
        sources: ["lightcast"],
        tags,
        refs,
      });
      n++;
    }
    console.log(
      `  lightcast: ${n} (infilled=${infilled}, certs=${certsDropped})`,
    );
  }

  // OpenSALT splits hub concepts (addition, fractions, loops) into many grade
  // variants and emits no hub, so data/_foundations.json supplies them.
  {
    const f = foundations;
    const gradeTag = (g: number) =>
      `grade:${g === 0 ? "K" : g === -1 ? "PK" : String(g)}`;
    for (const fd of f.foundations) {
      const grades = new Set(
        [fd.grade_start, fd.grade_end].filter((g) => g !== undefined),
      );
      raw.push({
        id: "",
        title: fd.title,
        description: fd.description,
        sources: ["foundation"],
        tags: [
          "foundation",
          `foundation:${fd.id}`,
          ...[...grades].map(gradeTag),
        ],
        // A foundation is this project's own row, not a source item.
        refs: [],
      });
    }
    console.log(`  foundations: ${f.foundations.length}`);
  }

  // OpenSALT CFItems
  {
    // Test, template, and duplicate frameworks.
    const FRAMEWORK_BLOCKLIST = new Set([
      "pcg-georgia-s-k-12-mathematics-standards-implementation-sy2023-2024-2",
      "florida-math-scope-and-sequence",
      "florida-science-scope-and-sequence-grade-3",
      "florida-social-studies-scope-and-sequence",
      "al-ela-alabama-ela-test",
      "al-mth-alabama-math-test",
      "al-sc-alabama-science-test",
      "al-ss-alabama-social-studies-test",
      "normalized-data-schema",
      "scope-and-sequence-framework-template",
      "norm-webb-s-depth-of-knowledge-dok-levels-of-cognitive-difficulty",
      "florida-ela-standards-best-3rd-grade",
      "florida-ela-standards-lafs-3rd-grade",
      "florida-science-standards-grade-3",
      "florida-social-studies-standards-grade-3",
      "gcps-aks-language-arts-2021-2022",
      "gcps-aks-mathematics-2022-2023",
      "indiana-academic-standards-for-mathematics-2020",
      "mathematics-b-e-s-t",
    ]);
    let n = 0,
      scaffType = 0,
      scaffPat = 0,
      truncated = 0,
      perFrameDup = 0,
      stuPrefix = 0,
      pureVerb = 0,
      frameDropped = 0,
      danglingParent = 0;
    for (const e of readDirSorted("data/opensalt")) {
      if (!e.name.endsWith(".json") || e.name === "index.json") continue;
      const path = `data/opensalt/${e.name}`;
      // deno-lint-ignore no-explicit-any -- CASE items, read field by field
      const j = readJson(path) as any;
      if (!Array.isArray(j?.CFItems) || !j.CFItems.length) {
        throw new Error(
          `${path}: expected a CASE package with CFItems, received keys ${
            JSON.stringify(Object.keys(j ?? {}))
          }. Re-download it: deno run -A data/download.ts`,
        );
      }
      const items = j.CFItems;
      // deno-lint-ignore no-explicit-any -- CASE items, read field by field
      const refOf = (it: any) => {
        if (
          typeof it?.identifier !== "string" || !/^[\w-]+$/.test(it.identifier)
        ) {
          throw new Error(
            `${path}: expected each CFItem to have an identifier of letters, digits, and hyphens, received ${
              JSON.stringify(it?.identifier)
            }. Re-download it: deno run -A data/download.ts`,
          );
        }
        return [`opensalt:${it.identifier}`];
      };
      const docSlug = slugify(j.CFDocument?.title || "opensalt");
      if (FRAMEWORK_BLOCKLIST.has(docSlug)) {
        for (const it of items) reject(refOf(it), "blocklisted-framework");
        frameDropped += items.length;
        continue;
      }
      const isSced = docSlug.startsWith("sced-");
      // An item with no educationLevel takes its nearest isChildOf ancestors'.
      const byId = new Map(items.map((it: { identifier: string }) => [
        it.identifier,
        it,
      ]));
      const docId = j.CFDocument?.identifier;
      const parentsOf = new Map<string, string[]>();
      for (const [k, a] of (j.CFAssociations ?? []).entries()) {
        if (a?.associationType !== "isChildOf") continue;
        const child = a.originNodeURI?.identifier;
        const parent = a.destinationNodeURI?.identifier;
        if (typeof child !== "string" || typeof parent !== "string") {
          throw new Error(
            `${path} CFAssociations[${k}]: expected an isChildOf association with string originNodeURI.identifier and destinationNodeURI.identifier, received ${
              JSON.stringify(a).slice(0, 120)
            }. Re-download it: deno run -A data/download.ts`,
          );
        }
        // A top-level item is a child of the CFDocument: it is a root.
        if (parent === docId) continue;
        if (!byId.has(parent)) {
          danglingParent++;
          continue;
        }
        parentsOf.set(child, [...parentsOf.get(child) ?? [], parent]);
      }
      // CASE trees run under 20 deep; a longer chain is an isChildOf cycle.
      // deno-lint-ignore no-explicit-any -- CASE items, read field by field
      const levels = (it: any, depth = 0): string[] => {
        if (depth >= 50) {
          throw new Error(
            `${path}: expected an isChildOf chain under 50 deep from item ${it.identifier}, received 50 or more. The framework has an isChildOf cycle: fix it, or re-download it.`,
          );
        }
        if (Array.isArray(it.educationLevel) && it.educationLevel.length) {
          return it.educationLevel.map(String);
        }
        const found = [
          ...new Set(
            (parentsOf.get(it.identifier) ?? []).map((p) =>
              levels(byId.get(p), depth + 1).join(",")
            ).filter(Boolean),
          ),
        ];
        if (found.length > 1) {
          throw new Error(
            `${path} item ${it.identifier}: expected its isChildOf parents to give one educationLevel, received ${
              found.map((f) => `[${f}]`).join(" and ")
            }. Give the item its own educationLevel, or pick one parent here.`,
          );
        }
        return found[0] ? found[0].split(",") : [];
      };
      // REVIEW: Tag the items of a framework that grades no item (SCED course
      // codes, Praxis, nursing courses). Stage status leaves them out of the
      // grade-tag share. Alternative: tag SCED 9-12 (its codes 01-24 are
      // secondary) and the rest grade:UG. Stage difficulty anchors at the
      // lowest grade, so AP Calculus would anchor at 9: an anchor the source
      // does not give.
      const ungraded =
        // deno-lint-ignore no-explicit-any -- CASE items
        !items.some((it: any) =>
          Array.isArray(it.educationLevel) && it.educationLevel.length
        );
      const seenInFrame = new Map<string, Skill>();
      for (const it of items) {
        const refs = refOf(it);
        if (it.CFItemType && SCAFFOLDING_TYPES.has(it.CFItemType)) {
          reject(refs, "scaffolding-type");
          scaffType++;
          continue;
        }
        const where = `${path} item ${it.identifier}`;
        const cleaned = cleanStandard(
          htmlText(it.fullStatement || "", where).trim(),
          htmlText(it.abbreviatedStatement || "", where).trim(),
          htmlText(it.notes || "", where).trim(),
          Boolean(it.CFItemType),
        );
        if (cleaned === "scaffPat") {
          reject(refs, "scaffolding-pattern");
          scaffPat++;
          continue;
        }
        if (cleaned === "pureVerb") {
          reject(refs, "pure-verb");
          pureVerb++;
          continue;
        }
        const { title, description } = cleaned;
        if (cleaned.stuPrefix) stuPrefix++;
        if (cleaned.truncated) truncated++;
        const localKey = title.toLowerCase();
        const twin = seenInFrame.get(localKey);
        if (twin) {
          twin.refs.push(...refs);
          perFrameDup++;
          continue;
        }

        // Stage prereq keeps sced:catalog entries out of candidate pools.
        const tags: string[] = ["opensalt"];
        if (isSced) tags.push("sced:catalog");
        if (ungraded) tags.push("opensalt:ungraded-framework");
        for (const g of levels(it)) {
          // "PR" and "PK" both normalize to PK.
          const gv = normGrade(String(g));
          if (gv && !tags.includes(`grade:${gv}`)) tags.push(`grade:${gv}`);
        }
        if (Array.isArray(it.conceptKeywords)) {
          for (const kw of it.conceptKeywords) {
            const kwSlug = slugify(String(kw));
            if (kwSlug && !tags.includes(`topic:${kwSlug}`)) {
              tags.push(`topic:${kwSlug}`);
            }
          }
        }
        if (it.humanCodingScheme) {
          const t = codeTag(String(it.humanCodingScheme));
          if (t) tags.push(t);
        }
        if (it.CFItemType) tags.push(`opensalt:${slugify(it.CFItemType)}`);
        // khandata.tsv names an exercise by this slug, and its display name
        // can differ from the title here ("Subtract decimals like 0.9-0.7" vs
        // "Subtract tenths like 0.9-0.7"). Stage seed-edges resolves by it.
        const khan = (it.notes || "").match(/khanacademy\.org\/e\/([\w.-]+)/);
        if (khan) tags.push(`khan:${khan[1]}`);

        const skill: Skill = {
          id: "",
          title,
          description,
          sources: ["opensalt"],
          tags,
          refs,
        };
        seenInFrame.set(localKey, skill);
        raw.push(skill);
        n++;
      }
    }
    console.log(
      `  opensalt: ${n} (scaff_type=${scaffType}, scaff_pat=${scaffPat}, pure_verb=${pureVerb}, stu_prefix=${stuPrefix}, trunc=${truncated}, dup=${perFrameDup}, framework_dropped=${frameDropped}, dangling_parent=${danglingParent})`,
    );
  }

  // Common Standards Project: one skill per leaf standard of a current set.
  // REVIEW: A set's grades tag its standards only when it names at most 4
  // grades, as for Learning Commons components; a K-6 set would anchor its
  // grade-6 standards at K. Alternative: tag every set's grades.
  {
    const english = loadTsvCache(CSP_ENGLISH_CACHE);
    const translated = loadTsvCache(CSP_TRANSLATE_CACHE);
    let n = 0, scaff = 0, dup = 0, listCodes = 0, foreign = 0;
    const { sets, deprecated, headings } = forEachCspSet((set) => {
      const grades = set.levels.length <= 4
        ? set.levels.map((g) => normGrade(g)).filter(Boolean).map((g) =>
          `grade:${g}`
        )
        : [];
      const seen = new Map<string, Skill>();
      for (const st of set.leaves) {
        if (typeof st.id !== "string" || !/^\w+$/.test(st.id)) {
          throw new Error(
            `CSP set ${set.id}: expected each standard to have an id of letters and digits, received ${
              JSON.stringify(st.id)
            }. Re-download data/csp: deno run -A data/download.ts`,
          );
        }
        // NOTE: A CSP ref names the set and the standard: 9 pairs of current
        // sets share 454 standard ids, and 134 of those differ in text.
        // Alternative: the standard id alone, and skip a repeat. It drops the
        // later set's edited statements.
        const refs = [`csp:${set.id}/${st.id}`];
        if (st.statementLabel && SCAFFOLDING_TYPES.has(st.statementLabel)) {
          reject(refs, "scaffolding-type");
          scaff++;
          continue;
        }
        let text = cspText(st);
        if (text) {
          const e = english.get(set.id);
          if (e !== "yes" && e !== "no") {
            throw new Error(
              `CSP set ${set.id}: expected "yes" or "no" in ${CSP_ENGLISH_CACHE}, received ${
                JSON.stringify(e)
              }. Run stage enrich: deno run -A pipeline.ts enrich`,
            );
          }
          if (e === "no") {
            const t = translated.get(String(st.id));
            if (!t) {
              throw new Error(
                `CSP standard ${st.id} of set ${set.id}: expected an English translation in ${CSP_TRANSLATE_CACHE}, received none for "${
                  text.slice(0, 80)
                }". Run stage enrich: deno run -A pipeline.ts enrich`,
              );
            }
            text = t;
            foreign++;
          }
        }
        const cleaned = cleanStandard(
          text,
          "",
          "",
          Boolean(st.statementLabel),
        );
        if (cleaned === "scaffPat" || cleaned === "pureVerb") {
          reject(
            refs,
            cleaned === "scaffPat" ? "scaffolding-pattern" : "pure-verb",
          );
          scaff++;
          continue;
        }
        const key = cleaned.title.toLowerCase();
        const twin = seen.get(key);
        if (twin) {
          twin.refs.push(...refs);
          dup++;
          continue;
        }
        const tags = ["csp", ...grades];
        // A notation can list several codes ("6.EE.B.6, MS-ESS3-1"): no tag.
        const code = String(st.statementNotation ?? "").trim();
        if (/[\s,()]/.test(code)) listCodes++;
        else {
          const t = code && codeTag(code);
          if (t) tags.push(t);
        }
        const skill: Skill = {
          id: "",
          title: cleaned.title,
          description: cleaned.description,
          sources: ["csp"],
          tags,
          refs,
        };
        seen.set(key, skill);
        raw.push(skill);
        n++;
      }
    });
    console.log(
      `  csp: ${n} (sets=${sets}, deprecated=${deprecated}, headings=${headings}, scaffolding=${scaff}, dup=${dup}, list_codes=${listCodes}, translated=${foreign})`,
    );
  }

  // Learning Commons: learning components and the standards of current
  // frameworks. One skill per distinct statement; its refs hold every node id.
  const lc = readLearningCommons();
  {
    const gradeTags = (grades: string[]) =>
      grades.map((g) => `grade:${normGrade(g)}`);
    for (const c of lc.components) {
      // "With support from adults, share a feeling" names the skill after the comma.
      const text = unmark(
        htmlText(c.text, `${LC_EXTRACT} component ${c.id}`).trim(),
      );
      const skill: Skill = {
        id: "",
        title: text.charAt(0).toUpperCase() + text.slice(1),
        description: "",
        sources: ["learningcommons"],
        // REVIEW: A component that names over 4 grades (more than 9-12) gets
        // no grade tag. Its grades are the union of every standard it
        // supports, often K-8, and a merge hands them to a grade-8 standard,
        // which then anchors at K. Alternative: keep them. 149 seed pairs
        // then invert around a K anchor.
        tags: [
          "learningcommons:component",
          ...(c.grades.length <= 4 ? gradeTags(c.grades) : []),
        ],
        refs: [`learningcommons:${c.id}`],
      };
      raw.push(skill);
    }
    // A buildsTowards endpoint skips the long-title drop below, so its
    // seed edge can resolve. Alternative: keep the drop and let stage enrich
    // summarize them. Only 14 of 757 edges resolve without this, and a summary
    // costs an Ollama run and loses the exact statement.
    const coherence = new Set(
      lc.edges.filter((e) => e.rel === "buildsTowards").flatMap((
        e,
      ) => [e.from, e.to]),
    );
    const byText = new Map<string, Skill[]>();
    const textNodes = new Map<Skill, LcNode[]>();
    let scaffType = 0, scaffPat = 0, pureVerb = 0, nStd = 0;
    for (const it of lc.items) {
      const refs = [`learningcommons:${it.id}`];
      if (it.type && SCAFFOLDING_TYPES.has(it.type)) {
        reject(refs, "scaffolding-type");
        scaffType++;
        continue;
      }
      const text = htmlText(it.text, `${LC_EXTRACT} item ${it.id}`).trim();
      // "(Begins in grade 3.)" and "(Not applicable to literature)" are notes.
      const cleaned = /^\*?\([^)]*\)\*?$/.test(text)
        ? "scaffPat"
        : cleanStandard(text, "", "", Boolean(it.type));
      if (cleaned === "scaffPat") {
        reject(refs, "scaffolding-pattern");
        scaffPat++;
        continue;
      }
      if (cleaned === "pureVerb") {
        reject(refs, "pure-verb");
        pureVerb++;
        continue;
      }
      // Fifty states repeat one statement; one skill holds all their nodes.
      const tags = [
        "learningcommons:standard",
        ...(coherence.has(it.id) ? ["learningcommons:coherence"] : []),
        // A standard that one framework tags K-8 is no grade-K skill, and a
        // merge would pin its twin at K, as for a component above.
        ...(it.grades.length <= 4 ? gradeTags(it.grades) : []),
        ...(it.code ? [codeTag(it.code)].filter((t) => t !== null) : []),
      ];
      // A framework that states one text at two codes after cleanStandard
      // ("With prompting and support, ask and answer…" at RI.K.1, "Ask and
      // answer…" at RI.1.1) states two steps: no row holds both (lcClashes).
      const node = lcNode(it);
      const seen = (byText.get(cleaned.title) ?? []).find((s) =>
        !lcClashes(textNodes.get(s)!, [node])
      );
      if (seen) {
        seen.refs.push(...refs);
        textNodes.get(seen)!.push(node);
        for (const t of tags) if (!seen.tags.includes(t)) seen.tags.push(t);
        continue;
      }
      const skill: Skill = {
        id: "",
        title: cleaned.title,
        description: cleaned.description,
        sources: ["learningcommons"],
        tags,
        refs,
      };
      byText.set(cleaned.title, [...byText.get(cleaned.title) ?? [], skill]);
      textNodes.set(skill, [node]);
      raw.push(skill);
      nStd++;
    }
    console.log(
      `  learningcommons: ${lc.components.length} components, ${nStd} standards from ${lc.items.length} items (scaff_type=${scaffType}, scaff_pat=${scaffPat}, pure_verb=${pureVerb})`,
    );
  }

  // DigComp 3.0: one skill per LearningOutcome, tagged with area, competence,
  // and proficiency level. Stage difficulty reads the level tag.
  // Read LearningOutcome nodes only. Alternative: also read the 362
  // CompetenceStatement nodes. Each repeats an outcome's sentence, so they
  // would add no skills and cost a join.
  {
    const path = "data/digcomp/digcomp3.jsonld";
    const j = readJson<{ "@graph": Record<string, unknown>[] }>(path);
    if (!Array.isArray(j["@graph"])) {
      throw new Error(
        `${path}: expected a JSON-LD object with an @graph array, received keys ${
          Object.keys(j)
        }. Fetch the file again with data/download.ts.`,
      );
    }
    const str = (n: Record<string, unknown>, k: string): string => {
      const v = n[k];
      if (typeof v !== "string" || !v.trim()) {
        throw new Error(
          `${path} ${n["@id"]}: expected ${k} as a non-empty string, received ${
            JSON.stringify(v)
          }. Fetch the file again with data/download.ts.`,
        );
      }
      return v;
    };
    const byType = (t: string) => j["@graph"].filter((n) => n["@type"] === t);
    const names = (t: string) =>
      new Map(byType(t).map((n) => [str(n, "@id"), str(n, "name")]));
    const areas = names("CompetenceArea"), comps = names("Competence");
    const levels = new Set(
      byType("ProficiencyLevel").map((n) => str(n, "four_levels_name")),
    );
    let nDig = 0;
    for (const n of byType("LearningOutcome")) {
      const where = `${path} ${n["@id"]}`;
      const area = areas.get(str(n, "competence_area_id")),
        comp = comps.get(str(n, "competence_id"));
      const level = str(n, "four_levels_proficiency_name").replace(
        /^ProficiencyLevel\//,
        "",
      );
      if (!area || !comp || !levels.has(level)) {
        throw new Error(
          `${where}: expected a known area, competence, and level, received ${
            JSON.stringify([n.competence_area_id, n.competence_id, level])
          }. Fetch the file again with data/download.ts.`,
        );
      }
      raw.push({
        id: "",
        title: str(n, "description"),
        description: "",
        sources: ["digcomp"],
        tags: [
          "digcomp:outcome",
          `digcomp:area:${slugify(area)}`,
          `digcomp:competence:${slugify(comp)}`,
          `digcomp:level:${slugify(level)}`,
        ],
        refs: [`digcomp:${str(n, "@id")}`],
      });
      nDig++;
    }
    console.log(`  digcomp: ${nDig} outcomes`);
  }

  // BNCC: one skill per learning objective, titled by its English translation.
  // REVIEW: BNCC skips the long-title drop; stage enrich names each title over
  // 120 characters in 3-7 words, and the full statement becomes the
  // description. Alternative: drop long titles as for OpenSALT. Most BNCC
  // objectives are long, so the source would lose most of its rows.
  {
    const english = loadTsvCache(BNCC_TRANSLATE_CACHE);
    const rows = readBncc();
    for (const r of rows) {
      const t = english.get(r.code);
      if (!isBnccTranslation(t)) {
        throw new Error(
          `BNCC ${r.code}: expected an English translation in ${BNCC_TRANSLATE_CACHE}, received ${
            JSON.stringify(t)
          }. Delete that row if present, then run: deno run -A pipeline.ts enrich`,
        );
      }
      raw.push({
        id: "",
        title: t,
        description: "",
        sources: ["bncc"],
        tags: [
          "bncc:objective",
          `bncc:subject:${slugify(r.subject)}`,
          ...r.grades.map((g) => `grade:${g}`),
          `code:${r.code}`,
        ],
        refs: [`bncc:${r.code}`],
      });
    }
    console.log(`  bncc: ${rows.length} objectives`);
  }

  // Oak: one skill per unit. The oak:<slug> tag lets stage seed-edges find
  // the unit's skill, as khan:<slug> does for a Khan exercise.
  {
    const { units } = readOak();
    for (const u of units) {
      // England's Year 1 starts at age 5, as US kindergarten does.
      const grade = u.year === 1 ? "K" : String(u.year - 1);
      raw.push({
        id: "",
        title: unquestion(u.title, `data/oak/units/${u.slug}.json.gz`),
        description: u.description,
        sources: ["oak"],
        tags: [`oak:${u.slug}`, `grade:${grade}`],
        refs: [`oak:${u.slug}`],
      });
    }
    console.log(`  oak: ${units.length} units`);
  }

  // Skills England: one skill per knowledge or skill statement of an
  // apprenticeship standard. Stage tag reads the occupation:<slug> tags, and
  // stage prereq reads skillsengland:level:<n>.
  // REVIEW: The standard's level (2-7) anchors no difficulty, as O*NET job
  // zones do not. Alternative: level 2 at grade 10 and level 3 at grade 12.
  // A workplace skill is then pinned to a school grade, and levels 4-7 are
  // college levels, which you ruled out as anchors (11 Nov).
  {
    const { items, empty } = readSkillsEngland();
    for (const it of items) {
      raw.push({
        id: "",
        title: unquestion(it.text, `skillsengland ${it.occupation}`),
        description: "",
        sources: ["skillsengland"],
        tags: [
          `occupation:${slugify(it.occupation)}`,
          `skillsengland:level:${it.level}`,
        ],
        refs: [`skillsengland:${it.ref}`],
      });
    }
    console.log(
      `  skillsengland: ${items.length} statements (${empty} occupations list none)`,
    );
  }

  // ESCO skill groups: one row each, so that every ESCO skill has a chain of
  // `parent` rows up to a root (stage finalize). They come last, so a group
  // whose slug an older row holds takes the -N suffix, and no older row
  // changes its id.
  // NOTE: Read skillGroups_en.csv, one row per group. It holds the same 640
  // groups as skillsHierarchy_en.csv (levels 0-3). Alternative: the
  // hierarchy file. Its rows are ragged (a root row has 11 of 14 fields), and
  // it repeats each group once per descendant path.
  {
    const path = "data/esco/skillGroups_en.csv";
    const rows = readCsv(path);
    const [iUri, iLabel, iDesc] = [
      "conceptUri",
      "preferredLabel",
      "description",
    ]
      .map((c) => col(rows, c, path));
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const refs = [escoRef(r[iUri], `${path}:${i + 1}`)];
      if (!r[iLabel]) {
        reject(refs, "no-label");
        continue;
      }
      raw.push({
        id: "",
        title: sentenceCase(r[iLabel].trim()),
        description: r[iDesc].trim(),
        sources: ["esco"],
        tags: [ESCO_GROUP],
        refs,
      });
    }
    console.log(`  esco groups: ${rows.length - 1}`);
  }
  // The refs read, by source. Every later drop rejects its refs, so stage
  // status checks that each one sits on a row or a rejection (read_refs).
  const readRefs: Record<string, number> = {};
  {
    const refs = new Set(rejected.keys());
    for (const s of raw) for (const r of s.refs) refs.add(r);
    for (const r of refs) {
      const src = r.slice(0, r.indexOf(":"));
      readRefs[src] = (readRefs[src] ?? 0) + 1;
    }
  }

  // Normalize + denoise
  let normalized = 0, denoised = 0;
  for (const s of raw) {
    const t0 = s.title, d0 = s.description;
    const decode = !s.sources.includes("opensalt") &&
      !s.sources.includes("learningcommons");
    s.title = normalizeText(s.title, decode);
    s.description = normalizeText(s.description, decode);
    if (/^The SCED provides a series of unused codes/i.test(s.description)) {
      s.description = "";
    }
    if (/We took this down/i.test(s.description)) s.description = "";
    if (/^\*\*(See |Standards (related|that))/i.test(s.description)) {
      s.description = "";
    }
    if (/^(\*\*)?Big Idea:/i.test(s.description)) s.description = "";
    if (
      /^Modeling is best interpreted not as a collection/i.test(s.description)
    ) s.description = "";
    if (/On the state assessment, items measuring/i.test(s.description)) {
      s.description = "";
    }
    if (/^Students need not use formal/i.test(s.description)) {
      s.description = "";
    }
    if (/^Examples may include but are not limited/i.test(s.description)) {
      s.description = "";
    }
    if (/^\d\.$/.test(s.description)) s.description = "";
    s.description = s.description.replace(
      /^(Progression|Clarification|Note|Sample|Sample Problem)\s*:\s*/i,
      "",
    );
    s.title = s.title.replace(/\s*:$/g, "");
    if (s.title !== t0 || s.description !== d0) normalized++;
    const before = s.title;
    const after = denoiseTitle(before);
    if (after && after !== before) {
      denoised++;
      if (
        !s.description && (before.length - after.length) / before.length > 0.3
      ) s.description = before;
      s.title = after;
    }
  }
  console.log(`[list] normalized=${normalized}, denoised=${denoised}`);

  // Apply summarize + onet-desc + opensalt-desc caches
  let summarized = 0, onetEnriched = 0, opensaltEnriched = 0;
  // Each row's source statement, before its summary: the key merge's grade
  // guard compares them.
  const statementOf = new Map<Skill, string>();
  for (const s of raw) {
    statementOf.set(s, s.title);
    const k = slugify(s.title);
    const sum = summarize.get(k);
    if (sum) {
      if (!isSummary(sum)) {
        throw new Error(
          `${SUMMARIZE_CACHE}: expected a summary of at most 15 words and a slug of at most 80 characters for "${k}", received "${
            sum.slice(0, 120)
          }". Run: deno run -A pipeline.ts enrich (it drops such rows and asks again).`,
        );
      }
      if (!s.description) s.description = s.title;
      s.title = sum;
      summarized++;
    }
    if (!s.description && s.sources.includes("onet")) {
      const d = onetDesc.get(k);
      if (d) {
        s.description = d;
        onetEnriched++;
      }
    }
    if (!s.description && s.sources.includes("opensalt")) {
      const d = opensaltDesc.get(k);
      if (d) {
        s.description = d;
        opensaltEnriched++;
      }
    }
  }
  console.log(
    `[list] applied ${summarized} summaries, ${onetEnriched} onet descs, ${opensaltEnriched} opensalt descs`,
  );

  // Long-title drop: anything that would overflow an 80-char slug and
  // require a hex-suffix hash is a compliance statement, not a skill.
  let longTitleDropped = 0, slugOverflowDropped = 0;
  const survivors: Skill[] = [];
  for (const s of raw) {
    if (/^DEPRECATED\b/i.test(s.title)) {
      reject(s.refs, "deprecated");
      longTitleDropped++;
      continue;
    }
    const fromOpensalt = s.sources.includes("opensalt") ||
      s.sources.includes("csp") ||
      s.tags.includes("learningcommons:standard");
    const fromOnetTask = s.tags.some((t) => t === "onet:task");
    const wc = s.title.split(/\s+/).filter(Boolean).length;
    const exempt = s.tags.includes("learningcommons:coherence");
    if (
      (fromOpensalt || fromOnetTask) && !exempt &&
      (wc > 12 || s.title.length > 100)
    ) {
      reject(s.refs, "long-title");
      longTitleDropped++;
      continue;
    }
    if (fromOpensalt && !exempt) {
      if (slugBase(s.title).length > 80) {
        // Still overflows post-summarize: summarization didn't fire or didn't help.
        reject(s.refs, "slug-overflow");
        slugOverflowDropped++;
        continue;
      }
    }
    survivors.push(s);
  }
  raw.length = 0;
  // A spread of a million rows overflows the call stack.
  for (const s of survivors) raw.push(s);
  console.log(
    `[list] long_title_dropped=${longTitleDropped}, slug_overflow=${slugOverflowDropped}`,
  );

  // Fuzzy dedupe
  const fuzzyKey = (s: string): string =>
    s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]+/g, " ").trim().replace(
        /\s+/g,
        " ",
      );
  const TAG_CAP = 20;
  const byKey = new Map<string, Skill>();
  const lcItemOf = new Map(lc.items.map((it) => [it.id, it]));
  const lcNodesOf = (refs: string[]): LcNode[] =>
    refs.flatMap((r) => {
      const it = r.startsWith("learningcommons:") &&
        lcItemOf.get(r.slice("learningcommons:".length));
      return it ? [lcNode(it)] : [];
    });
  // The Learning Commons nodes and the source statements of each row of
  // byKey.
  const keyNodes = new Map<Skill, LcNode[]>();
  const keyStatements = new Map<Skill, Set<string>>();
  const gradesOf = (tags: string[]) => tagGrades(tags.join(","));
  let collisions = 0, emptyKey = 0, emptySlug = 0, kept = 0;
  for (const s of raw) {
    let k = fuzzyKey(s.title);
    if (!k) {
      reject(s.refs, "empty-key");
      emptyKey++;
      continue;
    }
    const nodes = lcNodesOf(s.refs), grades = gradesOf(s.tags);
    const statement = statementOf.get(s)!;
    // Two rows with one key stay apart, and the later one keeps its own row
    // under a numbered key, when: they hold two ESCO concepts, or one is a
    // skill group or an O*NET item (spineApart, onetItem); they hold two
    // standards of one framework (lcClashes); they share no grade and no
    // source statement; or the merge makes a graded Lightcast item.
    // NOTE: The grade guard applies only to rows whose source statements
    // differ: a summary, case, or parenthesis collision ("within 20", grade
    // 1, and "within 100", grade 2). One statement repeated per grade is one
    // skill, as in the Learning Commons text merge. Two graded rows merge
    // when they share a grade (grades 3-5 and 4-6). Alternative: the guard on
    // every merge. It split 56,478 rows, most of them one statement, often
    // with one code, across grades.
    // NOTE: A Lightcast item (a Lightcast skill on no ESCO row) merges by name
    // with no graded row. Stage dedupe moves it into its target's group by
    // its judged "same" link, which skips the grade guard, so a grade it took
    // by name joins grades no source put together (`statistics`: grades 1 and
    // 9). Alternative: the grade guard on "same" links. Then a judged link
    // breaks on a grade that the Lightcast skill never had.
    const apart = (e: Skill) => {
      const at = gradesOf(e.tags);
      return spineApart(spineKind(e), spineKind(s)) || onetItem(e.refs) ||
        onetItem(s.refs) || lcClashes(keyNodes.get(e)!, nodes) ||
        (at.length > 0 && grades.length > 0 &&
          !at.some((g) => grades.includes(g)) &&
          !keyStatements.get(e)!.has(statement)) ||
        ((at.length > 0 || grades.length > 0) &&
          lightcastItem([...e.refs, ...s.refs]));
    };
    for (let n = 2; byKey.has(k) && apart(byKey.get(k)!); n++) {
      if (n > 1000) {
        throw new Error(
          `list: expected under 1000 rows that stay apart with the key "${
            fuzzyKey(s.title)
          }", received more. A loop bound; check the titles with that key.`,
        );
      }
      k = `${fuzzyKey(s.title)}\t${n}`;
      kept++;
    }
    const existing = byKey.get(k);
    if (existing) {
      keyNodes.get(existing)!.push(...nodes);
      keyStatements.get(existing)!.add(statement);
      collisions++;
      for (const src of s.sources) {
        if (!existing.sources.includes(src)) existing.sources.push(src);
      }
      for (const t of s.tags) {
        if (existing.tags.length >= TAG_CAP) break;
        if (!existing.tags.includes(t)) existing.tags.push(t);
      }
      existing.refs.push(...s.refs);
      if (s.description && s.description.length > existing.description.length) {
        existing.description = s.description;
      }
    } else {
      const slug = slugify(s.title);
      if (!slug) {
        reject(s.refs, "empty-slug");
        emptySlug++;
        continue;
      }
      const row = { ...s, id: slug, refs: [...s.refs] };
      byKey.set(k, row);
      keyNodes.set(row, nodes);
      keyStatements.set(row, new Set([statement]));
    }
  }
  console.log(
    `[list] dropped ${emptyKey} titles with an empty key and ${emptySlug} with an empty slug; merged ${collisions} duplicates by key; kept ${kept} rows apart`,
  );
  if (emptyKey + emptySlug > raw.length * 0.01) {
    throw new Error(
      `list: expected at most 1% of ${raw.length} titles to drop, received ${emptyKey} with an empty key and ${emptySlug} with an empty slug: titles with no Latin letter or digit. A source's titles are not English, or its reader takes the wrong field. Fix that reader in sources.ts.`,
    );
  }

  // Resolve slug collisions
  const bySlug = new Map<string, Skill[]>();
  for (const s of byKey.values()) {
    const arr = bySlug.get(s.id) ?? [];
    arr.push(s);
    bySlug.set(s.id, arr);
  }
  let slugCollisions = 0;
  // A suffix skips each id that a title already takes ("Modula" -2 meets
  // "Modula-2").
  const taken = new Set(bySlug.keys());
  for (const arr of bySlug.values()) {
    if (arr.length === 1) continue;
    slugCollisions += arr.length - 1;
    let n = 2;
    for (const s of arr.slice(1)) {
      const base = s.id;
      for (;; n++) {
        if (n > arr.length + 1000) {
          throw new Error(
            `list: expected a free -N suffix for "${base}" within ${
              arr.length + 1000
            } tries, received none. A loop bound; check the titles that slug to "${base}".`,
          );
        }
        const suffix = `-${n}`;
        const id = base.slice(0, 80 - suffix.length).replace(/-$/, "") + suffix;
        if (!taken.has(id)) {
          s.id = id;
          taken.add(id);
          break;
        }
      }
    }
  }

  const out = [...byKey.values()];
  // NOTE: A Learning Commons standard that this stage drops (a scaffolding
  // type such as "Component", a long title, a slug overflow) lands on the row
  // of a standard that an alignment (hasStandardAlignment) ties it to: the
  // alignment is expert data that both teach one thing. The walk goes out from
  // the rows one alignment per round, so a state standard reaches a row
  // through its Common Core twin. A step needs a grade that both nodes name,
  // and no framework clash on the row (lcClashes). The ref joins the row; its
  // tags do not, so the row keeps its grades. Alternative: keep the drop. Then
  // 15,745 of 25,371 alignments name a dropped standard and land on no row.
  let attached = 0;
  {
    const itemOf = new Map(lc.items.map((it) => [it.id, it]));
    const PREFIX = "learningcommons:";
    const rowOf = new Map<string, Skill>();
    const nodesOf = new Map<Skill, LcNode[]>();
    for (const s of out) {
      for (const r of s.refs) {
        const it = r.startsWith(PREFIX) && itemOf.get(r.slice(PREFIX.length));
        if (!it) continue;
        rowOf.set(it.id, s);
        (nodesOf.get(s) ?? nodesOf.set(s, []).get(s)!).push(lcNode(it));
      }
    }
    const near = new Map<string, string[]>();
    for (const e of lc.edges) {
      if (e.rel !== "hasStandardAlignment") continue;
      if (!itemOf.has(e.from) || !itemOf.has(e.to)) continue;
      (near.get(e.from) ?? near.set(e.from, []).get(e.from)!).push(e.to);
      (near.get(e.to) ?? near.set(e.to, []).get(e.to)!).push(e.from);
    }
    let frontier = [...rowOf.keys()];
    for (let round = 0; frontier.length; round++) {
      if (round > lc.items.length) {
        throw new Error(
          `list: expected the walk over Learning Commons alignments to end within ${lc.items.length} rounds, received more. Each round places at least one dropped node, so a round that places none must end the walk; check the frontier in stageList.`,
        );
      }
      // Each dropped node, with the row of each placed node it aligns to.
      const via = new Map<string, Skill[]>();
      for (const n of frontier) {
        const a = itemOf.get(n)!;
        for (const m of near.get(n) ?? []) {
          if (rowOf.has(m) || !rejected.has(`${PREFIX}${m}`)) continue;
          const b = itemOf.get(m)!;
          if (!a.grades.some((g) => b.grades.includes(g))) continue;
          (via.get(m) ?? via.set(m, []).get(m)!).push(rowOf.get(n)!);
        }
      }
      frontier = [];
      for (const m of [...via.keys()].sort()) {
        // The row that most of its placed twins sit on; a tie goes to the
        // smaller id.
        const votes = new Map<Skill, number>();
        for (const s of via.get(m)!) votes.set(s, (votes.get(s) ?? 0) + 1);
        const mine = lcNode(itemOf.get(m)!);
        const row = [...votes].sort((x, y) =>
          y[1] - x[1] || (x[0].id < y[0].id ? -1 : 1)
        ).map(([s]) => s).find((s) => !lcClashes([mine], nodesOf.get(s)!));
        if (!row) continue;
        row.refs.push(`${PREFIX}${m}`);
        nodesOf.get(row)!.push(mine);
        rejected.delete(`${PREFIX}${m}`);
        rowOf.set(m, row);
        frontier.push(m);
        attached++;
      }
    }
  }
  console.log(
    `[list] ${attached} dropped Learning Commons standards land on the row of an aligned standard`,
  );
  const lcRows = out.flatMap((s) =>
    s.refs.filter((r) => r.startsWith("learningcommons:")).map((r) => [
      r.slice("learningcommons:".length),
      s.id,
    ])
  );
  const ids = new Set<string>();
  for (const s of out) {
    if (!s.id || ids.has(s.id)) {
      throw new Error(
        `list: expected a unique, non-empty id per skill, received "${s.id}" for "${s.title}". A -N collision suffix met a real id; change the suffix scheme.`,
      );
    }
    ids.add(s.id);
  }
  const perSource = Object.fromEntries(
    [
      "esco",
      "onet",
      "lightcast",
      "opensalt",
      "foundation",
      "learningcommons",
      "digcomp",
      "bncc",
      "csp",
      "oak",
      "skillsengland",
    ]
      .map((
        src,
      ) => [src, out.filter((s) => s.sources.includes(src)).length]),
  );
  for (const [src, n] of Object.entries(perSource)) {
    if (!n) {
      throw new Error(
        `list: expected rows from every source, received 0 from ${src}. Check its files under data/.`,
      );
    }
  }
  if (out.length < 20000) {
    throw new Error(
      `list: expected at least 20000 skills, received ${out.length}. Check the per-source counts above.`,
    );
  }
  // The tags column joins tags with commas: a comma would split a tag.
  for (const s of out) {
    const t = s.tags.find((t) => t.includes(","));
    if (t !== undefined) {
      throw new Error(
        `list: expected tags without a comma, received ${
          JSON.stringify(t)
        } on skill "${s.id}" (sources ${
          s.sources.join(",")
        }). Strip the comma where stageList builds the tag.`,
      );
    }
  }
  const clean = (c: string) =>
    c
      // deno-lint-ignore no-control-regex -- strips C0 controls (tab, newline included) from source text
      .replace(/[\u0000-\u001f\u200b-\u200f\ufeff]/g, "")
      .replace(/\s+/g, " ").trim();
  const titleLens = out.map((s) => s.title.length);
  const stats = {
    total_rows: out.length,
    raw_rows: raw.length,
    dedupe_collisions: collisions,
    empty_key_drops: emptyKey,
    empty_slug_drops: emptySlug,
    slug_collisions: slugCollisions,
    per_source: perSource,
    read_refs: readRefs,
    title_len: {
      p50: pct(titleLens, 0.5),
      p95: pct(titleLens, 0.95),
      max: titleLens.reduce((a, b) => Math.max(a, b), 0),
    },
    empty_description: out.filter((s) => !s.description).length,
  };
  // One write after every check, SKILL_LIST last: it marks the stage done.
  writeTables([
    [LC_IDS, lcRows],
    [LIST_REJECTED, [...rejected]],
    [
      `${BUILD}/1_stats.json`,
      new TextEncoder().encode(JSON.stringify(stats, null, 2)),
    ],
    [
      SKILL_LIST,
      out.map((s) => [
        s.id,
        clean(s.title),
        clean(s.description),
        s.sources.join(","),
        s.tags.join(","),
        s.refs.join(","),
      ]),
    ],
  ]);
  console.log(`[stage 1] stats → ${BUILD}/1_stats.json`);
}

// ---------- stage enrich: Claude translate, judge, summarize, infill, describe ----------

export async function stageEnrich() {
  // First, because stage list throws without these and the rest reads its output.
  await resumableClaude(
    "enrich:bncc",
    BNCC_TRANSLATE_CACHE,
    readBncc().map((r) => ({ id: r.code, text: r.text, subject: r.subject })),
    (t) =>
      `Translate this learning objective from Brazil's national curriculum (subject: ${t.subject}) from Portuguese into plain English. Keep every idea and add none. Output only the translation.\n\nObjective: ${t.text}\n\nEnglish:`,
    {
      // The longest objective is 1,500 characters, about 400 tokens in English.
      numPredict: 700,
      clean: (raw) => {
        const c = raw.replace(/^["“]|["”]$/g, "").trim();
        return isBnccTranslation(c) ? c : "";
      },
    },
  );
  const langTargets: { id: string; sample: string[] }[] = [];
  forEachCspSet((set) => {
    const texts = set.leaves.map(cspText).filter(Boolean);
    if (texts.length) {
      langTargets.push({
        id: set.id,
        // 8 statements of 200 characters name the language.
        sample: texts.slice(0, 8).map((t) => t.slice(0, 200)),
      });
    }
  });
  await resumableClaude(
    "enrich:csp-english",
    CSP_ENGLISH_CACHE,
    langTargets,
    (t) =>
      `These statements come from one set of curriculum standards. Is the set written in English? Answer "no" when the statements are in another language. A statement in English that quotes foreign words, as in a language course, counts as English.\n\n${
        t.sample.map((x) => `- ${x}`).join("\n")
      }`,
    {
      numPredict: 20,
      schema: {
        type: "object",
        properties: { english: { type: "string", enum: ["yes", "no"] } },
        required: ["english"],
        additionalProperties: false,
      },
      parse: (raw) => {
        const e = (JSON.parse(raw) as { english?: unknown })?.english;
        return e === "yes" || e === "no" ? e : "";
      },
    },
  );
  const cspEnglish = loadTsvCache(CSP_ENGLISH_CACHE);
  const foreign: { id: string; text: string }[] = [];
  forEachCspSet((set) => {
    if (cspEnglish.get(set.id) !== "no") return;
    for (const st of set.leaves) {
      const text = cspText(st);
      if (text) foreign.push({ id: String(st.id), text });
    }
  });
  await resumableClaude(
    "enrich:csp-translate",
    CSP_TRANSLATE_CACHE,
    foreign,
    (t) =>
      `Translate this curriculum standard into plain English. Keep every idea and add none. If it is already English, output it unchanged. Output only the translation.\n\nStandard: ${t.text}\n\nEnglish:`,
    {
      // The longest standard is a few thousand characters.
      numPredict: 1500,
      // The schema leaves no room for a preamble: without it, about 1 reply
      // in 100 began "The standard is in French, so here is the translation".
      schema: {
        type: "object",
        properties: { translation: { type: "string" } },
        required: ["translation"],
        additionalProperties: false,
      },
      parse: (raw) => {
        const t = (JSON.parse(raw) as { translation?: unknown })?.translation;
        return typeof t === "string" ? t.replace(/\s+/g, " ").trim() : "";
      },
    },
  );
  const oak = readOak();
  const oakUnit = new Map(oak.units.map((u) => [u.slug, u]));
  const oakCard = (slug: string) => {
    const u = oakUnit.get(slug)!;
    return `${u.title} (Year ${u.year})${
      u.description ? `\n  Description: ${u.description.slice(0, 400)}` : ""
    }`;
  };
  await resumableClaude(
    "enrich:oak-thread",
    OAK_THREAD_CACHE,
    oakThreadPairs(oak.tracks).map((p) => ({ id: `${p.src}>${p.dst}`, ...p })),
    (p) =>
      `Two units of a school curriculum sit in one thread, and unit A is taught before unit B. Decide if A is a prerequisite of B: a learner must master what A teaches before they can learn B. Answer no when the units only share a theme, and a learner could take B first.\n\nUnit A: ${
        oakCard(p.src)
      }\n\nUnit B: ${oakCard(p.dst)}`,
    {
      numPredict: 20,
      // The judge decides which edges are seeds, so it gets the stronger
      // model and thinking; the pairs number under 3,000.
      model: "claude-sonnet-5-5",
      think: true,
      schema: {
        type: "object",
        properties: { prereq: { type: "string", enum: ["yes", "no"] } },
        required: ["prereq"],
        additionalProperties: false,
      },
      parse: (raw) => {
        const v = (JSON.parse(raw) as { prereq?: unknown })?.prereq;
        return v === "yes" || v === "no" ? v : "";
      },
    },
  );
  const SUM_MAX = 120;
  const infillTargets: { id: string; title: string }[] = [];
  const sumTargets: { id: string; title: string }[] = [];
  const onetTargets: { id: string; title: string }[] = [];
  const opensaltTargets: { id: string; title: string }[] = [];
  let opaqueSkipped = 0;
  for (
    const { id, title, description: desc, sources, tags } of readTable(
      SKILL_LIST,
    )
  ) {
    // A title whose slug overflows gets a hex-hashed id: name it shorter.
    if (title.length > SUM_MAX || slugBase(title).length > 80) {
      sumTargets.push({ id, title });
    }
    if (
      sources.includes("lightcast") &&
      (!desc || tags?.includes("desc:placeholder"))
    ) {
      if (title.length <= 3 && !SHORT_TECH_WHITELIST.has(title.toLowerCase())) {
        opaqueSkipped++;
      } else infillTargets.push({ id, title });
    }
    if (sources === "onet" && !desc && title.length < 120) {
      onetTargets.push({ id, title });
    }
    if (
      sources === "opensalt" && !desc && title.length >= 8 &&
      title.length <= 120
    ) {
      opensaltTargets.push({ id, title });
    }
  }
  console.log(
    `[enrich] infill=${infillTargets.length} (opaque=${opaqueSkipped}), summarize=${sumTargets.length}, onet-desc=${onetTargets.length}, opensalt-desc=${opensaltTargets.length}`,
  );

  // Summaries rename skills, so they run before the slow infill (about 28k
  // Lightcast descriptions); stop the stage there and the titles hold.
  await resumableClaude(
    "enrich:summarize",
    SUMMARIZE_CACHE,
    sumTargets,
    (t) =>
      // NOTE: Ask for 50 characters, so a reply that overshoots still fits the
      // 80-character slug. On 28 Nov the 70-character ask got 8 of 12 replies
      // rejected at about 13 tokens each: short in words, long in slug.
      // Alternative: cut an overlong reply at a word boundary. It names the
      // skill by a broken phrase ("Assessing crop nutrition granular").
      `Extract the core skill as a concise 3-6 word noun phrase of at most 50 characters. Extract only concepts present in the input; do not add or assume. Name a list of items by its category. Output only the phrase — no preamble, no quotes, no trailing period. Examples:\n"Use place value understanding to round multi-digit whole numbers." → Rounding multi-digit whole numbers\n"Draw triangles with given conditions." → Drawing triangles with given conditions\n"Overhaul or replace carburetors, blowers, generators, distributors, starters, and pumps." → Overhauling engine components\n\nStandard: ${t.title}\n\nName:`,
    {
      numPredict: 60,
      clean: (raw) => {
        const c = cleanDef(raw);
        return isSummary(c) ? c : "";
      },
    },
  );

  // Without context, the model reads "Protege" as mentorship, not the ontology editor.
  const LIGHTCAST_CONTEXT =
    "You are describing entries in a professional labor-market skills taxonomy (Lightcast). When a name is ambiguous between generic English and a specific technical tool/product/standard, assume the technical interpretation. Do not invent organization names, certifications, or statistics.";

  await resumableClaude(
    "enrich:infill",
    INFILL_CACHE,
    infillTargets,
    (t) =>
      `${LIGHTCAST_CONTEXT}\n\nWrite a single factual sentence (≤100 chars) defining the skill without marketing language, jargon, or elaboration. Do not begin with the skill name. If unclear, output: SKIP\n\nSkill: ${t.title}\n\nDefinition:`,
    // Under 200 tokens, answers stop mid-word. A SKIP caches as SKIP, so a
    // rerun does not ask again; stage list reads it as no description.
    {
      numPredict: 200,
      clean: (raw) => /^\W*skip\W*$/i.test(raw) ? INFILL_SKIP : cleanDef(raw),
    },
  );

  await resumableClaude(
    "enrich:onet-desc",
    ONET_DESC_CACHE,
    onetTargets,
    (t) =>
      `Describe this workplace task in one sentence (<150 chars). Start with the action verb. Do not use "This task involves". No preamble, no quotation marks.\n\nTask: ${t.title}\n\nDescription:`,
    { numPredict: 120 },
  );

  await resumableClaude(
    "enrich:opensalt-desc",
    OPENSALT_DESC_CACHE,
    opensaltTargets,
    (t) =>
      `Describe this K-12 academic standard in one sentence (<150 chars) that a teacher would use to explain what a student learns. Start with a noun or verb. Do not use "Students will". No preamble, no quotation marks.\n\nStandard: ${t.title}\n\nDescription:`,
    { numPredict: 140 },
  );
}

// ---------- stage trees: LCSH + DBpedia SKOS broader chains ----------

// One pass over a SKOS dump. Writes slug → ancestor slugs to outPath, and
// returns the labels of the most-used broader targets as topic candidates.
async function buildTree(
  label: string,
  cmd: string[],
  depth: number,
  junkRe?: RegExp,
): Promise<{ ancestors: Map<string, string[]>; topics: string[] }> {
  console.log(`[trees] ${label}: streaming…`);
  const labels = new Map<string, string>();
  const parents = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  const topicLabels = new Map<string, string>();
  const PREF = "skos/core#prefLabel";
  const BROADER = "skos/core#broader";
  const rxPref =
    /^<([^>]+)>\s+<[^>]+prefLabel>\s+"((?:[^"\\]|\\.)*)"(?:@en)?\s*\.$/;
  const rxBroader = /^<([^>]+)>\s+<[^>]+broader>\s+<([^>]+)>\s*\.$/;
  const rxAnyUri = /^<[^>]+>\s+<[^>]+>\s+<([^>]+)>\s*\.$/;
  const rxAnyLit = /^<([^>]+)>\s+<[^>]+>\s+"((?:[^"\\]|\\.)*)"(?:@en)?\s*\.$/;
  const BADCAT =
    /^(Wikipedia|Lists of|List of|Categories |Redirects|Articles |Stubs|Templates|Commons|Set indices)/i;
  const unquote = (s: string) => s.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  const dump = cmd[cmd.length - 1];
  try {
    Deno.statSync(dump);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
    throw new Error(
      `${dump}: expected a SKOS dump, received no file. Download it from the source listed in claude.md.`,
    );
  }
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  let n = 0;
  for await (
    const line of p.stdout.pipeThrough(new TextDecoderStream()).pipeThrough(
      new TextLineStream(),
    )
  ) {
    n++;
    if (n % 2000000 === 0) {
      console.log(`  ${label}: ${n} lines, ${labels.size} labels`);
    }
    if (line.length < 40 || line[0] === "#") continue;
    if (line.includes(BROADER)) {
      const m = rxAnyUri.exec(line);
      if (m) inDeg.set(m[1], (inDeg.get(m[1]) ?? 0) + 1);
    }
    if (line.includes(PREF)) {
      const m = rxAnyLit.exec(line);
      const lbl = m && unquote(m[2]);
      if (
        m && lbl && lbl.length >= 2 && lbl.length <= 50 && !BADCAT.test(lbl) &&
        lbl.split(/\s+/).length <= 4 && !lbl.includes("(") && !lbl.includes(",")
      ) topicLabels.set(m[1], lbl);
    }
    if (line.length < 50 || line[0] !== "<") continue;
    if (line.includes(PREF)) {
      const m = rxPref.exec(line);
      if (m) {
        const lbl = unquote(m[2]);
        if (lbl.length >= 2 && lbl.length <= 80 && !lbl.includes("--")) {
          labels.set(m[1], lbl);
        }
      }
    } else if (line.includes(BROADER)) {
      const m = rxBroader.exec(line);
      if (m) {
        const arr = parents.get(m[1]) ?? [];
        arr.push(m[2]);
        parents.set(m[1], arr);
      }
    }
  }
  const { code } = await p.status;
  if (code !== 0) {
    throw new Error(
      `${
        cmd.join(" ")
      }: expected exit 0, received ${code} after ${n} lines. The dump is truncated or corrupt; re-download it.`,
    );
  }
  console.log(
    `[trees] ${label}: ${labels.size} labels, ${parents.size} with parents`,
  );
  if (!labels.size || !parents.size) {
    throw new Error(
      `${
        cmd.join(" ")
      }: expected SKOS prefLabel and broader triples, received ${labels.size} labels and ${parents.size} broader links in ${n} lines. Check the dump format; re-download it.`,
    );
  }

  // The 5000 labelled targets with the most broader edges, from the 25000
  // targets with the most. Pick them now and free both maps: DBpedia nears
  // the 4 GB heap limit in the ancestor walk below.
  const PER_SOURCE = 5000;
  const topSet = new Map(
    [...inDeg].sort((a, b) => b[1] - a[1]).slice(0, PER_SOURCE * 5),
  );
  const topics = [...topicLabels].filter(([uri]) => topSet.has(uri))
    .sort((a, b) => topSet.get(b[0])! - topSet.get(a[0])!)
    .slice(0, PER_SOURCE).map(([, lbl]) => lbl);
  inDeg.clear();
  topicLabels.clear();

  const slugToAncestors = new Map<string, string[]>();
  for (const [uri, lbl] of labels) {
    if (junkRe && (junkRe.test(uri) || junkRe.test(lbl))) continue;
    const slug = slugify(lbl);
    if (!slug || slug.length > 80) continue;
    const seen = new Set<string>([uri]);
    const anc: string[] = [];
    let frontier = parents.get(uri) || [];
    for (let d = 0; d < depth && frontier.length; d++) {
      const next: string[] = [];
      for (const p of frontier) {
        if (seen.has(p)) continue;
        seen.add(p);
        if (junkRe && junkRe.test(p)) continue;
        const pLbl = labels.get(p);
        if (pLbl && !(junkRe && junkRe.test(pLbl))) {
          const pSlug = slugify(pLbl);
          if (pSlug && pSlug !== slug && !anc.includes(pSlug)) anc.push(pSlug);
        }
        for (const pp of (parents.get(p) || [])) next.push(pp);
      }
      frontier = next;
    }
    if (anc.length) slugToAncestors.set(slug, anc.slice(0, 6));
  }
  console.log(`[trees] ${label}: ${slugToAncestors.size} slugs`);
  if (!slugToAncestors.size) {
    throw new Error(
      `${
        cmd.join(" ")
      }: expected at least 1 slug with an ancestor, received 0. No labelled concept reaches a labelled broader concept; check the dump format.`,
    );
  }
  return { ancestors: slugToAncestors, topics };
}

export async function stageTrees() {
  const lcsh = await buildTree(
    "lcsh",
    ["gunzip", "-c", "data/lcsh/subjects.skosrdf.nt.gz"],
    4,
  );
  const JUNK =
    /_by_country$|_by_region$|_by_type$|_by_year$|_introduced_in_|_established_in_|_disestablished_in_|_founded_in_|_born_in_|_died_in_|_set_in_|^Category:People_in_|_people$|_in_history$/i;
  const dbp = await buildTree(
    "dbpedia",
    ["bzcat", "data/dbpedia/skos_categories_en.ttl.bz2"],
    3,
    JUNK,
  );
  const seen = new Set<string>();
  const refs = [...lcsh.topics, ...dbp.topics].filter((l) => {
    const k = l.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // Write all three .tmp files, then rename all three: a crash between the
  // renames is the only torn state, and the next run rewrites all three.
  // REVIEW: Rename sequentially. Alternative: a directory swap, which is atomic
  // but adds a build subfolder every reader must know.
  // The DBpedia tree is about 225 MB, near V8's string cap, so each tree
  // streams line by line.
  const enc = new TextEncoder();
  const trees = [
    [`${BUILD}/1j_lcsh_tree.tsv`, lcsh.ancestors],
    [`${BUILD}/1k_dbpedia_tree.tsv`, dbp.ancestors],
  ] as const;
  for (const [path, tree] of trees) {
    const fh = Deno.openSync(`${path}.tmp`, {
      create: true,
      write: true,
      truncate: true,
    });
    for (const [slug, anc] of tree) {
      fh.writeSync(enc.encode(`${slug}\t${anc.join(",")}\n`));
    }
    fh.close();
  }
  Deno.writeTextFileSync(`${TOPIC_REFS}.tmp`, refs.join("\n") + "\n");
  for (const path of [...trees.map(([p]) => p), TOPIC_REFS]) {
    Deno.renameSync(`${path}.tmp`, path);
  }
  console.log(
    `[trees] ${lcsh.ancestors.size} + ${dbp.ancestors.size} slugs, ${refs.length} topic refs → ${BUILD}/1j, 1k, 1l`,
  );
}

// ---------- stage seed-edges ----------

// Each buildsTowards edge runs prereq (source) to dependent (target). The export
// links misconceptions with hinders and symmetric ties with relatesTo; the
// extract holds neither. Aliases fold a skill that stage dedupe merged.
export function lcSeedEdges(
  skillOf: Map<string, string>,
  alias: Map<string, string>,
): {
  edges: { src: string; dst: string; raw: string }[];
  dropped: { from: string; to: string; raw: string; reason: string }[];
} {
  const edges: { src: string; dst: string; raw: string }[] = [];
  const dropped: { from: string; to: string; raw: string; reason: string }[] =
    [];
  for (const e of readLearningCommons().edges) {
    if (e.rel !== "buildsTowards") continue;
    const raw = `${e.from}->${e.to}`;
    const a = skillOf.get(e.from), b = skillOf.get(e.to);
    if (!a || !b) {
      dropped.push({ from: e.from, to: e.to, raw, reason: "no-skill" });
      continue;
    }
    const src = alias.get(a) ?? a, dst = alias.get(b) ?? b;
    if (src === dst) {
      dropped.push({ from: e.from, to: e.to, raw, reason: "self-loop" });
    } else edges.push({ src, dst, raw });
  }
  return { edges, dropped };
}

const DIGCOMP_LEVELS = ["basic", "intermediate", "advanced", "highly-advanced"];

// REVIEW: Within one DigComp competence, each outcome of a level is a seed
// prereq of each outcome of the next level. DigComp orders its levels per
// competence, not per outcome. Alternative: order the levels inside stage
// difficulty only, with no edge. It adds no edge that DigComp never states,
// but it needs an ordering path apart from the seeds.
export function digcompSeedEdges(
  tagged: { id: string; tags: string }[],
): { src: string; dst: string; raw: string }[] {
  const byComp = new Map<string, string[][]>();
  for (const s of tagged) {
    const comps = new Set(
      [...s.tags.matchAll(/(?:^|,)digcomp:competence:([^,]+)/g)].map((m) =>
        m[1]
      ),
    );
    const ks = [...s.tags.matchAll(/(?:^|,)digcomp:level:([^,]+)/g)].map((
      m,
    ) => DIGCOMP_LEVELS.indexOf(m[1]));
    if (!comps.size && !ks.length) continue;
    // Dedupe merges one statement at two levels; it is first learnable at
    // the lower one.
    const k = Math.min(...ks);
    if (comps.size !== 1 || !ks.length || ks.includes(-1)) {
      throw new Error(
        `${TAGGED_DEDUPED.path}: expected a DigComp skill to carry one digcomp:competence:* tag and digcomp:level:* tags of ${
          DIGCOMP_LEVELS.join(", ")
        }, received "${s.tags}" on "${s.id}". Rerun: deno run -A pipeline.ts list`,
      );
    }
    const comp = [...comps][0];
    const levels = byComp.get(comp) ??
      byComp.set(comp, DIGCOMP_LEVELS.map(() => [])).get(comp)!;
    levels[k].push(s.id);
  }
  const edges: { src: string; dst: string; raw: string }[] = [];
  for (const [comp, levels] of byComp) {
    for (let k = 0; k + 1 < levels.length; k++) {
      for (const src of levels[k]) {
        for (const dst of levels[k + 1]) {
          if (src !== dst) {
            edges.push({ src, dst, raw: `${comp}:${src}>${dst}` });
          }
        }
      }
    }
  }
  return edges;
}

// NOTE: A held-out pair whose two ids a training seed also joins, from another
// source or spelling, leaves the held-out set: the eval stays isolated.
// Alternative: drop the seed from training. That changes what the build learns.
export const unseenHeld = <E extends { src: string; dst: string }>(
  held: E[],
  train: E[],
): E[] => {
  const seen = new Set(train.map((e) => `${e.src}\t${e.dst}`));
  return held.filter((e) => !seen.has(`${e.src}\t${e.dst}`));
};

export async function stageSeedEdges() {
  console.log("[seed-edges] collecting…");
  const tagged = readTable(TAGGED_DEDUPED);
  const idx = skillIndex(tagged, loadAliasesCollapsed());
  console.log(`[seed-edges] index: ${idx.idSet.size} ids`);
  type RawPair = {
    rawSrc: string;
    rawDst: string;
    source: string;
    raw: string;
  };
  const rawPairs: RawPair[] = [];
  const perSource: Record<
    string,
    { total: number; resolved: number }
  > = {};
  // AL-CPL labels look like "Basis_(linear_algebra)"; Khan adds "(basic)".
  const normalizeLabel = (lbl: string): string => {
    return lbl
      .replace(/_/g, " ")
      .replace(/\s*\([^)]*\)/g, "") // strip parentheticals
      .replace(/\s+/g, " ")
      .trim();
  };
  const addRaw = (s: string, d: string, src: string, r: string) => {
    s = normalizeLabel(s);
    d = normalizeLabel(d);
    if (!s || !d || s.toLowerCase() === d.toLowerCase()) return;
    rawPairs.push({ rawSrc: s, rawDst: d, source: src, raw: r });
    (perSource[src] ??= { total: 0, resolved: 0 })
      .total++;
  };

  // Khan Academy
  {
    const path = "data/khanacademy/khandata.tsv";
    const rows = readTsv(path);
    const iName = col(rows, "Data Name", path),
      iPre = col(rows, "Prereq(s)", path),
      iCode = col(rows, "Code", path),
      iDisp = col(rows, "Display Name", path);
    const codeToName = new Map<string, string>(),
      nameToDisplay = new Map<string, string>();
    for (const c of rows.slice(1)) {
      if (c[iCode] && c[iName]) {
        codeToName.set(c[iCode].trim(), c[iName].trim());
      }
      if (c[iName] && c[iDisp]) {
        nameToDisplay.set(c[iName].trim(), c[iDisp].trim());
      }
    }
    // An exercise slug that a khan:<slug> tag names resolves to that skill
    // id; resolveConcept matches ids directly.
    const bySlug = new Map<string, string>();
    for (const s of tagged) {
      for (const t of s.tags.split(",")) {
        if (t.startsWith("khan:") && !bySlug.has(t.slice(5))) {
          bySlug.set(t.slice(5), s.id);
        }
      }
    }
    const label = (name: string) =>
      bySlug.get(name) ?? nameToDisplay.get(name) ?? name;
    for (const c of rows.slice(1)) {
      const target = (c[iName] || "").trim();
      const pre = (c[iPre] || "").trim();
      if (!target || !pre || pre === "root") continue;
      for (const p of pre.split(";").map((x) => x.trim()).filter(Boolean)) {
        const pName = codeToName.get(p) || p;
        addRaw(label(pName), label(target), "khan", `${pName}->${target}`);
      }
    }
  }

  const oakDropped: string[] = [];
  // Oak: the thread pairs that Claude judged prereqs. A unit resolves through
  // its oak:<slug>
  // tag. Its prior-knowledge statements are free text: stage snap matches them.
  {
    const bySlug = oakSkillOf(tagged);
    const oak = readOak();
    for (
      const p of oakJudgedPairs(
        oakThreadPairs(oak.tracks),
        loadTsvCache(OAK_THREAD_CACHE),
        new Map(oak.units.map((u) => [u.slug, u.year])),
      )
    ) {
      const src = bySlug.get(p.src), dst = bySlug.get(p.dst);
      const raw = `${p.src}->${p.dst}`;
      // A unit with no skill (stage list dropped it, or a merge hit the tag
      // cap) goes to quarantine as no-skill, like a Learning Commons node.
      if (src && dst) addRaw(src, dst, "oak_thread", raw);
      else {
        oakDropped.push(
          `${p.src}\t${p.dst}\toak_thread\t${raw}\tno-skill\tno-skill`,
        );
        (perSource.oak_thread ??= { total: 0, resolved: 0 }).total++;
      }
    }
  }

  // AL-CPL — per readme: "*.preqs: concept pairs with prerequisite relations.
  // The second concept (2nd column) is a prerequisite of the first concept (1st column)."
  for (const domain of ["data_mining", "geometry", "physics", "precalculus"]) {
    const path = `data/al-cpl/data/${domain}.preqs`;
    for (const line of Deno.readTextFileSync(path).split("\n")) {
      if (!line.trim()) continue;
      const [dependent, prereq, extra] = line.trim().split(",");
      if (!dependent || !prereq || extra !== undefined) {
        throw new Error(
          `${path}: expected "Dependent,Prereq", received "${line}". Re-download it: deno run -A data/download.ts`,
        );
      }
      addRaw(prereq, dependent, `alcpl_${domain}`, line.trim());
    }
  }

  // Metacademy — Wikipedia-mapped CSV
  {
    const rows = readCsv(
      "data/metacademy/Metacademy-prerequisite-pairs-transformed-to-wikipedia.csv",
    );
    for (let i = 1; i < rows.length; i++) {
      const pre = rows[i][0], tgt = rows[i][3];
      if (pre && tgt) addRaw(pre, tgt, "metacademy", `${pre}->${tgt}`);
    }
  }

  // University course prerequisites
  // REVIEW: Keep courses although about 85% of its distinct topics name no
  // skill (7 Nov: 6,275 below the gate, 1,552 edges resolve). The unresolved
  // ones go to quarantine and cost nothing. Alternative: drop the source, as
  // planned when most titles fail. It loses a third of the seed edges.
  const courses = await readCoursePairs();
  for (const p of courses.pairs) addRaw(p.src, p.dst, "courses", p.raw);
  console.log(
    `[seed-edges] courses: ${courses.pairs.length} title pairs from ${courses.timingCounts.before} before-edges (${courses.timingCounts.concurrent} concurrent and ${courses.timingCounts.before_or_concurrent} before_or_concurrent edges skipped), ${courses.dropped.length} dropped`,
  );

  // OpenSALT within-framework grade ordering
  {
    const STOPT = new Set([
      ...STOPWORDS,
      "which",
      "can",
      "will",
      "should",
      "about",
      "each",
      "student",
      "students",
      "their",
      "they",
      "them",
      "are",
      "use",
      "uses",
    ]);
    const sigT = (s: string) =>
      new Set(
        s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) =>
          w.length >= 4 && !STOPT.has(w)
        ),
      );
    let emitted = 0;
    let capDroppedPairs = 0;
    const capDroppedFrameworks = new Set<string>();
    for (const f of readDirSorted("data/opensalt")) {
      if (!f.name.endsWith(".json") || f.name === "index.json") continue;
      const doc: {
        CFItems?: {
          identifier: string;
          humanCodingScheme?: string;
          fullStatement?: string;
          educationLevel?: string[];
        }[];
      } = readJson(`data/opensalt/${f.name}`);
      type Node = { label: string; grade: number; code: string };
      const nodes: Node[] = [];
      for (const it of doc.CFItems || []) {
        if (!it.fullStatement || it.fullStatement.length < 15) continue;
        const grades: number[] = [];
        for (const el of it.educationLevel || []) {
          const v = (el || "").toUpperCase();
          if (v === "KG" || v === "K") grades.push(0);
          else if (v === "PK") grades.push(-1);
          else if (/^\d+$/.test(v)) grades.push(Number(v));
        }
        if (!grades.length) continue;
        const minG = Math.min(...grades);
        if (minG < 0 || minG > 12) continue;
        nodes.push({
          label: it.fullStatement.slice(0, 120),
          grade: minG,
          code: it.humanCodingScheme || "",
        });
      }
      if (nodes.length < 10) continue;
      nodes.sort((a, b) => a.grade - b.grade);
      const sigs = nodes.map((n) => sigT(n.label));
      const PAIR_CAP = 5;
      const perGradePair = new Map<string, number>();
      for (let i = 0; i < nodes.length; i++) {
        const ai = nodes[i];
        const ta = sigs[i];
        if (ta.size < 3) continue;
        for (let j = i + 1; j < nodes.length; j++) {
          const aj = nodes[j];
          if (aj.grade > ai.grade + 3) break;
          if (aj.grade === ai.grade) continue;
          // The cap check sits before the overlap count: a pair counts only
          // after it passes the overlap and Jaccard gates, so a capped grade
          // pair skips the count and nothing else changes.
          const k = `${ai.grade}->${aj.grade}`;
          const c = perGradePair.get(k) ?? 0;
          if (c >= PAIR_CAP) continue;
          const tb = sigs[j];
          let overlap = 0;
          for (const t of ta) if (tb.has(t)) overlap++;
          if (overlap < 3) continue;
          // Jaccard ≥0.80: the same standard at two grades, not a prereq.
          const jaccard = overlap / (ta.size + tb.size - overlap);
          if (jaccard >= 0.80) continue;
          if (emitted > 50000) {
            capDroppedPairs++;
            capDroppedFrameworks.add(f.name);
            continue;
          }
          perGradePair.set(k, c + 1);
          addRaw(
            ai.label,
            aj.label,
            "opensalt_grade",
            `${ai.code || "c"}_g${ai.grade}->${aj.code || "c"}_g${aj.grade}`,
          );
          emitted++;
        }
      }
    }
    console.log(`[seed-edges] opensalt_grade: ${emitted} pairs`);
    if (capDroppedPairs) {
      console.log(
        `[seed-edges] opensalt_grade: 50000 cap dropped ${capDroppedPairs} pairs in ${capDroppedFrameworks.size} frameworks`,
      );
    }
  }

  // Foundation wiring: each hub becomes a prereq of its variants (add-within-5).
  {
    const f = readFoundations();
    const titleOf = new Map(f.foundations.map((fd) => [fd.id, fd.title]));
    let n = 0;
    for (const e of f.seed_edges) {
      const pre = titleOf.get(e.prereq)!;
      if (e.dependent) {
        addRaw(
          pre,
          titleOf.get(e.dependent)!,
          "foundation",
          `${e.prereq}->${e.dependent}`,
        );
        n++;
        continue;
      }
      const re = new RegExp(e.dependent_pattern!);
      const before = n;
      for (const id of idx.idSet) {
        if (id === e.prereq || !re.test(id)) continue;
        // resolveConcept matches ids directly; pass the id slug as the "label".
        addRaw(pre, id, "foundation", `${e.prereq}->${id}`);
        n++;
      }
      if (n === before) {
        throw new Error(
          `${FOUNDATIONS_PATH}: dependent_pattern ${
            JSON.stringify(e.dependent_pattern)
          } for "${e.prereq}" matches no skill id. Fix or delete that seed edge.`,
        );
      }
    }
    console.log(`[seed-edges] foundation wiring: ${n} pairs`);
  }

  console.log(`[seed-edges] collected ${rawPairs.length} raw pairs`);

  // Exact match.
  const labelToId = new Map<string, string | null>();
  const resolveExact = (lbl: string): string | null => {
    if (labelToId.has(lbl)) return labelToId.get(lbl)!;
    const r = resolveConcept(lbl, idx);
    labelToId.set(lbl, r);
    return r;
  };
  const unresolved = new Set<string>();
  for (const p of rawPairs) {
    if (!resolveExact(p.rawSrc)) unresolved.add(p.rawSrc);
    if (!resolveExact(p.rawDst)) unresolved.add(p.rawDst);
  }
  console.log(
    `[seed-edges] pass 1: ${
      labelToId.size - unresolved.size
    }/${labelToId.size} resolved exactly`,
  );

  // Embedding fallback.
  const dropReason = new Map<string, string>();
  if (unresolved.size > 0) {
    const fb = await embeddingFallback([...unresolved], tagged, "seed-edges");
    for (const [lbl, id] of fb.matched) labelToId.set(lbl, id);
    for (const [lbl, why] of fb.dropped) dropReason.set(lbl, why);
  }

  // Emit, and quarantine the unresolved pairs.
  type Edge = {
    src: string;
    dst: string;
    source: string;
    confidence: number;
    holdout: boolean;
    fallback: boolean;
  };
  const edges: Edge[] = [];
  const quarantine: string[] = [
    "rawSrc\trawDst\tsource\traw\tsrc_reason\tdst_reason",
  ];
  const labelReason = (lbl: string): string => {
    if (labelToId.get(lbl)) return "ok";
    if (dropReason.has(lbl)) return dropReason.get(lbl)!;
    return "no-match";
  };
  for (const p of rawPairs) {
    const src = labelToId.get(p.rawSrc);
    const dst = labelToId.get(p.rawDst);
    if (!src || !dst || src === dst) {
      const reason = src === dst && src ? "self-loop" : "unresolved";
      quarantine.push(
        `${p.rawSrc}\t${p.rawDst}\t${p.source}\t${p.raw}\t${
          src ? "ok" : labelReason(p.rawSrc)
        }\t${dst ? "ok" : labelReason(p.rawDst)}${
          reason === "self-loop" ? " (self-loop)" : ""
        }`,
      );
      continue;
    }
    const srcExact = resolveConcept(p.rawSrc, idx) === src;
    const dstExact = resolveConcept(p.rawDst, idx) === dst;
    const fallback = !(srcExact && dstExact);
    edges.push({
      src,
      dst,
      source: p.source,
      confidence: fallback ? 0.85 : 1.0,
      holdout: heldOut(p.source, p.raw),
      fallback,
    });
    perSource[p.source].resolved++;
  }
  // Learning Commons pairs carry skill ids already: no label to resolve.
  {
    const aliases = new Map(
      readTable(ALIASES).map((r) => [r.dropped_id, r.canonical_id]),
    );
    const lc = lcSeedEdges(
      new Map(readTable(LC_IDS).map((r) => [r.node_id, r.skill_id])),
      aliases,
    );
    perSource.learningcommons = {
      total: lc.edges.length + lc.dropped.length,
      resolved: lc.edges.length,
    };
    for (const e of lc.edges) {
      for (const id of [e.src, e.dst]) {
        if (!idx.idSet.has(id)) {
          throw new Error(
            `${LC_IDS.path}: expected skill id "${id}" in ${TAGGED_DEDUPED.path}, received none. Run: deno run -A pipeline.ts list, then every later stage.`,
          );
        }
      }
      edges.push({
        ...e,
        source: "learningcommons",
        confidence: 1,
        holdout: heldOut("learningcommons", e.raw),
        fallback: false,
      });
    }
    for (const d of lc.dropped) {
      quarantine.push(
        `${d.from}\t${d.to}\tlearningcommons\t${d.raw}\t${d.reason}\t${d.reason}`,
      );
    }
  }
  {
    const dig = digcompSeedEdges(tagged);
    perSource.digcomp = { total: dig.length, resolved: dig.length };
    for (const e of dig) {
      edges.push({
        ...e,
        source: "digcomp",
        confidence: 1,
        holdout: heldOut("digcomp", e.raw),
        fallback: false,
      });
    }
  }
  quarantine.push(...oakDropped);
  // Course edges whose code has no sure title carry no label to resolve.
  (perSource.courses ??= { total: 0, resolved: 0 }).total +=
    courses.dropped.length;
  for (const d of courses.dropped) {
    quarantine.push(
      `${d.from}\t${d.to}\tcourses\t${d.raw}\t${d.reason}\t${d.reason}`,
    );
  }
  // NOTE: A held-out pair skips every rule below, and stage seed-edges writes
  // it with holdout 1, so that stage status grades it and readSeeds hides it
  // from every other stage. Alternative: a file of held-out pairs. It adds a
  // build table, and status would resolve the labels again.
  const held = new Map<string, Edge>();
  for (const e of edges.filter((e) => e.holdout)) {
    const k = `${e.src}\t${e.dst}\t${e.source}`;
    const prev = held.get(k);
    if (!prev || (prev.fallback && !e.fallback)) held.set(k, e);
  }
  const seen = new Map<string, Edge>();
  for (const e of edges.filter((e) => !e.holdout)) {
    const k = `${e.src}\t${e.dst}\t${e.source}`;
    const prev = seen.get(k);
    if (!prev || (prev.fallback && !e.fallback)) seen.set(k, e);
  }
  // A source that names both A → B and B → A gives no order, and the pair
  // is a seed cycle. Both go; the floors still count them as resolved.
  const contested = (e: Edge) => seen.has(`${e.dst}\t${e.src}\t${e.source}`);
  const drop = (e: Edge) => {
    quarantine.push(
      `${e.src}\t${e.dst}\t${e.source}\t${e.src}->${e.dst}\tcontested-order\tcontested-order`,
    );
    return false;
  };
  const kept = [...seen.values()].filter((e) => !contested(e) || drop(e));
  // REVIEW: Expert sources outrank course catalogs. A course edge inside a
  // seed cycle drops as contested-order: catalogs closed loops such as
  // linear algebra → … → "Mathematics" → algebra. Alternative: let stage
  // postproc break the cycle by rank. It keeps the cycle in the seeds that
  // stage difficulty reads. One pass suffices: dropping edges only splits
  // a cycle, so no kept course edge enters one.
  // TODO: A course-catalog seed never puts a college requirement before a
  // school concept: academic-writing → drawing, songwriting → music-theory,
  // medical-nutrition-therapy → nutrition, calculus → probability. These are
  // course seeds, not named prereqs: only 18 named edges put a specialisation
  // first. Dropping every course seed is rejected: at CSP scale recall falls
  // 54 → 31 and sanity stays 13/23. 97% of course pairs come from one
  // institution, so a two-institution rule drops nearly all of them.
  //   1. Wait for the CSP prereq run (TODO at stagePrereq): recall decides.
  //   2. The resolver fold (14 Nov) grades 382 LectureBank positives, not 258:
  //      rerun the drop-all-course-seeds comparison on it.
  //   3. Read the 80 course seeds that conflict with an anchor at CSP scale
  //      (seed_anchor_conflicts_by_source in build/4_stats.json), and find a
  //      rule that drops those without the recall loss.
  // stronglyConnected leaves out a node in no cycle, so comp.has guards the
  // comparison.
  const succ = new Map<string, string[]>();
  for (const e of kept) {
    (succ.get(e.src) ?? succ.set(e.src, []).get(e.src)!).push(e.dst);
  }
  const comp = new Map<string, number>();
  stronglyConnected(succ).forEach((c, i) => c.forEach((n) => comp.set(n, i)));
  const uniq = kept.filter((e) =>
    e.source !== "courses" || !comp.has(e.src) ||
    comp.get(e.src) !== comp.get(e.dst) || drop(e)
  );
  Deno.writeTextFileSync(
    `${BUILD}/1e_unresolved.tsv`,
    quarantine.join("\n") + "\n",
  );
  console.log(
    `[seed-edges] quarantine: ${
      quarantine.length - 1
    } pairs dropped, written to build/1e_unresolved.tsv`,
  );
  // REVIEW: Each floor is 90% of the resolved share on the last run that set
  // it, so a lost source stops the stage, and embedding jitter does not.
  // Alternative: a status condition. It lets a quarantined source ship.
  const SEED_FLOORS: Record<string, number> = {
    khan: 0.675,
    alcpl_data_mining: 0.172,
    alcpl_geometry: 0.029,
    alcpl_physics: 0.044,
    alcpl_precalculus: 0.072,
    metacademy: 0.04,
    courses: 0.065,
    opensalt_grade: 0.201,
    foundation: 0.9,
    learningcommons: 0.71,
    // Ids from tags, so every pair resolves.
    digcomp: 0.9,
    // Ids from tags, as for DigComp.
    oak_thread: 0.9,
  };
  const short = Object.entries(perSource).flatMap(([src, s]) => {
    const floor = SEED_FLOORS[src];
    if (floor === undefined) {
      return [`${src}: no floor in SEED_FLOORS (sources.ts)`];
    }
    return s.resolved < floor * s.total
      ? [`${src}: ${s.resolved}/${s.total} resolved, floor ${floor}`]
      : [];
  });
  if (short.length) {
    throw new Error(
      `[seed-edges] expected each source to resolve at or above its floor, received:\n  ${
        short.join("\n  ")
      }\nSource: perSource counts in stage seed-edges. Read the reasons in build/1e_unresolved.tsv for that source. If the drop is intended, lower its floor in SEED_FLOORS.`,
    );
  }
  const heldKept = unseenHeld([...held.values()], uniq);
  writeTable(
    SEEDS,
    [...uniq, ...heldKept].map((e) => [
      e.src,
      e.dst,
      e.source,
      e.confidence.toFixed(2),
      e.holdout ? "1" : "0",
      e.fallback ? "1" : "0",
    ]),
  );
  console.log(
    `[seed-edges] ${uniq.length} edges (${
      uniq.filter((e) => e.fallback).length
    } fallback), ${heldKept.length} held out (${
      held.size - heldKept.length
    } more are training seeds too). Resolved/total: ${
      Object.entries(perSource).map(([src, s]) =>
        `${src} ${s.resolved}/${s.total}`
      ).join(", ")
    }`,
  );
}
