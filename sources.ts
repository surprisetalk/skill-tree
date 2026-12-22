import { DOMParser, type Element } from "@b-fuze/deno-dom";
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  BUILD,
  cleanDef,
  col,
  decodeEntities,
  ESCO_GROUP,
  escoRef,
  heldOut,
  LC_EXTRACT,
  LC_IDS,
  lcClashes,
  type LcNode,
  lcNode,
  LIST_REJECTED,
  loadAliasesCollapsed,
  loadTsvCache,
  onetItem,
  onetTechRef,
  POINTER_TITLE,
  readCsv,
  readJson,
  readLearningCommons,
  readTable,
  readTsv,
  resumableClaude,
  SEEDS,
  SKILL_LIST,
  slugBase,
  slugify,
  spineApart,
  spineKind,
  TAGGED_DEDUPED,
  tagGrades,
  TOPIC_REFS,
  writeTable,
  writeTables,
} from "./lib.ts";

export type Skill = {
  id: string;
  title: string;
  description: string;
  sources: string[];
  tags: string[];
  // The persistent id of each source item the skill holds (REF_SOURCES).
  refs: string[];
};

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

const SUMMARIZE_CACHE = `${BUILD}/1c_summarize.tsv`;
// The prompt asks for 3-6 words. Past 15, the model thinks out loud ("Wait,
// that exceeds 7 words. Shortened version: ...").
// A summary exists to give an id without a hex suffix, so its slug fits 80.
const isSummary = (t: string) =>
  t.split(/\s+/).filter(Boolean).length <= 15 && slugBase(t).length <= 80;
const ONET_DESC_CACHE = `${BUILD}/1d_onet_desc.tsv`;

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

// NOTE: A "Component" is a real sub-standard ("5.NF.B.4.a"), so it is a row.
// Alternative: drop it as scaffolding. Its alignments then land on no row.
const SCAFFOLDING_TYPES = new Set([
  "Grade Level",
  "Course",
  "Topic",
  "Category",
  "Connection",
  "Grade",
  "Grade Band",
  "Dimension",
]);
const SCAFFOLDING_RE =
  /^(\s*)?(grade|kindergarten|pre-?k|elementary|middle school|high school|[0-9]+(st|nd|rd|th)\s+grade|unit\s+\d|chapter\s+\d|section\s+\d|module\s+\d|standard\s+\d|topic\s+\d|strand|domain)\b/i;
const SCAFFOLDING_SIMPLE_RE =
  /^(?:(?:Unit|Lesson|Chapter|Benchmark|Standard)\s+[\d.]*|with\s+(?:prompting|guidance|support)\b|by\s+(?:date|the\s+end\s+of)\b)/i;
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
// Some leads have no comma: "With modeling and support break words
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
// components (*Body composition …)" with a footnote mark. A star that
// still leads once emphasis pairs are gone is one of those.
const unmark = (t: string) =>
  t.replace(/^\*\s+/, "").replace(
    /[,*_]/.test(t) ? SCAFFOLD_LEAD : SCAFFOLD_LEAD_BARE,
    "",
  ).replace(EMPHASIS, "$1$2").replace(/^\*+\s*/, "")
    // The last emphasis can close after a space, or never: "*For example, 5. *".
    .replace(/(\s)\*([A-Za-z][^*]*?)\s*\*?\s*$/, "$1$2");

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
// The title of a statement, or the reason that it names no skill; typed means
// the source gave a type.
function cleanStandard(
  stmt: string,
  typed: boolean,
): { title: string } | { reason: "scaffolding-pattern" | "pure-verb" } {
  const scaffold = { reason: "scaffolding-pattern" } as const;
  const CODE_RE = /^[A-Z0-9\u2013\u2014–-][\w.\u2013\u2014–-]*$/;
  // Some statements repeat their code as the lead: "TEI2.J.10.f: identify ...".
  let title = unmark(
    stmt.replace(/^[•▪►■◆]\s*/, "").replace(/^\d+\.\s+/, "").replace(
      /^[A-Z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+:\s+/,
      "",
    ),
  );
  title = stripStudentPrefix(title);
  title = title.replace(
    // Repeated: "I can I can examine ...".
    /^((I can,?|Can|Could|Should|How to|What is|Why does)\s+)+/i,
    "",
  );
  if (title && title[0] === title[0].toLowerCase()) {
    title = title[0].toUpperCase() + title.slice(1);
  }
  title = title.replace(
    /^(Benchmark|Standard|Indicator)\s+[\d.]+\s*:\s*/i,
    "",
  ).trim();
  title = truncTitle(title, 300);
  if (title.length <= 2 || (title.length <= 20 && CODE_RE.test(title))) {
    return scaffold;
  }
  if (SCAFFOLDING_SIMPLE_RE.test(title) || POINTER_TITLE.test(title)) {
    return scaffold;
  }
  if (
    /^(Essential|Proficient|Advanced|Intermediate|Beginning|Emerging|Developing|Extending|Exceeding|Level)\s+[IVX0-9]+/i
      .test(title) && title.length < 30
  ) {
    return scaffold;
  }
  if (/^You\s+[a-z]/i.test(title) && title.length > 20) {
    return scaffold;
  }
  // A bare acronym ("WCAG", "IoT") is a label, not a standard.
  if (!/\s/.test(title) && title.length < 30) {
    return scaffold;
  }
  if (SCAFFOLDING_RE.test(title) && title.length < 50 && !typed) {
    return scaffold;
  }
  if (
    /^(understand|recognize|demonstrate|apply|identify|know|explain|describe)\s+(the|how|that|what|why|when|where|a|an)\s/i
      .test(title) &&
    title.length < 60 && !typed
  ) {
    return { reason: "pure-verb" };
  }
  return { title };
}

// Stage finalize shows a code:* tag as a display title, so a sub-item label
// like "a" must not become one.
const codeTag = (raw: string): string | null => {
  const code = raw.trim();
  return code.length >= 4 && (/[A-Z]/.test(code) || /\./.test(code))
    ? `code:${code}`
    : null;
};

export function stageList() {
  const foundations = readFoundations();
  console.log("[list] reading sources…");
  const summarize = loadTsvCache(SUMMARIZE_CACHE);
  const onetDesc = loadTsvCache(ONET_DESC_CACHE);
  console.log(
    `[list] caches: summarize=${summarize.size} onet_desc=${onetDesc.size}`,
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
    "The O*NET files come from two releases; restore them all: jj restore data/onet";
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
          }. Restore it: jj restore data/onet`,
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
      const desc = rows[i][iCat]?.trim();
      if (!ex || !desc) {
        throw new Error(
          `${path}:${
            i + 1
          }: expected an example and a commodity title, received ${
            JSON.stringify([ex, desc])
          }. Restore it: jj restore data/onet`,
        );
      }
      const key = ex.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, { orig: ex, desc });
      }
    }
    for (const [key, { orig, desc }] of seen) {
      raw.push({
        id: "",
        title: orig,
        description: `${orig} — ${desc}`,
        sources: ["onet"],
        tags: ["onet:tech", `onet:tech:${slugify(desc)}`],
        refs: [onetTechRef(key)],
      });
    }
    console.log(`  onet tech: ${seen.size}`);
  }

  // Standards split hub concepts (addition, fractions, loops) into many grade
  // variants and emit no hub, so data/_foundations.json supplies them.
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

  // Learning Commons: learning components and the standards of current
  // frameworks. One skill per distinct statement; its refs hold every node id.
  const lc = readLearningCommons();
  const lcItemOf = new Map(lc.items.map((it) => [it.id, it]));
  {
    const gradeTags = (grades: string[]) => grades.map((g) => `grade:${g}`);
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
    let nStd = 0;
    for (const it of lc.items) {
      const refs = [`learningcommons:${it.id}`];
      if (it.type && SCAFFOLDING_TYPES.has(it.type)) {
        reject(refs, "scaffolding-type");
        continue;
      }
      const text = htmlText(it.text, `${LC_EXTRACT} item ${it.id}`).trim();
      // "(Begins in grade 3.)" and "(Not applicable to literature)" are notes.
      const cleaned = /^\*?\([^)]*\)\*?$/.test(text)
        ? { reason: "scaffolding-pattern" }
        : cleanStandard(text, Boolean(it.type));
      if ("reason" in cleaned) {
        reject(refs, cleaned.reason);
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
        description: "",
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
      `  learningcommons: ${lc.components.length} components, ${nStd} standards from ${lc.items.length} items`,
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
    const decode = !s.sources.includes("learningcommons");
    s.title = normalizeText(s.title, decode);
    s.description = normalizeText(s.description, decode);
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

  // Apply summarize + onet-desc caches
  let summarized = 0, onetEnriched = 0;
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
  }
  console.log(
    `[list] applied ${summarized} summaries, ${onetEnriched} onet descs`,
  );

  // Long-title drop: anything that would overflow an 80-char slug and
  // require a hex-suffix hash is a compliance statement, not a skill.
  // NOTE: A standard with an alignment keeps its row at any length, as a
  // coherence standard does, and stage enrich then summarizes its title.
  // Alternative: summarize every long title. About 100,000 statements would
  // each pay for a prompt and a row.
  const aligned = new Set(
    lc.edges.filter((e) => e.rel === "hasStandardAlignment").flatMap((e) => [
      `learningcommons:${e.from}`,
      `learningcommons:${e.to}`,
    ]),
  );
  let longTitleDropped = 0, slugOverflowDropped = 0;
  const survivors: Skill[] = [];
  for (const s of raw) {
    const fromStandard = s.tags.includes("learningcommons:standard");
    const fromOnetTask = s.tags.some((t) => t === "onet:task");
    const wc = s.title.split(/\s+/).filter(Boolean).length;
    const exempt = s.tags.includes("learningcommons:coherence") ||
      s.refs.some((r) => aligned.has(r));
    if (
      (fromStandard || fromOnetTask) && !exempt &&
      (wc > 12 || s.title.length > 100)
    ) {
      reject(s.refs, "long-title");
      longTitleDropped++;
      continue;
    }
    if (fromStandard && !exempt) {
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
    // source statement.
    // NOTE: The grade guard applies only to rows whose source statements
    // differ: a summary, case, or parenthesis collision ("within 20", grade
    // 1, and "within 100", grade 2). One statement repeated per grade is one
    // skill, as in the Learning Commons text merge. Two graded rows merge
    // when they share a grade (grades 3-5 and 4-6). Alternative: the guard on
    // every merge. It split 56,478 rows, most of them one statement, often
    // with one code, across grades.
    const apart = (e: Skill) => {
      const at = gradesOf(e.tags);
      return spineApart(spineKind(e), spineKind(s)) || onetItem(e.refs) ||
        onetItem(s.refs) || lcClashes(keyNodes.get(e)!, nodes) ||
        (at.length > 0 && grades.length > 0 &&
          !at.some((g) => grades.includes(g)) &&
          !keyStatements.get(e)!.has(statement));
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
  // A suffix skips each id that a title already takes ("Modula" -2 meets
  // "Modula-2").
  const taken = new Set(bySlug.keys());
  for (const arr of bySlug.values()) {
    if (arr.length === 1) continue;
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
  // type such as "Topic", a long title, a slug overflow) lands on the row
  // of a standard that an alignment (hasStandardAlignment) ties it to: the
  // alignment is expert data that both teach one thing. The walk goes out from
  // the rows one alignment per round, so a state standard reaches a row
  // through its Common Core twin. A step needs a grade that both nodes name,
  // and no framework clash on the row (lcClashes). The ref joins the row; its
  // tags do not, so the row keeps its grades. Alternative: keep the drop. Then
  // 15,745 of 25,371 alignments name a dropped standard and land on no row.
  let attached = 0;
  {
    const PREFIX = "learningcommons:";
    const rowOf = new Map<string, Skill>();
    const nodesOf = new Map<Skill, LcNode[]>();
    for (const s of out) {
      for (const r of s.refs) {
        const it = r.startsWith(PREFIX) && lcItemOf.get(r.slice(PREFIX.length));
        if (!it) continue;
        rowOf.set(it.id, s);
        (nodesOf.get(s) ?? nodesOf.set(s, []).get(s)!).push(lcNode(it));
      }
    }
    const near = new Map<string, string[]>();
    for (const e of lc.edges) {
      if (e.rel !== "hasStandardAlignment") continue;
      if (!lcItemOf.has(e.from) || !lcItemOf.has(e.to)) continue;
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
        const a = lcItemOf.get(n)!;
        for (const m of near.get(n) ?? []) {
          if (rowOf.has(m) || !rejected.has(`${PREFIX}${m}`)) continue;
          const b = lcItemOf.get(m)!;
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
        const mine = lcNode(lcItemOf.get(m)!);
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
  const perSource = Object.fromEntries(
    [
      "esco",
      "onet",
      "foundation",
      "learningcommons",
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
  const stats = {
    raw_rows: raw.length,
    dedupe_collisions: collisions,
    empty_key_drops: emptyKey,
    empty_slug_drops: emptySlug,
    per_source: perSource,
    read_refs: readRefs,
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

// ---------- stage enrich: Claude summarize, describe ----------

export async function stageEnrich() {
  const SUM_MAX = 120;
  const sumTargets: { id: string; title: string }[] = [];
  const onetTargets: { id: string; title: string }[] = [];
  for (
    const { id, title, description: desc, sources } of readTable(
      SKILL_LIST,
    )
  ) {
    // A title whose slug overflows gets a hex-hashed id: name it shorter.
    if (title.length > SUM_MAX || slugBase(title).length > 80) {
      sumTargets.push({ id, title });
    }
    if (sources === "onet" && !desc && title.length < 120) {
      onetTargets.push({ id, title });
    }
  }
  console.log(
    `[enrich] summarize=${sumTargets.length}, onet-desc=${onetTargets.length}`,
  );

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

  await resumableClaude(
    "enrich:onet-desc",
    ONET_DESC_CACHE,
    onetTargets,
    (t) =>
      `Describe this workplace task in one sentence (<150 chars). Start with the action verb. Do not use "This task involves". No preamble, no quotation marks.\n\nTask: ${t.title}\n\nDescription:`,
    { numPredict: 120 },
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
      `${dump}: expected a SKOS dump, received no file. Restore it: jj restore ${dump}`,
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
      }: expected exit 0, received ${code} after ${n} lines. The dump is truncated or corrupt: jj restore ${dump}`,
    );
  }
  console.log(
    `[trees] ${label}: ${labels.size} labels, ${parents.size} with parents`,
  );
  if (!labels.size || !parents.size) {
    throw new Error(
      `${
        cmd.join(" ")
      }: expected SKOS prefLabel and broader triples, received ${labels.size} labels and ${parents.size} broader links in ${n} lines. Check the dump format, or restore it: jj restore ${dump}`,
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

export function stageSeedEdges() {
  const ids = new Set(readTable(TAGGED_DEDUPED).map((r) => r.id));
  const alias = loadAliasesCollapsed();
  type Edge = { src: string; dst: string; source: string; holdout: boolean };
  const edges: Edge[] = [];
  const quarantine = [["src", "dst", "source", "raw", "reason"]];

  // Foundation wiring: each hub becomes a prereq of its variants (add-within-5).
  const rowOf = (id: string) => {
    const row = alias.get(id) ?? id;
    if (!ids.has(row)) {
      throw new Error(
        `${FOUNDATIONS_PATH}: expected each end of seed_edges on a row of ${TAGGED_DEDUPED.path}, received "${id}" with none. Fix that record, or run: deno run -A pipeline.ts list, then every later stage.`,
      );
    }
    return row;
  };
  for (const e of readFoundations().seed_edges) {
    const re = new RegExp(e.dependent_pattern ?? "");
    const deps = e.dependent
      ? [e.dependent]
      : [...ids].filter((id) => id !== e.prereq && re.test(id));
    if (!deps.length) {
      throw new Error(
        `${FOUNDATIONS_PATH}: dependent_pattern ${
          JSON.stringify(e.dependent_pattern)
        } for "${e.prereq}" matches no skill id. Fix or delete that seed edge.`,
      );
    }
    for (const dep of deps) {
      const src = rowOf(e.prereq), dst = rowOf(dep);
      if (src === dst) {
        quarantine.push([
          src,
          dst,
          "foundation",
          `${e.prereq}->${dep}`,
          "self-loop",
        ]);
      } else edges.push({ src, dst, source: "foundation", holdout: false });
    }
  }
  const nFoundation = edges.length;

  // Each buildsTowards edge runs prereq (source) to dependent (target). The export
  // links misconceptions with hinders and symmetric ties with relatesTo; the
  // extract holds neither. Aliases fold a skill that stage dedupe merged.
  const skillOf = new Map(
    readTable(LC_IDS).map((r) => [r.node_id, r.skill_id]),
  );
  const builds = readLearningCommons().edges.filter((e) =>
    e.rel === "buildsTowards"
  );
  for (const { from, to } of builds) {
    const raw = `${from}->${to}`;
    const a = skillOf.get(from), b = skillOf.get(to);
    if (!a || !b) {
      quarantine.push([from, to, "learningcommons", raw, "no-skill"]);
      continue;
    }
    const src = alias.get(a) ?? a, dst = alias.get(b) ?? b;
    if (src === dst) {
      quarantine.push([from, to, "learningcommons", raw, "self-loop"]);
      continue;
    }
    for (const id of [src, dst]) {
      if (!ids.has(id)) {
        throw new Error(
          `${LC_IDS.path}: expected skill id "${id}" in ${TAGGED_DEDUPED.path}, received none. Run: deno run -A pipeline.ts list, then every later stage.`,
        );
      }
    }
    edges.push({ src, dst, source: "learningcommons", holdout: heldOut(raw) });
  }
  // REVIEW: The floor is 90% of the resolved share on the last run that set
  // it, so a lost source stops the stage. Alternative: a status condition. It
  // lets a quarantined source ship.
  const LC_FLOOR = 0.71;
  const nLc = edges.length - nFoundation;
  if (nLc < LC_FLOOR * builds.length) {
    throw new Error(
      `[seed-edges] expected at least ${LC_FLOOR} of the Learning Commons buildsTowards pairs on two rows, received ${nLc} of ${builds.length}. Source: ${LC_IDS.path}. If the drop is intended, lower LC_FLOOR in stageSeedEdges.`,
    );
  }
  // NOTE: A held-out pair skips every rule below, and stage seed-edges writes
  // it with holdout 1, so that stage status grades it and readSeeds hides it
  // from every other stage. Alternative: a file of held-out pairs. It adds a
  // build table, and status would resolve the labels again.
  const key = (e: Edge) => `${e.src}\t${e.dst}\t${e.source}`;
  const held = new Map(edges.filter((e) => e.holdout).map((e) => [key(e), e]));
  const seen = new Map(edges.filter((e) => !e.holdout).map((e) => [key(e), e]));
  // A source that names both A → B and B → A gives no order, and the pair
  // is a seed cycle. Both go; the floors still count them as resolved.
  const contested = (e: Edge) => seen.has(`${e.dst}\t${e.src}\t${e.source}`);
  const drop = (e: Edge) => {
    quarantine.push([
      e.src,
      e.dst,
      e.source,
      `${e.src}->${e.dst}`,
      "contested-order",
    ]);
    return false;
  };
  const uniq = [...seen.values()].filter((e) => !contested(e) || drop(e));
  Deno.writeTextFileSync(
    `${BUILD}/1e_unresolved.tsv`,
    quarantine.map((r) => r.join("\t") + "\n").join(""),
  );
  console.log(
    `[seed-edges] quarantine: ${
      quarantine.length - 1
    } pairs dropped, written to build/1e_unresolved.tsv`,
  );
  const heldKept = unseenHeld([...held.values()], uniq);
  writeTable(
    SEEDS,
    [...uniq, ...heldKept].map((e) => [
      e.src,
      e.dst,
      e.source,
      e.holdout ? "1" : "0",
    ]),
  );
  console.log(
    `[seed-edges] ${uniq.length} edges, ${heldKept.length} held out (${
      held.size - heldKept.length
    } more are training seeds too). Pairs on two rows: foundation ${nFoundation}, learningcommons ${nLc}/${builds.length}`,
  );
}
