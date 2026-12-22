import {
  ALIASES,
  BUILD,
  CACHE_PATH,
  col,
  DEDUPE_REJECTED,
  DIFFICULTY,
  dot,
  EMBED_DIM,
  embedBatch,
  ESCO_GROUP,
  escoRef,
  headForms,
  holdsHead,
  IDS,
  isJunkTopic,
  ivfIndex,
  ivfTop,
  type JudgeAnswer,
  lcClashes,
  type LcNode,
  lcNode,
  loadTsvCache,
  need,
  normalize,
  normalizedEmbeddingsForSkills,
  ONET_LINKS,
  ONET_MAP,
  onetItem,
  type OnetLink,
  onetTechRef,
  prune,
  pushTop,
  readCrosswalk,
  readCsv,
  readLearningCommons,
  readTable,
  readTree,
  readTsv,
  REFUSED,
  rerun,
  resumableClaude,
  sigTokens,
  SKILL_LIST,
  slugify,
  spineApart,
  spineKind,
  STOPWORDS,
  Tagged,
  TAGGED_DEDUPED,
  TAGGED_RAW,
  tagGrades,
  tokenSig,
  type Top,
  TOPIC_REFS,
  wordForms,
  words,
  wordSet,
  writeTable,
  writeTables,
} from "./lib.ts";

// ---------- stage embed ----------

const tagHint = (tags: string, n: number) =>
  tags.split(",").filter(Boolean).join(" ").slice(0, n);

export async function stageEmbed() {
  const skills = readTable(SKILL_LIST).map((
    { id, title, description, tags },
  ) => {
    // nomic-embed-text returns a constant-ish vector for short inputs (confirmed via Ollama API).
    // Pad short content with the tag breadcrumb so the pooling has enough tokens to differentiate.
    const base = description ? `${title}\n${description}` : title;
    let content = base;
    if (base.length < 40) {
      const hint = tagHint(tags, 300);
      content = hint
        ? `${base}. ${hint}`
        : `${base}. Skill: ${title}. ${title}.`;
    }
    return { id, title, description, tags, content };
  });
  console.log(`[embed] ${skills.length} skills`);

  const t0 = performance.now();
  const vecs = await embedBatch(skills.map((s) => s.content), "embed");

  const bin = new Float32Array(skills.length * EMBED_DIM);
  let nans = 0;
  for (let i = 0; i < skills.length; i++) {
    const v = vecs[i];
    for (let j = 0; j < EMBED_DIM; j++) if (!Number.isFinite(v[j])) nans++;
    bin.set(v, i * EMBED_DIM);
  }
  if (nans > 0) {
    throw new Error(
      `embed: expected finite vectors, received ${nans} NaN/Inf values. Delete ${CACHE_PATH} and rerun: deno run -A pipeline.ts embed`,
    );
  }

  // nomic-embed-text collapses short inputs to near-identical vectors.
  // NOTE: Throw. Alternative: embed each colliding skill again with longer
  // padding, and list what still collides in a table. It costs about 60 lines
  // for a case that no live source hits.
  const bucket = new Map<string, string[]>();
  skills.forEach((s, i) => {
    const sig = [...vecs[i].subarray(0, 16)].map((x) => x.toFixed(3)).join();
    (bucket.get(sig) ?? bucket.set(sig, []).get(sig)!).push(s.id);
  });
  const collided = [...bucket.values()].filter((ids) => ids.length > 5);
  if (collided.length) {
    throw new Error(
      `embed: expected at most 5 skills per vector, received ${collided.length} groups of more, the first of ${
        collided[0].length
      }: ${
        collided[0].slice(0, 10).join(", ")
      }. Source: ${SKILL_LIST.path}. Fix: lengthen the padding of short texts in stageEmbed (graph.ts), then rerun: deno run -A pipeline.ts embed`,
    );
  }

  writeTables([
    [`${BUILD}/2_embeddings.bin`, new Uint8Array(bin.buffer)],
    [IDS, skills.map((s) => [s.id])],
  ]);
  console.log(
    `[embed] ${skills.length} vectors in ${
      ((performance.now() - t0) / 1000).toFixed(0)
    }s`,
  );
}

// ---------- stage tag ----------

// Drop geographic/temporal/biographical categories — they provide zero signal for skills
// and cause false positives like polyline → "railway-lines-in-europe".
const TOPIC_BADCAT2 =
  /(\b(in|of|from|by|for)\b\s+(Europe|Asia|Africa|America|Oceania|Antarctica|England|France|Germany|China|Japan|India|Russia|USSR|USA|Britain|Scotland|Ireland|Italy|Spain|Canada|Australia|Mexico|Brazil|Argentina|Iran|Iraq|Egypt|Turkey|Greece))|(\bcentury|centuries|\bdecade|\b\d{4}s\b|\b\d{3,4}\s*(BC|AD|BCE|CE)\b)|(\bpeople\b|\bbiography|\bbiographies|\bdeaths\b|\bbirths\b|\bmarriage|\bfamily\b)|(\bdisasters|\bincidents|\baccidents|\bwars\b|\bbattles|\belections)|^(19|20)\d{2}s?\b|^\d{1,2}(st|nd|rd|th)\s*(century|millennium)/i;

function parseEscoSkillTopics(): Map<string, string[]> {
  const path = "data/esco/broaderRelationsSkillPillar_en.csv";
  const rows = readCsv(path);
  const iC = col(rows, "conceptLabel", path),
    iCu = col(rows, "conceptUri", path),
    iB = col(rows, "broaderLabel", path),
    iBu = col(rows, "broaderUri", path);
  const label = new Map<string, string>(),
    parents = new Map<string, string[]>();
  for (let i = 1; i < rows.length; i++) {
    const cU = rows[i][iCu],
      cL = rows[i][iC],
      pU = rows[i][iBu],
      pL = rows[i][iB];
    if (cU && cL) label.set(cU, cL);
    if (pU && pL) label.set(pU, pL);
    if (cU && pU) {
      const arr = parents.get(cU) ?? [];
      arr.push(pU);
      parents.set(cU, arr);
    }
  }
  const GENERIC = new Set([
    "knowledge",
    "skill",
    "generic programmes and qualifications",
  ]);
  const out = new Map<string, string[]>();
  for (const [uri, lbl] of label) {
    const topics: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined = uri;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const ps = parents.get(cursor);
      if (!ps || !ps.length) break;
      for (const p of ps) {
        const pl = label.get(p);
        if (pl && !GENERIC.has(pl.toLowerCase()) && topics.indexOf(pl) < 0) {
          topics.push(pl);
        }
      }
      cursor = ps[0];
    }
    if (topics.length) out.set(slugify(lbl), topics);
  }
  return out;
}

// O*NET element id → element name.
function onetElementNames(): Map<string, string> {
  const path = "data/onet/Content Model Reference.txt";
  const rows = readTsv(path);
  const iE = col(rows, "Element ID", path),
    iN = col(rows, "Element Name", path);
  return new Map(rows.slice(1).map((r) => [r[iE], r[iN]]));
}

function parseOnetSkillOccupations(): Map<string, string[]> {
  const occTitles = new Map<string, string>();
  {
    const path = "data/onet/Occupation Data.txt";
    const rows = readTsv(path);
    const iC = col(rows, "O*NET-SOC Code", path), iT = col(rows, "Title", path);
    for (const r of rows.slice(1)) {
      if (r[iC] && r[iT]) occTitles.set(r[iC], r[iT]);
    }
  }
  const cmr = onetElementNames();
  const bySkill = new Map<string, Map<string, number>>();
  for (const fname of ["Skills.txt", "Knowledge.txt", "Abilities.txt"]) {
    const path = `data/onet/${fname}`;
    const rows = readTsv(path);
    const iS = col(rows, "O*NET-SOC Code", path),
      iE = col(rows, "Element ID", path),
      iSc = col(rows, "Scale ID", path),
      iV = col(rows, "Data Value", path);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][iSc] !== "IM") continue;
      const name = cmr.get(rows[i][iE]);
      const occ = occTitles.get(rows[i][iS]);
      const v = Number(rows[i][iV]);
      if (!name || !occ || !Number.isFinite(v)) {
        throw new Error(
          `${path}:${
            i + 1
          }: expected an Element ID of Content Model Reference.txt, a code of Occupation Data.txt, and a numeric Data Value, received "${
            rows[i][iE]
          }", "${rows[i][iS]}", "${
            rows[i][iV]
          }". The O*NET files come from two releases: jj restore data/onet`,
        );
      }
      const key = slugify(name);
      let m = bySkill.get(key);
      if (!m) {
        m = new Map();
        bySkill.set(key, m);
      }
      m.set(occ, Math.max(m.get(occ) ?? 0, v));
    }
  }
  const out = new Map<string, string[]>();
  for (const [key, m] of bySkill) {
    out.set(
      key,
      [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k),
    );
  }
  return out;
}

function parseEscoSkillOccupations(): Map<string, string[]> {
  const path = "data/esco/occupationSkillRelations_en.csv";
  const rows = readCsv(path);
  const iO = col(rows, "occupationLabel", path),
    iS = col(rows, "skillLabel", path),
    iT = col(rows, "relationType", path);
  const m = new Map<string, Set<string>>();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][iT] !== "essential") continue;
    const slug = slugify(rows[i][iS] || "");
    const occ = rows[i][iO];
    if (!slug || !occ) continue;
    let s = m.get(slug);
    if (!s) {
      s = new Set();
      m.set(slug, s);
    }
    s.add(occ);
  }
  const out = new Map<string, string[]>();
  for (const [k, v] of m) out.set(k, [...v]);
  return out;
}

export async function stageTag() {
  const skills = readTable(SKILL_LIST);
  const skillVecs = normalizedEmbeddingsForSkills(skills.map((s) => s.id));

  const allRefs = Deno.readTextFileSync(need(TOPIC_REFS)).split("\n")
    .filter((l) => l.length);
  const topicRefs = allRefs.filter((t) => !TOPIC_BADCAT2.test(t));
  console.log(
    `[tag] dropped ${
      allRefs.length - topicRefs.length
    }/${allRefs.length} topic refs (geographic/temporal)`,
  );
  const topicVecs = await embedBatch(
    topicRefs,
    "tag:topic",
  );

  const packNorm = (vecs: Float32Array[], refs: string[]) => {
    const buf = new Float32Array(vecs.length * EMBED_DIM);
    for (let i = 0; i < vecs.length; i++) {
      buf.set(normalize(vecs[i], `ref "${refs[i]}"`), i * EMBED_DIM);
    }
    return buf;
  };
  const topicMat = packNorm(topicVecs, topicRefs);

  const TOPIC_K = 3;
  const TOPIC_TH = 0.62;
  const IDF_MAX = 0.015;

  const TAG_STOP = new Set([
    ...STOPWORDS,
    "are",
    "these",
    "those",
    "their",
    "its",
    "into",
    "such",
    "than",
    "then",
    "also",
    "over",
    "under",
    "about",
    "above",
    "below",
    "between",
    "through",
    "during",
    "after",
    "before",
    "because",
    "while",
    "other",
    "which",
    "where",
    "when",
    "what",
    "each",
    "both",
    "some",
    "most",
    "many",
    "much",
    "more",
    "less",
    "only",
    "very",
    "just",
    "can",
    "should",
    "would",
    "could",
    "may",
    "might",
    "will",
    "shall",
    "does",
    "did",
    "done",
    "has",
    "have",
    "had",
  ]);
  const tokenize = (s: string): Set<string> => {
    const out = new Set<string>();
    for (const w of words(s)) {
      if (w.length < 4 || TAG_STOP.has(w)) continue;
      for (const form of wordForms(w)) out.add(form);
    }
    return out;
  };
  const skillToks = skills.map((s) => tokenize(`${s.title} ${s.description}`));
  const skillWords = skills.map((s) => wordSet(`${s.title} ${s.description}`));
  // Build a corpus-frequency table so "common" words (line, data, system, device…) don't
  // satisfy the lexical guard on their own.
  const docFreq = new Map<string, number>();
  for (const toks of skillToks) {
    for (const t of toks) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
  }
  const COMMON_CUTOFF = Math.max(500, Math.floor(skills.length * 0.01));
  const commonWord = (t: string): boolean =>
    (docFreq.get(t) ?? 0) > COMMON_CUTOFF;

  const oversamplePass = (
    refMat: Float32Array,
    refs: string[],
    keep: number,
    th: number,
  ) => {
    const out: Top[] = new Array(skills.length);
    const refHits = new Int32Array(refs.length);
    const refToks = refs.map(tokenize);
    const heads = refs.map(headForms);
    // REVIEW: An inverted index from token to refs finds the refs that share a
    // token with a skill, so the loop no longer tests every ref. Alternative:
    // the all-pairs Set lookups. They cost skills × refs lookups.
    const tokToRefs = new Map<string, number[]>();
    for (let r = 0; r < refs.length; r++) {
      for (const t of refToks[r]) {
        const rs = tokToRefs.get(t);
        if (rs) rs.push(r);
        else tokToRefs.set(t, [r]);
      }
    }
    const hits = new Int32Array(refs.length);
    const rareHit = new Uint8Array(refs.length);
    for (let i = 0; i < skills.length; i++) {
      const sOff = i * EMBED_DIM;
      const touched: number[] = [];
      for (const t of skillToks[i]) {
        const rs = tokToRefs.get(t);
        if (!rs) continue;
        const rare = !commonWord(t);
        for (const r of rs) {
          if (hits[r]++ === 0) touched.push(r);
          if (rare) rareHit[r] = 1;
        }
      }
      // Ascending r keeps the order of the all-pairs scan, so score ties
      // resolve the same way.
      touched.sort((a, b) => a - b);
      const top: Top = [];
      for (const r of touched) {
        const pass = rareHit[r] === 1 || hits[r] >= 2;
        hits[r] = 0;
        rareHit[r] = 0;
        if (!pass || !holdsHead(heads[r], skillWords[i])) continue;
        const s = dot(skillVecs, sOff, refMat, r * EMBED_DIM);
        if (s < th) continue;
        pushTop(top, keep, r, s);
      }
      top.sort((a, b) => b.score - a.score);
      out[i] = top;
      for (const t of top) refHits[t.idx]++;
      if ((i + 1) % 10000 === 0) console.log(`    ${i + 1}/${skills.length}`);
    }
    return { out, refHits };
  };

  const pruneMask = (refHits: Int32Array, label: string): Uint8Array => {
    const maxHits = Math.floor(skills.length * IDF_MAX);
    const mask = new Uint8Array(refHits.length);
    let dropped = 0;
    for (let r = 0; r < refHits.length; r++) {
      if (refHits[r] > maxHits) dropped++;
      else mask[r] = 1;
    }
    console.log(
      `[tag] ${label}: pruned ${dropped}/${refHits.length} refs (>${maxHits} hits)`,
    );
    return mask;
  };

  const OVERSAMPLE = 5;
  console.log(
    `[tag] matching ${skills.length}×${topicRefs.length} topics`,
  );
  const topicPass = oversamplePass(
    topicMat,
    topicRefs,
    TOPIC_K * OVERSAMPLE,
    TOPIC_TH,
  );
  const topicMask = pruneMask(topicPass.refHits, "topic");

  const directEsco = parseEscoSkillOccupations();
  const directOnet = parseOnetSkillOccupations();
  const directEscoTopics = parseEscoSkillTopics();
  const DIRECT_OCC_CAP = 3, DIRECT_TOPIC_CAP = 3;

  // A hex suffix marks an overflow-hashed ESCO title.
  const HEX_SUFFIX_RE = /-[a-f0-9]{6}$/;

  // Direct slugs not yet picked go first, then the cap applies.
  const withDirect = (picked: string[], direct: string[], cap: number) =>
    [...direct.filter((d) => !picked.includes(d)), ...picked].slice(0, cap);

  const rows: string[][] = [];
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i];
    // NOTE: Occupations come only from the source (ESCO, O*NET).
    // Alternative: an embedding match. It was right on 34 of 50
    // sampled band 11+ assignments.
    let occs: string[] = [];

    let near = topicPass.out[i]
      .filter((r) => topicMask[r.idx])
      .map((r) => ({ slug: slugify(topicRefs[r.idx]), score: r.score }))
      .filter((p) => !!p.slug && p.slug !== s.id);

    const wordCount = s.title.split(/\s+/).filter((w) => w.length > 1).length;
    if (wordCount <= 2) {
      const titleToks = new Set(
        slugify(s.title).split("-").filter((w) => w.length >= 4),
      );
      near = near.filter((p) => {
        for (const tok of p.slug.split("-")) {
          if (tok.length >= 4 && titleToks.has(tok)) return true;
        }
        return false;
      });
    }
    const best = new Map<string, number>();
    for (const p of near) {
      best.set(p.slug, Math.max(best.get(p.slug) ?? 0, p.score));
    }
    let topics = [...best].sort((a, b) => b[1] - a[1]).slice(0, TOPIC_K)
      .map(([slug]) => slug);

    if (s.sources.includes("esco")) {
      const dOcc = directEsco.get(s.id);
      if (dOcc?.length) {
        occs = withDirect(
          occs,
          dOcc.slice(0, DIRECT_OCC_CAP).map((o) => slugify(o))
            .filter((sl) => sl && !HEX_SUFFIX_RE.test(sl)),
          DIRECT_OCC_CAP,
        );
      }
      const dTopic = directEscoTopics.get(s.id);
      if (dTopic?.length) {
        topics = withDirect(
          topics,
          dTopic.slice(0, DIRECT_TOPIC_CAP).map((t) => slugify(t))
            .filter((t) => t && t !== s.id),
          DIRECT_TOPIC_CAP,
        );
      }
    }
    if (s.sources.includes("onet")) {
      const dOcc = directOnet.get(s.id);
      if (dOcc?.length) {
        occs = withDirect(
          occs,
          dOcc.slice(0, DIRECT_OCC_CAP).map((o) => slugify(o))
            .filter((sl) => sl && !HEX_SUFFIX_RE.test(sl)),
          DIRECT_OCC_CAP,
        );
      }
    }
    rows.push([
      s.id,
      s.title,
      s.description,
      s.sources,
      s.tags,
      occs.join(","),
      topics.join(","),
      s.refs.join(","),
    ]);
  }
  // A stale deduped file would let later stages skip the new tags.
  // Remove it first, so a crash never leaves a new raw file beside an old one.
  try {
    Deno.removeSync(TAGGED_DEDUPED.path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  writeTable(TAGGED_RAW, rows);
}

// ---------- stage onet ----------

// NOTE: Each O*NET DWA and technology gets ONET_K candidate ESCO skills by
// embedding, in tiers: the skills of the ESCO occupations that the crosswalk
// joins to the item's O*NET occupations; then the whole spine, only when the
// first tier fills fewer than ONET_K. Alternative: the whole spine for every
// item. It loses the occupational context that tells "maintain records" in
// nursing from the same words in accounting. Alternative: always reserve slots
// for the whole spine. Then every prompt pays for spine candidates that an
// occupation pool already beats.
const ONET_K = 10;
// Occupation titles that a prompt shows.
const ONET_OCCS_SHOWN = 3;
// NOTE: Importance 3 of 5 ("important") is the bar of an element's topic, as
// in the crosswalk condition of stage status.
const ONET_IMPORTANT = 3;

type OnetKind = "dwa" | "tech";
const ONET_KIND_NAME: Record<OnetKind, string> = {
  dwa: "detailed work activity",
  tech: "software or technology",
};

const ONET_PROMPT =
  `You map an item from O*NET, the US occupational database, onto ESCO, the European skills taxonomy. Choose the one candidate that fits best, and label the relation:
- same: the candidate names the same skill, knowledge, or tool use, at the same scope.
- child: the item is a narrower part or a specific case of the candidate, or a specific tool or product that the candidate's skill uses.
- none: no candidate is the same as the item or broader than it.
Answer "same N" or "child N", where N is the candidate's number, or "none".`;

// ---------- Claude judge (stage onet) ----------

// NOTE: One field holds the label and the candidate, so a reply cannot pair
// "none" with a candidate or "child" with none. Alternative: two fields. Claude
// paired them wrongly in 24 of 14,999 O*NET replies, and 13 again on a rerun.
const ONET_REPLY = {
  schema: {
    type: "object",
    properties: {
      answer: {
        type: "string",
        enum: [
          "none",
          ...["same", "child"].flatMap((l) =>
            Array.from({ length: ONET_K }, (_, i) => `${l} ${i + 1}`)
          ),
        ],
      },
    },
    required: ["answer"],
    additionalProperties: false,
  },
  parse: (raw: string, j: { options: Record<string, string> }) =>
    judgeAnswer(raw, j.options),
  refused: () => REFUSED,
  numPredict: 30,
};

// The cache value of a reply: "none", or the value of its option in `options`
// ("same 2" → "same esco:…"). "" rejects any other reply, and resumableClaude
// asks again on the next run.
export function judgeAnswer(
  raw: string,
  options: Record<string, string>,
): string {
  let r: unknown;
  try {
    r = JSON.parse(raw);
  } catch {
    return "";
  }
  if (typeof r !== "object" || r === null || Object.keys(r).length !== 1) {
    return "";
  }
  const { answer } = r as Record<string, unknown>;
  if (answer === "none") return "none";
  return typeof answer === "string" && Object.hasOwn(options, answer)
    ? options[answer]
    : "";
}

type JudgeItem = { id: string; refs: string[] };
type JudgeJob = {
  it: JudgeItem;
  kind: string;
  text: string;
  options: Record<string, string>;
};

// NOTE: A judge asks once per row of 1_skills.tsv, and each ref of the row
// takes that answer. Stage list folds items of one text into one row, so its
// refs name one skill. Alternative: ask once per ref. Two refs of a row can
// then get two answers, and stage dedupe merges two ESCO concepts or rewrites
// the parent of an ESCO row.
function rowAnswers(items: JudgeItem[]): Map<string, JudgeAnswer> {
  // The cache value of each ref, as written: two refs agree when it does.
  const raw = loadTsvCache(ONET_MAP.path);
  if (!raw.size) return new Map();
  const cached = new Map(readTable(ONET_MAP).map((r) => [r.ref, r.answer]));
  const out = new Map<string, JudgeAnswer>();
  for (const it of items) {
    const got = it.refs.flatMap((r) => {
      const a = cached.get(r);
      return a ? [{ r, a }] : [];
    });
    if (new Set(got.map((g) => raw.get(g.r))).size > 1) {
      throw new Error(
        `${ONET_MAP.path}: expected one answer for the refs of row ${it.id}, received ${
          got.map((g) => `${g.r} ${raw.get(g.r)}`).join("; ")
        }. Stage onet asks once per row. Delete the cache rows of the refs whose answer is wrong, then rerun stage onet.`,
      );
    }
    if (got.length) { for (const r of it.refs) out.set(r, got[0].a); }
  }
  return out;
}

// Asks Claude the jobs whose row has no cached answer, unless SKIP_LLM=1, and
// returns the answer of each ref of `items`. Throws when a job's row still has
// none. A job's cache key is the first O*NET ref of its row: a row can hold
// refs of other sources.
async function judge(
  items: JudgeItem[],
  jobs: JudgeJob[],
): Promise<Map<string, JudgeAnswer>> {
  const skip = Deno.env.get("SKIP_LLM") === "1";
  const keyOf = (j: JudgeJob) => {
    const k = j.it.refs.find((r) => r.startsWith("onet:"));
    if (k === undefined) {
      throw new Error(
        `${SKILL_LIST.path}: expected an onet: ref on row ${j.it.id}, received ${
          j.it.refs.join(",")
        }. Stage onet asks once per row and keys the answer on that ref. ${
          rerun(SKILL_LIST.path)
        }`,
      );
    }
    return k;
  };
  const known = rowAnswers(items);
  const asked = jobs.flatMap((j) =>
    known.has(keyOf(j)) ? [] : [{ ...j, id: keyOf(j) }]
  );
  if (skip) console.log("[onet] SKIP_LLM=1: using the existing cache only");
  else if (asked.length) {
    await resumableClaude(
      "onet",
      ONET_MAP.path,
      asked,
      (t) => t.text,
      ONET_REPLY,
    );
  }
  const a = rowAnswers(items);
  const missing = jobs.flatMap((j) =>
    a.has(keyOf(j)) ? [] : [`${j.kind} ${keyOf(j)}`]
  );
  if (missing.length) {
    const n = new Map<string, number>();
    for (const m of missing) {
      const k = m.split(" ")[0];
      n.set(k, (n.get(k) ?? 0) + 1);
    }
    throw new Error(
      `${ONET_MAP.path}: expected an answer for each row of O*NET DWA and technology refs, received none for ${missing.length} (${
        [...n].map(([k, v]) => `${v} ${k}`).join(", ")
      }), first ${missing[0]}. ${
        skip
          ? `SKIP_LLM=1 asks no prompt: run stage onet without it (it pays for the prompts), or restore the cache: jj restore ${ONET_MAP.path}`
          : "Claude rejected these answers: rerun stage onet, and it asks again."
      }`,
    );
  }
  return a;
}

// Maps each O*NET DWA and technology onto the ESCO spine with a Claude judge
// (ONET_MAP), then writes what later stages apply (ONET_LINKS): the
// same/child/none links and the O*NET element topics of each ESCO concept.
export async function stageOnet() {
  const list = readTable(SKILL_LIST);
  const esco = list.flatMap((r) =>
    spineKind({ tags: r.tags.split(","), refs: r.refs }) === "esco"
      ? [{ ...r, ref: r.refs.find((x) => x.startsWith("esco:"))! }]
      : []
  );
  const kindOf = (tags: string[]): OnetKind | null =>
    tags.includes("onet:dwa")
      ? "dwa"
      : tags.includes("onet:tech")
      ? "tech"
      : null;
  const items = list.flatMap((r) => {
    const kind = kindOf(r.tags.split(","));
    return kind && onetItem(r.refs) ? [{ ...r, kind }] : [];
  });

  // O*NET occupations of each item.
  const tsv = (path: string, cols: string[]) => {
    const rows = readTsv(path);
    const is = cols.map((c) => col(rows, c, path));
    return rows.slice(1).map((r) => is.map((i) => r[i]?.trim() ?? ""));
  };
  const add = <K, V>(m: Map<K, V[]>, k: K, v: V) =>
    (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  const occsOf = new Map<string, string[]>(); // O*NET id → SOC codes
  for (
    const [code, dwa] of tsv("data/onet/Tasks to DWAs.txt", [
      "O*NET-SOC Code",
      "DWA ID",
    ])
  ) {
    add(occsOf, dwa, code);
  }
  for (
    const [code, ex] of tsv("data/onet/Technology Skills.txt", [
      "O*NET-SOC Code",
      "Example",
    ])
  ) {
    add(occsOf, onetTechRef(ex.toLowerCase()).slice(5), code);
  }
  const occTitle = new Map(
    tsv("data/onet/Occupation Data.txt", ["O*NET-SOC Code", "Title"]) as [
      string,
      string,
    ][],
  );
  const codesOf = (it: (typeof items)[number]) => {
    const out = new Set<string>();
    for (const ref of it.refs) {
      const codes = occsOf.get(ref.slice(5));
      // A DWA that no task links has no occupation.
      if (!codes && it.kind !== "dwa") {
        throw new Error(
          `${SKILL_LIST.path}: expected the O*NET ${it.kind} ${ref} (row ${it.id}) in data/onet, received none. The list and data/onet come from two O*NET releases. ${
            rerun(SKILL_LIST.path)
          }`,
        );
      }
      for (const c of codes ?? []) out.add(c);
    }
    return [...out].sort();
  };

  // The ESCO skills of the ESCO occupations crosswalked to each SOC code.
  const escoIdx = new Map(esco.map((e, i) => [e.ref, i]));
  const escoOccsOf = new Map<string, string[]>();
  for (const [occ, codes] of readCrosswalk()) {
    for (const c of codes) add(escoOccsOf, c, occ);
  }
  const skillsOfOcc = new Map<string, number[]>();
  {
    const path = "data/esco/occupationSkillRelations_en.csv";
    const rows = readCsv(path);
    const [iOcc, iSkill] = ["occupationUri", "skillUri"].map((c) =>
      col(rows, c, path)
    );
    rows.slice(1).forEach((r, k) => {
      const i = escoIdx.get(escoRef(r[iSkill], `${path}:${k + 2}`));
      if (i !== undefined) add(skillsOfOcc, r[iOcc], i);
    });
  }
  const nE = esco.length;
  const vecs = normalizedEmbeddingsForSkills([
    ...esco.map((e) => e.id),
    ...items.map((it) => it.id),
  ]);
  const ivf = ivfIndex(vecs, nE);
  const rank = (q: number, xs: Iterable<number>) =>
    [...new Set(xs)].map((j) => ({
      j,
      sc: dot(vecs, q * EMBED_DIM, vecs, j * EMBED_DIM),
    })).sort((a, b) => b.sc - a.sc || a.j - b.j).map((c) => c.j);
  // Candidate rows of item i, best tier first, and whether the whole spine
  // filled any slot.
  const candidates = (i: number, codes: string[]) => {
    const q = nE + i;
    const out: number[] = [];
    const take = (xs: number[], upTo: number) => {
      for (const x of xs) {
        if (out.length >= upTo) return;
        if (!out.includes(x)) out.push(x);
      }
    };
    take(
      rank(
        q,
        codes.flatMap((c) =>
          (escoOccsOf.get(c) ?? []).flatMap((o) => skillsOfOcc.get(o) ?? [])
        ),
      ),
      ONET_K,
    );
    const spine = out.length < ONET_K;
    if (spine) {
      take(
        ivfTop(
          ivf,
          vecs,
          vecs.subarray(q * EMBED_DIM, (q + 1) * EMBED_DIM),
          ONET_K + out.length,
          () => true,
        ).map((c) => c.idx),
        ONET_K,
      );
    }
    return { cands: out, spine };
  };
  const prompt = (
    it: (typeof items)[number],
    codes: string[],
    cands: number[],
  ) => {
    const titles = codes.slice(0, ONET_OCCS_SHOWN).map((c) =>
      occTitle.get(c) ?? c
    );
    const more = codes.length - titles.length;
    return `${ONET_PROMPT}\n\nItem (${ONET_KIND_NAME[it.kind]}): ${it.title}${
      it.description ? `\nDescription: ${it.description.slice(0, 300)}` : ""
    }${
      titles.length
        ? `\nOccupations: ${titles.join("; ")}${
          more ? ` and ${more} more` : ""
        }`
        : ""
    }\n\nCandidates:\n${
      cands.map((c, k) =>
        `${k + 1}. ${esco[c].title}${
          esco[c].description ? ` — ${esco[c].description.slice(0, 150)}` : ""
        }`
      ).join("\n")
    }`;
  };

  // Drops the stale rows of the paid cache: those whose O*NET ref or ESCO
  // concept is gone. Throws on a row it cannot read: a prune never deletes a
  // paid answer by guess.
  const refsNow = new Set(items.flatMap((it) => it.refs));
  prune(ONET_MAP, (ref, v) => {
    const { columns } = ONET_MAP;
    if (columns.ref.parse(ref) === undefined) {
      throw new Error(
        `${ONET_MAP.path}: expected each ref as ${columns.ref.as}, received "${ref}". Delete that row, then rerun stage onet: it asks again for the row's ref.`,
      );
    }
    const a = columns.answer.parse(v);
    if (a === undefined) {
      throw new Error(
        `${ONET_MAP.path}: expected the answer of ${ref} as ${columns.answer.as}, received "${v}". Delete that row, then rerun stage onet: it asks again for that ref.`,
      );
    }
    return refsNow.has(ref) && (!("target" in a) || escoIdx.has(a.target));
  }, "a gone O*NET ref or ESCO concept");
  const jobs = items.map((it, i) => {
    const codes = codesOf(it);
    const c = candidates(i, codes);
    return {
      it,
      kind: it.kind,
      spine: c.spine,
      options: Object.fromEntries(
        c.cands.flatMap((j, k) =>
          ["same", "child"].map((
            l,
          ) => [`${l} ${k + 1}`, `${l} ${esco[j].ref}`])
        ),
      ),
      text: prompt(it, codes, c.cands),
    };
  });
  const chars = jobs.reduce((n, j) => n + j.text.length, 0);
  console.log(
    `[onet] ${jobs.length} prompts for ${
      jobs.reduce((n, j) => n + j.it.refs.length, 0)
    } refs, ${
      Math.round(chars / Math.max(1, jobs.length))
    } characters each on average; ${
      jobs.filter((j) => j.spine).length
    } search the whole spine`,
  );
  const a = await judge(items, jobs);

  // Links, and the occupations behind each ESCO concept that items map onto.
  const links: string[][] = [];
  const occsOfEsco = new Map<string, Set<string>>();
  for (const it of items) {
    const codes = codesOf(it);
    for (const ref of it.refs) {
      const ans = a.get(ref)!;
      if (!("target" in ans)) {
        links.push([ref, ans.label, ""]);
        continue;
      }
      links.push([ref, ans.label, ans.target]);
      const s = occsOfEsco.get(ans.target) ??
        occsOfEsco.set(ans.target, new Set()).get(ans.target)!;
      for (const c of codes) s.add(c);
    }
  }
  // NOTE: A job task, or a technology that is not hot, votes for the
  // occupations of an ESCO concept and gets no row: the one is a sentence about
  // a single job, the other a product. Claude mapped each one once, and
  // data/_onet_votes.tsv keeps those answers. Alternative: the rows alone vote.
  // They reach under a third of the concepts.
  for (
    const [task, code] of tsv("data/onet/Task Statements.txt", [
      "Task ID",
      "O*NET-SOC Code",
    ])
  ) {
    add(occsOf, task, code);
  }
  // `esco` comes first: after a product name with "key" or "access" in it, the
  // secret scanner of the commit hook takes an ESCO id for an API key.
  const VOTES = "data/_onet_votes.tsv";
  for (const [ref, target] of tsv(VOTES, ["ref", "esco"])) {
    const codes = occsOf.get(ref.slice(5));
    if (!codes || !escoIdx.has(target)) {
      throw new Error(
        `${VOTES}: expected a task or technology of data/onet and an ESCO concept of ${SKILL_LIST.path}, received ${ref} → ${target}. The file and the sources come from two releases: delete the row.`,
      );
    }
    const s = occsOfEsco.get(target) ??
      occsOfEsco.set(target, new Set()).get(target)!;
    for (const c of codes) s.add(c);
  }
  // NOTE: Each ESCO concept takes as topics, from each of the O*NET Skills,
  // Knowledge, and Abilities files, the element whose mean importance over
  // the occupations of the items mapped onto it most exceeds its mean over
  // every occupation, when that mean reaches ONET_IMPORTANT. So the element
  // rows form a second hierarchy beside `parent`. Alternative: the element of
  // highest mean importance. Reading Comprehension and Speaking then top most
  // concepts, and the topics tell nothing apart. Alternative: rate through the
  // crosswalk's occupations. Then the crosswalk condition of stage status
  // grades its own input.
  for (
    const path of [
      "data/onet/Skills.txt",
      "data/onet/Knowledge.txt",
      "data/onet/Abilities.txt",
    ]
  ) {
    const im = new Map<string, Map<string, number>>(); // element → code → IM
    for (
      const [code, el, scale, v] of tsv(path, [
        "O*NET-SOC Code",
        "Element ID",
        "Scale ID",
        "Data Value",
      ])
    ) {
      if (scale !== "IM") continue;
      const x = Number(v);
      if (!(x >= 1 && x <= 5)) {
        throw new Error(
          `${path}: expected importance 1 to 5 for ${code} ${el}, received "${v}". Restore it: jj restore data/onet`,
        );
      }
      (im.get(el) ?? im.set(el, new Map()).get(el)!).set(code, x);
    }
    const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
    const overall = new Map(
      [...im].map(([el, byCode]) => [el, mean([...byCode.values()])]),
    );
    for (const [x, codes] of [...occsOfEsco].sort()) {
      let best: { el: string; lift: number } | null = null;
      for (const [el, byCode] of im) {
        const vs = [...codes].flatMap((c) => byCode.get(c) ?? []);
        if (!vs.length || mean(vs) < ONET_IMPORTANT) continue;
        const lift = mean(vs) - overall.get(el)!;
        if (!best || lift > best.lift || (lift === best.lift && el < best.el)) {
          best = { el, lift };
        }
      }
      if (best) links.push([x, "topic", `onet:${best.el}`]);
    }
  }
  writeTable(ONET_LINKS, links);
  const count = (l: string) => links.filter((r) => r[1] === l).length;
  console.log(
    `[onet] links: same=${count("same")} child=${count("child")} none=${
      count("none")
    } ${REFUSED}=${count(REFUSED)} topics=${
      count("topic")
    } → ${ONET_LINKS.path}`,
  );
}

// ---------- stage dedupe ----------

// The links by kind; throws on a row whose target does not fit its link, or
// an O*NET ref with two links.
function readOnetLinks(): {
  of: Map<string, { link: OnetLink; target: string }>;
  topics: Map<string, string[]>;
} {
  const of = new Map<string, { link: OnetLink; target: string }>();
  const topics = new Map<string, string[]>();
  readTable(ONET_LINKS).forEach(({ ref, link, target }, k) => {
    const where = `${ONET_LINKS.path}:${k + 2}`;
    const ok = link === "topic"
      ? ref.startsWith("esco:") && target.startsWith("onet:")
      : link === "same" || link === "child"
      ? ref.startsWith("onet:") && target.startsWith("esco:")
      : ref.startsWith("onet:") && target === "";
    if (!ok || (link !== "topic" && of.has(ref))) {
      throw new Error(
        `${where}: expected an O*NET ref once with "same" or "child" and an ESCO target, "none" or "${REFUSED}" and no target, or an ESCO ref with "topic" and an O*NET target, received ${
          JSON.stringify([ref, link, target])
        }. ${rerun(ONET_LINKS.path)}`,
      );
    }
    if (link === "topic") {
      (topics.get(ref) ?? topics.set(ref, []).get(ref)!).push(target);
    } else of.set(ref, { link, target });
  });
  return { of, topics };
}

// The `parent` of each row that holds an ESCO concept: the row of the concept's
// broader concept (data/esco/broaderRelationsSkillPillar_en.csv). A root has
// none, and so has each row with no ESCO concept.
// NOTE: A concept with several broader concepts takes the one whose own parent
// chain holds the most of the others, so the most broader pairs stay ancestor
// pairs; then a skill over a skill group (the finer step); then the smallest
// URI. Alternative: the first in file order. The export may reorder its rows.
export const ESCO_BROADER = "data/esco/broaderRelationsSkillPillar_en.csv";
export function escoBroader(): Map<string, { ref: string; skill: boolean }[]> {
  const rows = readCsv(ESCO_BROADER);
  const [iUri, iBroader, iType] = ["conceptUri", "broaderUri", "broaderType"]
    .map((c) => col(rows, c, ESCO_BROADER));
  const out = new Map<string, { ref: string; skill: boolean }[]>();
  rows.slice(1).forEach((r, k) => {
    const where = `${ESCO_BROADER}:${k + 2}`;
    if (!["KnowledgeSkillCompetence", "SkillGroup"].includes(r[iType])) {
      throw new Error(
        `${where}: expected broaderType KnowledgeSkillCompetence or SkillGroup, received ${
          JSON.stringify(r[iType])
        }. Restore it: jj restore data/esco`,
      );
    }
    const c = escoRef(r[iUri], where);
    (out.get(c) ?? out.set(c, []).get(c)!).push({
      ref: escoRef(r[iBroader], where),
      skill: r[iType] === "KnowledgeSkillCompetence",
    });
  });
  return out;
}

// NOTE: Each other broader concept that is no ancestor through `parent`
// becomes a topic of the row (extraOf), so every ESCO broader pair stays held.
// Alternative: a multi-parent column. It ends the forest that the forest
// condition and a tree UI need.
function escoParents(
  rows: { id: string; refs: string[] }[],
): { parentOf: Map<string, string>; extraOf: Map<string, string[]> } {
  const broader = escoBroader();
  const rowOf = new Map<string, string>();
  for (const r of rows) {
    const refs = r.refs.filter((x) => x.startsWith("esco:"));
    if (refs.length > 1) {
      throw new Error(
        `escoParents: expected one ESCO concept per row, received ${
          refs.join(" and ")
        } on row ${r.id}. Two ESCO concepts never merge (spineApart, lib.ts); an O*NET "same" link or a merge joined them. Rerun from stage dedupe.`,
      );
    }
    for (const ref of refs) rowOf.set(ref, r.id);
  }
  // The chosen broader concept of each concept, and its chain to a root.
  const chosen = new Map<string, string | null>();
  const chain = (c: string, depth: number): string[] => {
    // ESCO's hierarchy runs under 10 deep; 50 means a broader cycle.
    if (depth > 50) {
      throw new Error(
        `${ESCO_BROADER}: expected broader chains under 50 deep, received one through ${c}. The export has a broader cycle; restore it: jj restore data/esco`,
      );
    }
    const p = pick(c, depth);
    return p === null ? [] : [p, ...chain(p, depth + 1)];
  };
  const pick = (c: string, depth: number): string | null => {
    const memo = chosen.get(c);
    if (memo !== undefined) return memo;
    const bs = broader.get(c) ?? [];
    let best: { ref: string; held: number; skill: boolean } | null = null;
    for (const b of bs) {
      const up = new Set(chain(b.ref, depth + 1));
      const held = bs.filter((o) => up.has(o.ref)).length;
      if (
        !best || held > best.held ||
        (held === best.held &&
          (b.skill > best.skill ||
            (b.skill === best.skill && b.ref < best.ref)))
      ) best = { ref: b.ref, held, skill: b.skill };
    }
    chosen.set(c, best?.ref ?? null);
    return best?.ref ?? null;
  };
  const rowOfBroader = (b: string, ref: string, id: string): string => {
    const rb = rowOf.get(b);
    if (rb === undefined) {
      throw new Error(
        `${ESCO_BROADER}: expected a skills.tsv row for ${b}, a broader concept of ${ref} (row ${id}), received none. Stage list or finalize dropped an ESCO concept; each ESCO concept stays one row (spineApart, lib.ts).`,
      );
    }
    return rb;
  };
  const out = new Map<string, string>();
  for (const [ref, id] of rowOf) {
    const p = pick(ref, 0);
    if (p === null) continue;
    out.set(id, rowOfBroader(p, ref, id));
  }
  const extraOf = new Map<string, string[]>();
  for (const [ref, id] of rowOf) {
    const up = new Set<string>();
    // A row holds one ESCO concept (above), so no chain cycles; the check
    // bounds the walk all the same.
    for (let p = out.get(id); p !== undefined; p = out.get(p)) {
      if (up.has(p) || p === id) {
        throw new Error(
          `${ESCO_BROADER}: expected parent chains without a cycle, received ${
            [id, ...up, p].join(" → ")
          } (row ${id} holds ${ref}). Each ESCO concept stays one row (spineApart, lib.ts).`,
        );
      }
      up.add(p);
    }
    const extra = [
      ...new Set(
        (broader.get(ref) ?? []).map((b) => rowOfBroader(b.ref, ref, id)),
      ),
    ].filter((b) => !up.has(b));
    if (extra.length) extraOf.set(id, extra);
  }
  return { parentOf: out, extraOf };
}

export function stageDedupe() {
  const tagged = readTable(TAGGED_RAW);
  const { of: links, topics: onetTopics } = readOnetLinks();
  // An element row is no mapped item: it becomes a topic (stage onet).
  const element = (tags: string) =>
    /(^|,)onet:(skill|knowledge|ability)(,|$)/.test(tags);
  const unlinked = tagged.flatMap((r) =>
    element(r.tags)
      ? []
      : r.refs.filter((x) => x.startsWith("onet:") && !links.has(x))
  );
  if (unlinked.length) {
    throw new Error(
      `${ONET_LINKS.path}: expected a link for each O*NET DWA and technology ref of ${TAGGED_RAW.path}, received none for ${unlinked.length}, first ${
        unlinked[0]
      }. The files come from different runs: ${rerun(ONET_LINKS.path)}`,
    );
  }
  // The same and child links of the O*NET judge.
  const judgedRaw = [...links].flatMap(([ref, { link, target }]) =>
    link === "same" || link === "child" ? [{ ref, link, target }] : []
  );
  // A row drops when each of its refs names a prompt that Claude refused
  // (JUDGE_REFUSAL_ASKS). Its refs land in DEDUPE_REJECTED.
  const dropsRow = (r: { refs: string[] }) =>
    r.refs.length > 0 && r.refs.every((x) => links.get(x)?.link === REFUSED);
  const rows = tagged.filter((r) => !dropsRow(r));
  // NOTE: A "child" item whose title slugs as its parent row's title merges
  // into that row, as a "same" item does: O*NET technology "C++" under ESCO
  // "C++". Two rows
  // would repeat one display title under one parent. An ESCO skill group
  // parent merges with no row (spineApart): stage finalize suffixes it
  // " (field)". Alternative: drop the child row. It loses the O*NET ref and
  // its occupations.
  const titleOfRef = new Map(
    rows.flatMap((r) => r.refs.map((x) => [x, r] as const)),
  );
  let sameTitle = 0;
  const judged = judgedRaw.map((j) => {
    const a = titleOfRef.get(j.ref), b = titleOfRef.get(j.target);
    if (
      j.link !== "child" || !a || !b ||
      b.tags.split(",").includes(ESCO_GROUP) ||
      slugify(a.title) !== slugify(b.title)
    ) return j;
    sameTitle++;
    return { ...j, link: "same" };
  });
  console.log(
    `[dedupe] ${sameTitle} child items share their parent's title and merge into it`,
  );
  const rejectedRows = tagged.filter(dropsRow).flatMap((r) =>
    r.refs.map((x) => [x, "claude-refused"])
  );
  console.log(
    `[dedupe] ${
      tagged.length - rows.length
    } rows drop: ${rejectedRows.length} refs that Claude refused`,
  );
  const vecs = normalizedEmbeddingsForSkills(rows.map((r) => r.id));
  const DEDUPE_COSINE = 0.96;

  // Antonym/modifier pairs that must NOT be merged with each other.
  // When A and B share all other tokens but one is in one group and the other is in another,
  // we treat them as distinct concepts.
  const ANTONYM_GROUPS: string[][] = [
    ["theoretical", "practical", "applied"],
    [
      "commercial",
      "industrial",
      "residential",
      "military",
      "civil",
      "consumer",
    ],
    ["1d", "2d", "3d", "4d"],
    ["first", "second", "third", "fourth", "fifth"],
    ["introductory", "advanced", "intermediate", "beginner", "basic"],
    ["micro", "macro", "nano", "mini", "mega"],
    ["pre", "post", "anti", "pro", "non", "sub", "super"],
    ["internal", "external"],
    ["public", "private"],
    ["input", "output"],
    ["front", "back", "side", "top", "bottom"],
    ["positive", "negative", "neutral"],
    ["online", "offline"],
    ["qualitative", "quantitative"],
    ["domestic", "international", "foreign"],
    ["static", "dynamic"],
    ["manual", "automatic", "automated"],
    ["wired", "wireless"],
    ["analog", "digital"],
    ["primary", "secondary", "tertiary"],
    ["open", "closed"],
    ["augmented", "mixed", "virtual"],
    ["ac", "dc"],
    ["z", "c", "bash", "fish", "ksh", "zsh"],
  ];
  const antonymGroupOf = new Map<string, number>();
  ANTONYM_GROUPS.forEach((g, gi) =>
    g.forEach((w) => antonymGroupOf.set(w, gi))
  );
  const antonymClash = (titleA: string, titleB: string): boolean => {
    const groupsOf = (title: string) => {
      const groups = new Map<number, Set<string>>();
      for (const t of title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
        const g = antonymGroupOf.get(t);
        if (g === undefined) continue;
        if (!groups.has(g)) groups.set(g, new Set());
        groups.get(g)!.add(t);
      }
      return groups;
    };
    const groupsA = groupsOf(titleA), groupsB = groupsOf(titleB);
    for (const [g, setA] of groupsA) {
      const setB = groupsB.get(g);
      if (!setB) continue;
      let sameWord = false;
      for (const w of setA) {
        if (setB.has(w)) {
          sameWord = true;
          break;
        }
      }
      if (!sameWord) return true; // different antonym word in same group
    }
    return false;
  };

  const sourceCount = (r: Tagged): number => {
    if (!r.sources) return 0;
    return r.sources.split(",").filter(Boolean).length;
  };

  const parent = new Int32Array(rows.length);
  for (let i = 0; i < rows.length; i++) parent[i] = i;
  function find(i: number): number {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  // A strict token superset is a specialization (power-bi of power), not a duplicate.
  // Each group's lowest grade, Infinity for none. Two standards that start at
  // different grades are two steps of a progression ("word problems within
  // 20", grade 1; "within 100", grade 2), not one skill: the merge would anchor
  // both at the lower grade, since a band starts at the lowest grade.
  const lowest = rows.map((r) => Math.min(...tagGrades(r.tags)));
  // Each group's ESCO kind: a group holds at most one ESCO concept.
  const spine = rows.map((r) =>
    spineKind({ tags: r.tags.split(","), refs: r.refs })
  );
  // Each group's Learning Commons nodes: no group holds two standards of one
  // framework (lcClashes).
  const lc = readLearningCommons();
  const lcItem = new Map(lc.items.map((it) => [it.id, it]));
  const lcNodes: LcNode[][] = rows.map((r) =>
    r.refs.flatMap((x) => {
      const it = x.startsWith("learningcommons:") &&
        lcItem.get(x.slice("learningcommons:".length));
      return it ? [lcNode(it)] : [];
    })
  );
  let gradeBlocked = 0,
    spineBlocked = 0,
    judgedBlocked = 0,
    frameworkBlocked = 0;
  // An O*NET item merges only through its "same" link, at the end.
  const judgedItem = rows.map((r) => onetItem(r.refs));
  // A merge of two groups that start at one grade, or of one with no grade.
  function union(a: number, b: number): boolean {
    const ra = find(a), rb = find(b);
    if (ra === rb) return false;
    if (judgedItem[ra] || judgedItem[rb]) {
      judgedBlocked++;
      return false;
    }
    if (spineApart(spine[ra], spine[rb])) {
      spineBlocked++;
      return false;
    }
    if (lcClashes(lcNodes[ra], lcNodes[rb])) {
      frameworkBlocked++;
      return false;
    }
    if (antonymClash(rows[ra].title, rows[rb].title)) return false;
    const la = lowest[ra], lb = lowest[rb];
    if (Number.isFinite(la) && Number.isFinite(lb) && la !== lb) {
      gradeBlocked++;
      return false;
    }
    const sa = sourceCount(rows[ra]);
    const sb = sourceCount(rows[rb]);
    let keep: number;
    if (sa !== sb) keep = sa > sb ? ra : rb;
    else {
      // Subset-aware tiebreak: prefer the canonical whose tokens are NOT a strict subset.
      // Falls back to shortest title when neither is a proper subset.
      const tA = sigTokens(rows[ra].title), tB = sigTokens(rows[rb].title);
      let aSubsetB = tA.size > 0 && tA.size < tB.size;
      for (const t of tA) {
        if (!tB.has(t)) {
          aSubsetB = false;
          break;
        }
      }
      let bSubsetA = tB.size > 0 && tB.size < tA.size;
      for (const t of tB) {
        if (!tA.has(t)) {
          bSubsetA = false;
          break;
        }
      }
      if (aSubsetB && !bSubsetA) keep = rb;
      else if (bSubsetA && !aSubsetB) keep = ra;
      else keep = rows[ra].title.length <= rows[rb].title.length ? ra : rb;
    }
    parent[keep === ra ? rb : ra] = keep;
    lowest[keep] = Math.min(la, lb);
    spine[keep] = spine[ra] || spine[rb];
    lcNodes[keep] = [...lcNodes[ra], ...lcNodes[rb]];
    return true;
  }

  // Token-sort signature merge
  const sigBuckets = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const sig = tokenSig(rows[i].title);
    if (!sig) continue;
    const arr = sigBuckets.get(sig) ?? [];
    arr.push(i);
    sigBuckets.set(sig, arr);
  }
  let sigMerges = 0, sigBlocked = 0;
  for (const idxs of sigBuckets.values()) {
    if (idxs.length < 2) continue;
    for (let k = 1; k < idxs.length; k++) {
      if (union(idxs[0], idxs[k])) sigMerges++;
      else sigBlocked++;
    }
  }
  console.log(
    `[dedupe] token-sort merges: ${sigMerges} (${sigBlocked} blocked by a union guard)`,
  );

  // Topic-bucket merge with jaccard + cosine
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const topic = rows[i].topics.split(",")[0] || "_notopic";
    const arr = buckets.get(topic) ?? [];
    arr.push(i);
    buckets.set(topic, arr);
  }
  const wordSet = (s: string): Set<string> => {
    const out = new Set<string>();
    for (const w of s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)) {
      if (
        w.length >= 2 &&
        !/^(the|a|an|of|for|and|to|in|on|at|by|with|is|are|be|or)$/.test(w)
      ) out.add(w);
    }
    return out;
  };
  const jaccard = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return inter / (a.size + b.size - inter);
  };
  const JACCARD_MIN = 0.7;
  const wordSets = rows.map((r) => wordSet(r.title));
  const sigSets = rows.map((r) => sigTokens(r.title));

  let merged = 0, skippedHuge = 0, cosBlocked = 0;
  for (const idxs of buckets.values()) {
    if (idxs.length < 2) continue;
    if (idxs.length > 1500) {
      skippedHuge++;
      continue;
    }
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        if (jaccard(wordSets[idxs[a]], wordSets[idxs[b]]) < JACCARD_MIN) {
          continue;
        }
        const la = rows[idxs[a]].title.length, lb = rows[idxs[b]].title.length;
        if (Math.max(la, lb) / Math.max(1, Math.min(la, lb)) > 3) continue;
        const sa = sigSets[idxs[a]], sb = sigSets[idxs[b]];
        if (sa.size && sb.size) {
          let inter = 0;
          for (const t of sa) if (sb.has(t)) inter++;
          if (inter / Math.min(sa.size, sb.size) < 0.4) continue;
        }
        if (
          dot(vecs, idxs[a] * EMBED_DIM, vecs, idxs[b] * EMBED_DIM) <
            DEDUPE_COSINE
        ) continue;
        if (union(idxs[a], idxs[b])) merged++;
        else cosBlocked++;
      }
    }
  }
  console.log(
    `[dedupe] cosine+jaccard merges: ${merged} (${cosBlocked} blocked by a union guard, skipped ${skippedHuge} oversize buckets)`,
  );

  // NOTE: Two Learning Commons standards of two frameworks that start at one
  // grade merge at cosine 0.92, in any topic bucket, when they share 40% of
  // the words of the longer title: Florida restates a Common Core standard in
  // its own words. Most standards have no topic, so they sit in the oversize
  // bucket that the pass above skips. Two titles that name two numbers ("Count
  // to 20", "Count to 100") stay apart, and so does a group that already holds
  // a standard of the other's framework: one framework does not restate
  // itself. Alternative: cosine 0.90. It also merges related rows
  // ("Maps show where things are located", "Geographic representation").
  {
    const TWIN_COSINE = 0.92;
    // A number in words counts as its digits: "one and two step" and "two or
    // three step" name two pairs of numbers.
    const WORD_NUM: Record<string, string> = {
      zero: "0",
      one: "1",
      two: "2",
      three: "3",
      four: "4",
      five: "5",
      six: "6",
      seven: "7",
      eight: "8",
      nine: "9",
      ten: "10",
      eleven: "11",
      twelve: "12",
      thirteen: "13",
      fourteen: "14",
      fifteen: "15",
      sixteen: "16",
      seventeen: "17",
      eighteen: "18",
      nineteen: "19",
      twenty: "20",
      thirty: "30",
      forty: "40",
      fifty: "50",
      sixty: "60",
      seventy: "70",
      eighty: "80",
      ninety: "90",
      hundred: "100",
      thousand: "1000",
      million: "1000000",
    };
    const numbers = (s: string) =>
      [
        ...new Set(
          (s.toLowerCase().match(/[a-z]+|\d+/g) ?? []).flatMap((w) =>
            /^\d+$/.test(w) ? [String(Number(w))] : WORD_NUM[w] ?? []
          ),
        ),
      ].sort().join(",");
    const byGrade = new Map<number, number[]>();
    let noGrade = 0;
    rows.forEach((r, i) => {
      const g = Math.min(...tagGrades(r.tags));
      const standard = r.refs.some((x) =>
        x.startsWith("learningcommons:") &&
        lcItem.has(x.slice("learningcommons:".length))
      );
      if (!standard) return;
      if (!Number.isFinite(g)) noGrade++;
      else (byGrade.get(g) ?? byGrade.set(g, []).get(g)!).push(i);
    });
    const pairs: [number, number, number][] = [];
    for (const idxs of byGrade.values()) {
      for (let a = 0; a < idxs.length; a++) {
        const oa = idxs[a] * EMBED_DIM;
        for (let b = a + 1; b < idxs.length; b++) {
          const sc = dot(vecs, oa, vecs, idxs[b] * EMBED_DIM);
          if (sc >= TWIN_COSINE) pairs.push([sc, idxs[a], idxs[b]]);
        }
      }
    }
    // The closest pair merges first, so a framework guard keeps the best twin.
    pairs.sort((x, y) => y[0] - x[0]);
    let twinMerged = 0,
      byWords = 0,
      byNumbers = 0,
      byFramework = 0,
      byUnion = 0;
    for (const [, a, b] of pairs) {
      if (find(a) === find(b)) continue;
      const sa = sigSets[a], sb = sigSets[b];
      let inter = 0;
      for (const t of sa) if (sb.has(t)) inter++;
      const na = lcNodes[find(a)], nb = lcNodes[find(b)];
      // Of the longer title: a heading ("I: Using Evidence (UE)") or a
      // narrower title ("Capitalize holidays") shares too few of its words.
      if (inter < 0.4 * Math.max(sa.size, sb.size)) byWords++;
      else if (numbers(rows[a].title) !== numbers(rows[b].title)) byNumbers++;
      else if (na.some((n) => nb.some((m) => m.framework === n.framework))) {
        byFramework++;
      } else if (union(a, b)) twinMerged++;
      else byUnion++;
    }
    console.log(
      `[dedupe] standard twins of two frameworks: merged ${twinMerged}; apart by words ${byWords}, numbers ${byNumbers}, a shared framework ${byFramework}, union guards (antonym, grade, spine, judged item, framework clash) ${byUnion}; ${noGrade} standards with no grade tag`,
    );
  }

  // Each "same" link moves its O*NET row into the group of its
  // target row. The judge decided, so the grade and antonym guards of union do
  // not apply.
  {
    const rowOfRef = new Map<string, number>();
    rows.forEach((r, i) => r.refs.forEach((x) => rowOfRef.set(x, i)));
    // The ESCO concept of each group, by root: a root can be a row of another
    // source that merged with the ESCO row.
    const escoOf = new Map<number, string>();
    rows.forEach((r, i) => {
      const x = r.refs.find((x) => x.startsWith("esco:"));
      if (x) escoOf.set(find(i), x);
    });
    let same = 0;
    for (const { ref, link, target } of judged) {
      if (link !== "same") continue;
      const o = rowOfRef.get(ref), e = rowOfRef.get(target);
      if (o === undefined || e === undefined) {
        throw new Error(
          `${ONET_LINKS.path}: expected rows in ${TAGGED_RAW.path} for ${ref} and its target ${target}, received ${
            o === undefined ? "none" : "one"
          } for the ref and ${
            e === undefined ? "none" : "one"
          } for the target. The files come from different runs: ${
            rerun(ONET_LINKS.path)
          }`,
        );
      }
      const ro = find(o), re = find(e);
      if (ro === re) continue;
      // A group holds at most one ESCO concept, so an earlier "same" link of
      // another ref of this row has already merged it into another one.
      const held = escoOf.get(ro);
      if (held !== undefined) {
        throw new Error(
          `${ONET_LINKS.path}: expected one ESCO concept per merged group, received ${ref} same ${target} on row ${
            rows[o].id
          }, whose group already holds ${held}. Each judge gives each ref of a row one answer: ${
            rerun(ONET_LINKS.path)
          }`,
        );
      }
      parent[ro] = re;
      same++;
    }
    console.log(
      `[dedupe] ${same} O*NET items merge into their target (same); ${judgedBlocked} other merges of O*NET items blocked`,
    );
  }

  const alias = new Map<string, string>();
  let survivors = 0, dropped = 0;
  for (let i = 0; i < rows.length; i++) {
    const c = find(i);
    if (c === i) survivors++;
    else {
      alias.set(rows[i].id, rows[c].id);
      dropped++;
    }
  }
  console.log(
    `[dedupe] survivors=${survivors}, dropped=${dropped}, blocked ${gradeBlocked} by grade, ${spineBlocked} by the ESCO spine, ${frameworkBlocked} by a framework clash`,
  );

  const groupBy = new Map<number, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const c = find(i);
    const arr = groupBy.get(c) ?? [];
    arr.push(i);
    groupBy.set(c, arr);
  }
  type Canon = {
    idx: number;
    occs: string[];
    topics: string[];
    allTags: string[];
    sources: string[];
    refs: string[];
  };
  const canons: Canon[] = [];
  for (const [cIdx, gIdxs] of groupBy) {
    const canonical = rows[cIdx];
    const occs = new Set<string>(), topics = new Set<string>();
    const allTags = new Set<string>(canonical.tags.split(",").filter(Boolean));
    const sources = new Set<string>();
    // The canonical's refs first, then each absorbed row's.
    const refs = new Set<string>(canonical.refs);
    for (const i of gIdxs) {
      for (const r of rows[i].refs) refs.add(r);
      for (const s of rows[i].sources.split(",")) sources.add(s);
      for (const o of rows[i].occupations.split(",").filter(Boolean)) {
        occs.add(o);
      }
      for (const t of rows[i].topics.split(",").filter(Boolean)) topics.add(t);
      for (const tg of rows[i].tags.split(",").filter(Boolean)) allTags.add(tg);
    }
    canons.push({
      idx: cIdx,
      occs: [...occs].slice(0, 3),
      topics: [...topics].slice(0, 3),
      allTags: [...allTags],
      sources: [...sources].sort(),
      refs: [...refs],
    });
  }

  // Backfill topics for canonicals with none
  const titleToks = (s: string): string[] =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
      .filter((w) => w.length >= 4 && w !== "with" && w !== "from");
  const tokToCanons = new Map<string, number[]>();
  for (let k = 0; k < canons.length; k++) {
    for (const tok of titleToks(rows[canons[k].idx].title)) {
      const arr = tokToCanons.get(tok) ?? [];
      arr.push(k);
      tokToCanons.set(tok, arr);
    }
  }
  // The topic refs of each slug. A topic that is no ref, as most ESCO topics
  // are, needs no head: any neighbour's vote carries it.
  const headsOf = Map.groupBy(
    Deno.readTextFileSync(need(TOPIC_REFS)).split("\n").filter(Boolean),
    slugify,
  );
  let bfTopics = 0, bfLcsh = 0;
  const BF_SIM = 0.6;
  const BF_SIM_ZZ = 0.55;
  // Neighbours vote with their topics from before the backfill. A vote from a
  // backfilled topic spread `differential-equations-numerical-solutions` along
  // chains of title tokens to 4,067 skills, 3,145 of them backfilled.
  const tagTopics = canons.map((c) => c.topics);
  for (let k = 0; k < canons.length; k++) {
    const c = canons[k];
    if (c.topics.length) continue;
    // NOTE: Occupations come only from the source, so this backfill copies
    // topics only. Alternative: copy occupations from the same neighbours. It
    // was right on about 10 of 20 sampled skills.
    const noOccs = c.occs.length === 0;
    const threshold = noOccs ? BF_SIM_ZZ : BF_SIM;
    const qTit = rows[c.idx].title;
    const qToks = titleToks(qTit);
    if (!qToks.length) continue;
    const pool = new Set<number>();
    for (const tok of qToks) {
      const arr = tokToCanons.get(tok);
      if (!arr || arr.length > 2000) continue;
      for (const i of arr) if (i !== k) pool.add(i);
    }
    if (!pool.size) continue;
    const qOff = c.idx * EMBED_DIM;
    const scored: [number, number][] = [];
    for (const i of pool) {
      const other = canons[i];
      // A neighbour with no topics cannot vote.
      if (tagTopics[i].length === 0) continue;
      const sc = dot(vecs, qOff, vecs, other.idx * EMBED_DIM);
      if (sc >= threshold) scored.push([i, sc]);
    }
    if (scored.length < 3) continue;
    scored.sort((a, b) => b[1] - a[1]);
    const top = scored.slice(0, 10);
    const own = wordSet(`${qTit} ${rows[c.idx].description}`);
    const topicVotes = new Map<string, number>();
    for (const [i, w] of top) {
      for (const t of tagTopics[i]) {
        topicVotes.set(t, (topicVotes.get(t) ?? 0) + w);
      }
    }
    const nt = [...topicVotes.entries()].filter(([t, v]) =>
      v >= 3 * threshold &&
      (headsOf.get(t)?.some((ref) => holdsHead(headForms(ref), own)) ?? true)
    )
      .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
    if (nt.length) {
      c.topics = nt;
      bfTopics++;
    }
  }

  // Last-resort topic seed from LCSH / DBpedia ancestor trees
  const lcshTree = readTree(`${BUILD}/1j_lcsh_tree.tsv`);
  for (const [slug, anc] of readTree(`${BUILD}/1k_dbpedia_tree.tsv`)) {
    if (!lcshTree.has(slug)) lcshTree.set(slug, anc);
  }
  for (const c of canons) {
    if (c.topics.length > 0) continue;
    const r = rows[c.idx];
    for (const cand of [r.id, slugify(r.title)]) {
      const anc = lcshTree.get(cand);
      if (anc && anc.length) {
        // Filter before the slice, so junk cannot be the only topic.
        const clean = anc.filter((a) => !isJunkTopic(a));
        if (!clean.length) continue;
        c.topics = clean.slice(0, 3);
        bfLcsh++;
        break;
      }
    }
  }
  console.log(
    `[dedupe] backfill: topics+=${bfTopics}, lcsh-topics+=${bfLcsh}`,
  );

  // The spine: the parent of each ESCO row and of each O*NET "child" row, and the spine topics (TAGGED_DEDUPED).
  const kept = canons.map((c) => ({ id: rows[c.idx].id, refs: c.refs }));
  const { parentOf, extraOf } = escoParents(kept);
  const rowOfRef = new Map(
    kept.flatMap((r) => r.refs.map((x) => [x, r.id] as const)),
  );
  const rowOf = (ref: string, why: string) => {
    const id = rowOfRef.get(ref);
    if (id === undefined) {
      throw new Error(
        `${ONET_LINKS.path}: expected a row for ${ref}, ${why}, received none. Stage dedupe drops a row only when each of its refs names a prompt that Claude refused (claude-refused); the files come from different runs: ${
          rerun(ONET_LINKS.path)
        }`,
      );
    }
    return id;
  };
  for (const { ref, link, target } of judged) {
    if (link !== "child") continue;
    const id = rowOf(ref, `an item with a "child" link`);
    const p = rowOf(target, `the ESCO parent of ${ref}`);
    const old = parentOf.get(id);
    if (old !== undefined && old !== p) {
      throw new Error(
        `${ONET_LINKS.path}: expected one parent for row ${id}, received ${old}, then ${p} from ${ref} child ${target}. Each judge gives each ref of a row one answer: ${
          rerun(ONET_LINKS.path)
        }`,
      );
    }
    parentOf.set(id, p);
  }
  // NOTE: A row that holds a Learning Commons sub-standard ("7.RP.A.2.c",
  // "2.CE.1c": its parent code and one lowercase letter) takes the row of its
  // parent code in the same framework as parent, when it has no parent yet
  // and holds no ESCO or O*NET ref: lcClashes keeps the two codes on two rows,
  // and the link shows the part under its whole. A row whose nodes name two
  // parent rows takes the one most nodes name, a tie to the smaller id; a
  // parent that would close a cycle is skipped. Alternative: a parent from every code prefix
  // ("1.OA.A.1" under the cluster "1.OA.A"). It hangs most standards under
  // a cluster row, which names a group of skills.
  {
    const PREFIX = "learningcommons:";
    const byCode = new Map<string, string[]>();
    for (const it of lc.items) {
      const k = `${it.framework}\t${it.code}`;
      (byCode.get(k) ?? byCode.set(k, []).get(k)!).push(it.id);
    }
    let given = 0, cycles = 0;
    for (const r of kept) {
      if (parentOf.has(r.id)) continue;
      if (r.refs.some((x) => /^(esco|onet):/.test(x))) continue;
      const votes = new Map<string, number>();
      for (const x of r.refs) {
        const it = x.startsWith(PREFIX) && lcItem.get(x.slice(PREFIX.length));
        const m = it && it.code.match(/^(.*\d)\.?[a-z]$/);
        if (!it || !m) continue;
        for (const id of byCode.get(`${it.framework}\t${m[1]}`) ?? []) {
          const p = rowOfRef.get(`${PREFIX}${id}`);
          if (p !== undefined && p !== r.id) {
            votes.set(p, (votes.get(p) ?? 0) + 1);
          }
        }
      }
      const p = [...votes].sort((a, b) =>
        b[1] - a[1] || (a[0] < b[0] ? -1 : 1)
      )[0]?.[0];
      if (p === undefined) continue;
      let q: string | undefined = p;
      for (let k = 0; q !== undefined && q !== r.id; k++) {
        if (k > kept.length) {
          throw new Error(
            `dedupe: expected a parent chain of at most ${kept.length} rows above ${p}, received a longer one. A cycle among the parents set before the Learning Commons sub-standards; check escoParents and the child links.`,
          );
        }
        q = parentOf.get(q);
      }
      if (q === r.id) {
        cycles++;
        continue;
      }
      parentOf.set(r.id, p);
      given++;
    }
    console.log(
      `[dedupe] ${given} Learning Commons sub-standard rows take the row of their parent code as parent; ${cycles} skipped on a cycle`,
    );
  }
  for (const [x, els] of onetTopics) {
    const id = rowOf(
      x,
      "an ESCO concept with O*NET element topics",
    );
    extraOf.set(id, [
      ...extraOf.get(id) ?? [],
      ...els.map((e) => rowOf(e, `an O*NET element topic of ${x}`)),
    ]);
  }

  // Conservation: no input id or ref vanishes, and each judge answer holds.
  {
    const canonOf = new Map(canons.map((c) => [rows[c.idx].id, c]));
    const live = new Set(canons.map((c) => rows[c.idx].id));
    const rowOfRef = new Map(
      canons.flatMap((c) => c.refs.map((x) => [x, rows[c.idx].id] as const)),
    );
    const rejected = new Set(rejectedRows.map(([x]) => x));
    const bad: string[] = [];
    for (const [d, k] of alias) {
      if (live.has(d) || !live.has(k)) {
        bad.push(`alias ${d} -> ${k} (dropped id live or canonical gone)`);
      }
    }
    for (const r of tagged) {
      if (
        !live.has(r.id) && !alias.has(r.id) &&
        !(r.refs.length && r.refs.every((x) => rejected.has(x)))
      ) bad.push(`row ${r.id} neither kept, aliased, nor rejected`);
      for (const x of r.refs) {
        if (!rowOfRef.has(x) && !rejected.has(x)) {
          bad.push(`ref ${x} of row ${r.id} on no row and not rejected`);
        }
      }
    }
    for (const { ref, link, target } of judged) {
      const at = rowOfRef.get(ref), to = rowOfRef.get(target);
      if (link === "same" ? at !== to : parentOf.get(at!) !== to) {
        bad.push(
          `${ONET_LINKS.path}: ${ref} ${link} ${target}, but the ref sits on ${at} with parent ${
            parentOf.get(at!)
          }, and the target on ${to}`,
        );
      }
    }
    const nones = [...links].filter(([, l]) => l.link === "none").map((
      [x],
    ) => x);
    for (const x of nones) {
      const at = rowOfRef.get(x);
      if (at === undefined) continue;
      const c = canonOf.get(at)!;
      if (parentOf.has(at) || c.refs.some((y) => y.startsWith("esco:"))) {
        bad.push(
          `${x} none, but its row ${at} has parent ${
            parentOf.get(at) ?? "none"
          } and refs ${c.refs.join(",")}`,
        );
      }
    }
    if (bad.length) {
      throw new Error(
        `dedupe: expected each id of ${TAGGED_RAW.path} kept, aliased to a kept row, or rejected with all its refs, each ref on a row or rejected, and each answer of ${ONET_LINKS.path} applied (same: one row; child: the target's row as parent; none: no parent and no ESCO ref), received ${bad.length} breaks, first ${
          bad.slice(0, 5).join("; ")
        }. A merge or parent step in stageDedupe (graph.ts) broke this.`,
      );
    }
  }

  // TAGGED_DEDUPED marks the stage complete, so it goes last.
  writeTables([
    [ALIASES, [...alias].map(([drop, keep]) => [drop, keep])],
    [DEDUPE_REJECTED, rejectedRows],
    [
      TAGGED_DEDUPED,
      canons.map((c) => {
        const r = rows[c.idx];
        return [
          r.id,
          r.title,
          r.description,
          c.sources.join(","),
          c.allTags.join(","),
          c.occs.join(","),
          c.topics.join(","),
          c.refs.join(","),
          parentOf.get(r.id) ?? "",
          [...new Set(extraOf.get(r.id))].join(","),
        ];
      }),
    ],
  ]);
}

// ---------- stage difficulty ----------

// K is difficulty 1 and grade 12 is 13.
const K_TO_12 = 12;
export function stageDifficulty() {
  const skills = readTable(TAGGED_DEDUPED);
  const vecs = normalizedEmbeddingsForSkills(skills.map((s) => s.id));

  const anchor = new Float32Array(skills.length);
  anchor.fill(Number.NaN);
  for (let i = 0; i < skills.length; i++) {
    const grades = tagGrades(skills[i].tags);
    // REVIEW: Every grade from K to 12 says "all grades": no anchor, and kNN
    // sets the band. Such a skill is a broad topic ("history") merged with
    // school standards, and the lowest grade would pin it at K. Alternative:
    // anchor at K, beside "count objects".
    const span = Math.max(...grades) - Math.min(...grades);
    if (grades.length && span < K_TO_12) {
      // The first grade that teaches it. A 3-12 span anchors at 3, not 12.
      anchor[i] = Math.min(...grades);
    }
  }
  // NOTE: Only official grades anchor the raw score. Alternative: also anchor
  // job zones. A job zone rates the preparation of an occupation, and zone 1
  // sat above grade 12 (decision, 10 Nov).
  const anchorIdxs: number[] = [];
  for (let i = 0; i < skills.length; i++) {
    if (!Number.isNaN(anchor[i])) anchorIdxs.push(i);
  }
  if (!anchorIdxs.length) {
    throw new Error(
      `difficulty: expected grade anchors, received none. Source: the grade:* tags of ${TAGGED_DEDUPED.path}. Fix: stage list must tag Learning Commons standards with their grades: deno run -A pipeline.ts list, then every later stage.`,
    );
  }

  console.log(`[difficulty] ${anchorIdxs.length} grade anchors`);

  const K = 15;
  const topicToAnchors = new Map<string, number[]>();
  for (let a = 0; a < anchorIdxs.length; a++) {
    const ai = anchorIdxs[a];
    for (const topic of skills[ai].topics.split(",")) {
      if (!topic) continue;
      let arr = topicToAnchors.get(topic);
      if (!arr) {
        arr = [];
        topicToAnchors.set(topic, arr);
      }
      arr.push(a);
    }
  }

  // The anchors that share a topic with skill i.
  const topicPool = (i: number) =>
    new Set(
      skills[i].topics.split(",").flatMap((t) => topicToAnchors.get(t) ?? []),
    );
  // NOTE: A skill scores its K nearest anchors of its topics, or of all when
  // no anchor shares a topic, through the IVF index. Alternative: a fixed
  // stride sample of each big pool. It needs no index, and it misses most of
  // the nearest anchors.
  const out = new Float32Array(skills.length);
  const unscored: string[] = [];
  {
    const anchorMat = new Float32Array(anchorIdxs.length * EMBED_DIM);
    const anchorDiff = new Float32Array(anchorIdxs.length);
    for (let a = 0; a < anchorIdxs.length; a++) {
      anchorMat.set(
        vecs.subarray(
          anchorIdxs[a] * EMBED_DIM,
          (anchorIdxs[a] + 1) * EMBED_DIM,
        ),
        a * EMBED_DIM,
      );
      anchorDiff[a] = anchor[anchorIdxs[a]];
    }
    const ivf = ivfIndex(anchorMat, anchorIdxs.length);
    for (let i = 0; i < skills.length; i++) {
      const q = vecs.subarray(i * EMBED_DIM, (i + 1) * EMBED_DIM);
      const pool = topicPool(i);
      const top = ivfTop(
        ivf,
        anchorMat,
        q,
        K,
        (a) => !pool.size || pool.has(a),
      );
      let num = 0, den = 0;
      for (const { score, idx } of top) {
        // REVIEW: Weight cos^8, so the nearest anchors dominate. At 93k it
        // lifts Kendall τ against the anchors from 0.73 to 0.85. Alternative:
        // cos^2, or 5 neighbors (τ 0.79). Neither thins the band-11 pile:
        // nothing anchors above grade 12, so a workplace or college skill
        // averages its high-school neighbors.
        const w = Math.max(0, score) ** 8;
        num += w * anchorDiff[idx];
        den += w;
      }
      if (den > 0) out[i] = num / den;
      else unscored.push(skills[i].id);
      if ((i + 1) % 5000 === 0) console.log(`  ${i + 1}/${skills.length}`);
    }
  }

  if (unscored.length) {
    throw new Error(
      `difficulty: expected each skill to have a grade anchor of positive cosine among its ${K} nearest, received ${unscored.length} with none, first "${
        unscored[0]
      }". Source: ${BUILD}/2_embeddings.bin. Fix: deno run -A pipeline.ts embed, then every later stage.`,
    );
  }
  writeTable(DIFFICULTY, skills.map((s, i) => [s.id, out[i].toFixed(4)]));
}
