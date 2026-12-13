import {
  ALIASES,
  BUILD,
  CACHE_PATH,
  type Cell,
  col,
  DEDUPE_REJECTED,
  DIFFICULTY,
  dot,
  DOWNWARD_LINKS,
  DOWNWARD_MAP,
  downwardHash,
  EMBED_DIM,
  embedBatch,
  ESCO_GROUP,
  escoRef,
  IDS,
  inWorkers,
  isJunkTopic,
  ivfIndex,
  ivfTop,
  type JudgeAnswer,
  LC_IDS,
  lcClashes,
  type LcNode,
  lcNode,
  LIGHTCAST_LINKS,
  LIGHTCAST_MAP,
  LIGHTCAST_MODEL,
  lightcastHash,
  lightcastItem,
  loadTsvCache,
  type NearestShare,
  need,
  normalize,
  normalizedEmbeddingsForSkills,
  ONET_LINKS,
  ONET_MAP,
  onetItem,
  onetTechRef,
  PATHOLOGICAL,
  type PickAnswer,
  PICKS,
  readCrosswalk,
  readCsv,
  readLearningCommons,
  readOnetLinks,
  readSeeds,
  readTable,
  readTree,
  readTsv,
  REFUSED,
  rerun,
  resumableClaude,
  type Schema,
  schoolRow,
  SIG_STOP,
  SKILL_LIST,
  slugify,
  spineApart,
  spineKind,
  STOPWORDS,
  stronglyConnected,
  TAGGED,
  Tagged,
  TAGGED_DEDUPED,
  TAGGED_RAW,
  tagGrades,
  tokenSig,
  TOPIC_REFS,
  writeStats,
  writeTable,
  writeTables,
} from "./lib.ts";
import { escoBroader, escoParents, prune } from "./prereq.ts";

// ---------- stage embed ----------

function embedSignature(v: Float32Array): string {
  let s = "";
  for (let k = 0; k < 16; k++) s += v[k].toFixed(3) + ",";
  return s;
}

// NOTE: The tag breadcrumb skips the tags that say nothing about the skill: a
// Lightcast type and desc:placeholder. A Lightcast title with no description
// then pads with its own title. Alternative: keep them. Then each such title
// embeds as "<title>. lightcast:Specialized Skill desc:placeholder", and its
// nearest ESCO skills in stage lightcast are noise (languages, theatre).
const tagHint = (tags: string, n: number) =>
  tags.split(",").filter((t) =>
    t && t !== "desc:placeholder" && !t.startsWith("lightcast:")
  ).join(" ").slice(0, n);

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

  // Duplicate-vector detection: nomic-embed-text collapses short inputs to near-identical vectors.
  // Group by 16-float signature, re-embed groups with >5 members using padded content.
  const bucket = new Map<string, number[]>();
  for (let i = 0; i < vecs.length; i++) {
    const sig = embedSignature(vecs[i]);
    const arr = bucket.get(sig);
    if (arr) arr.push(i);
    else bucket.set(sig, [i]);
  }
  const dupGroupsInitial = [...bucket.values()].filter((idxs) =>
    idxs.length > 5
  );
  console.log(
    `[embed] ${dupGroupsInitial.length} duplicate-vector groups before retry`,
  );

  let retried = 0;
  if (dupGroupsInitial.length > 0) {
    const retryIdxs: number[] = [];
    const retryContents: string[] = [];
    for (const idxs of dupGroupsInitial) {
      for (const i of idxs) {
        retryIdxs.push(i);
        const { title, description, tags } = skills[i];
        const d = description ? ` ${description}` : "";
        retryContents.push(
          `Skill: ${title}.${d} Context: ${
            tagHint(tags, 400) || title
          }. Topic: ${title}.`,
        );
      }
    }
    const retriedVecs = await embedBatch(retryContents, "embed-retry");
    for (let k = 0; k < retryIdxs.length; k++) {
      vecs[retryIdxs[k]] = retriedVecs[k];
    }
    retried = retryIdxs.length;
  }

  // Post-retry scan — anything still in a large duplicate group is pathological.
  bucket.clear();
  for (let i = 0; i < vecs.length; i++) {
    const sig = embedSignature(vecs[i]);
    const arr = bucket.get(sig);
    if (arr) arr.push(i);
    else bucket.set(sig, [i]);
  }
  const dupGroupsFinal = [...bucket.values()].filter((idxs) => idxs.length > 5);
  const pathological: string[] = [];
  for (const idxs of dupGroupsFinal) {
    for (const i of idxs) pathological.push(skills[i].id);
  }
  console.log(
    `[embed] ${dupGroupsFinal.length} duplicate-vector groups after retry; ${pathological.length} pathological skills`,
  );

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
  writeTables([
    [PATHOLOGICAL, pathological.map((id) => [id])],
    [`${BUILD}/2_embeddings.bin`, new Uint8Array(bin.buffer)],
    [IDS, skills.map((s) => [s.id])],
  ]);
  console.log(
    `[embed] ${skills.length} vectors, ${retried} re-embedded, in ${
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
          }". The O*NET files come from two releases: download one release again.`,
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

  const topicRefs = Deno.readTextFileSync(need(TOPIC_REFS)).split("\n")
    .filter((l) => l.length);
  // Retroactively filter topic refs by geographic/temporal patterns. Their embeddings are
  // already in the cache, so we keep them in-place but mark them as "poisoned" so they
  // are never matched.
  const topicPoisoned = new Uint8Array(topicRefs.length);
  let topicDropped = 0;
  for (let i = 0; i < topicRefs.length; i++) {
    if (TOPIC_BADCAT2.test(topicRefs[i])) {
      topicPoisoned[i] = 1;
      topicDropped++;
    }
  }
  console.log(
    `[tag] poisoned ${topicDropped}/${topicRefs.length} topic refs (geographic/temporal)`,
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
    const norm = s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/)
      .filter(Boolean);
    for (const w of norm) {
      if (w.length < 4) continue;
      if (TAG_STOP.has(w)) continue;
      out.add(w);
      // singular/plural normalization: add stem without trailing s
      if (w.length >= 5 && w.endsWith("s") && !w.endsWith("ss")) {
        out.add(w.slice(0, -1));
      }
    }
    return out;
  };
  const skillToks = skills.map((s) => tokenize(`${s.title} ${s.description}`));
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
    poisoned?: Uint8Array,
  ) => {
    const out: { idx: number; score: number }[][] = new Array(skills.length);
    const refHits = new Int32Array(refs.length);
    const refToks = refs.map(tokenize);
    // REVIEW: An inverted index from token to refs finds the refs that share a
    // token with a skill, so the loop no longer tests every ref. Alternative:
    // the all-pairs Set lookups. They cost about 392k × 9k lookups at CSP scale.
    const tokToRefs = new Map<string, number[]>();
    for (let r = 0; r < refs.length; r++) {
      if (poisoned && poisoned[r]) continue;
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
      const top: { idx: number; score: number }[] = [];
      for (const r of touched) {
        const pass = rareHit[r] === 1 || hits[r] >= 2;
        hits[r] = 0;
        rareHit[r] = 0;
        if (!pass) continue;
        let s = 0;
        const rOff = r * EMBED_DIM;
        for (let d = 0; d < EMBED_DIM; d++) {
          s += skillVecs[sOff + d] * refMat[rOff + d];
        }
        if (s < th) continue;
        if (top.length < keep) {
          top.push({ idx: r, score: s });
          top.sort((a, b) => a.score - b.score);
        } else if (s > top[0].score) {
          top[0] = { idx: r, score: s };
          top.sort((a, b) => a.score - b.score);
        }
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
    topicPoisoned,
  );
  const topicMask = pruneMask(topicPass.refHits, "topic");

  const directEsco = parseEscoSkillOccupations();
  const directOnet = parseOnetSkillOccupations();
  const directEscoTopics = parseEscoSkillTopics();
  const DIRECT_OCC_CAP = 3, DIRECT_TOPIC_CAP = 3;

  // A hex suffix marks an overflow-hashed ESCO title.
  const HEX_SUFFIX_RE = /-[a-f0-9]{6}$/;

  type Picked = { slug: string; score: number };
  // Direct slugs not yet picked go first at score 1.0, then the cap applies.
  const withDirect = (
    picked: Picked[],
    direct: string[],
    cap: number,
  ): Picked[] => {
    const existing = new Set(picked.map((p) => p.slug));
    return [
      ...direct.filter((sl) => !existing.has(sl)).map((slug) => ({
        slug,
        score: 1.0,
      })),
      ...picked,
    ].slice(0, cap);
  };
  const pickedOccs: Picked[][] = new Array(skills.length);
  const pickedTopics: Picked[][] = new Array(skills.length);

  for (let i = 0; i < skills.length; i++) {
    const s = skills[i];
    // NOTE: Occupations come only from the source (ESCO, O*NET, Skills
    // England). Alternative: an embedding match. It was right on 34 of 50
    // sampled band 11+ assignments.
    let occs: Picked[] = [];

    // TODO: A topic holds skills on one subject, in a size a learner can
    // finish. Badges (readme TODO) need this first. Fact (8 Dec): 3,262 of
    // 6,965 topics hold 10 to 100 skills, and they cover 20.7% of skills;
    // deciles p50 22, p90 274, max 10,348 (`problem-solving`, class other,
    // whitelisted past the finalize cap). In 50-skill samples, about 2 of
    // `differential-equations-numerical-solutions`, 10 of
    // `image-processing-digital-techniques`, and 20 of `colors` belong. The
    // ref "Differential equations--Numerical solutions" matches any "solve …
    // equations" skill at 0.62–0.67, just over TOPIC_TH 0.62. IDF_MAX (about
    // 6.5k hits) and finalize MAX_FREQ (about 4.7k) are far above 100. The
    // dedupe backfill no longer cascades (8 Dec); offline that cut the max to
    // 4,888 but left the 10–100 share at 21%.
    //   1. Cap the hits of each topic ref near 100 in pruneMask, or raise
    //      TOPIC_TH. Rerun oversamplePass (432k skills × 9.9k refs) offline,
    //      and print the deciles, the 10–100 share, and skills with no topic.
    //   2. Keep the variant that raises the 10–100 share most without adding
    //      more than 20k skills with no topic.
    let topics: Picked[] = topicPass.out[i]
      .filter((r) => topicMask[r.idx])
      .map((r) => ({ slug: slugify(topicRefs[r.idx]), score: r.score }))
      .filter((p) => !!p.slug && p.slug !== s.id);

    const wordCount = s.title.split(/\s+/).filter((w) => w.length > 1).length;
    if (wordCount <= 2) {
      const titleToks = new Set(
        slugify(s.title).split("-").filter((w) => w.length >= 4),
      );
      topics = topics.filter((p) => {
        for (const tok of p.slug.split("-")) {
          if (tok.length >= 4 && titleToks.has(tok)) return true;
        }
        return false;
      });
    }
    {
      const seen = new Map<string, number>();
      for (const p of topics) {
        seen.set(p.slug, Math.max(seen.get(p.slug) ?? 0, p.score));
      }
      topics = [...seen.entries()].map(([slug, score]) => ({ slug, score }))
        .sort((a, b) => b.score - a.score).slice(0, TOPIC_K);
    }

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
    // Skills England names a statement's occupations in occupation:* tags.
    const tagOccs = s.tags.split(",").filter((t) => t.startsWith("occupation:"))
      .map((t) => t.slice("occupation:".length));
    if (tagOccs.length) {
      occs = withDirect(
        occs,
        tagOccs.slice(0, DIRECT_OCC_CAP),
        DIRECT_OCC_CAP,
      );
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
    pickedOccs[i] = occs;
    pickedTopics[i] = topics;
  }

  const rows: string[][] = [];
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i];
    const occSlugs = pickedOccs[i].map((p) => p.slug);
    const topicSlugs = pickedTopics[i].map((p) => p.slug);
    if (topicSlugs.includes(s.id)) {
      throw new Error(
        `tag: expected no topic of ${s.id} to be its own id, received ${
          topicSlugs.join(",")
        }. A topic source in stageTag (graph.ts) skips the self filter; add it there.`,
      );
    }
    rows.push([
      s.id,
      s.title,
      s.description,
      s.sources,
      s.tags,
      occSlugs.join(","),
      topicSlugs.join(","),
      s.refs.join(","),
    ]);
  }
  // A stale deduped file would let later stages skip the new tags.
  // Remove it first, so a crash never leaves a new raw file beside an old one.
  try {
    Deno.removeSync(TAGGED);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  writeTable(TAGGED_RAW, rows);
}

// ---------- stage onet ----------

// NOTE: Each O*NET DWA, task, tool, and technology gets ONET_K candidate ESCO
// skills by embedding, in tiers: for a task, the ESCO concepts its DWAs map
// onto and their narrower concepts (at most ONET_DWA_K); then the skills of
// the ESCO occupations that the crosswalk joins to the item's O*NET
// occupations; then the whole spine, only when the tiers above fill fewer
// than ONET_K. Alternative: the whole spine for every item. It loses the
// occupational context that tells "maintain records" in nursing from the same
// words in accounting. Alternative: always reserve slots for the whole spine.
// Then every prompt pays for spine candidates that an occupation pool already
// beats.
const ONET_K = 10;
const ONET_DWA_K = 4;
// Context lines of a prompt: occupation titles, and the tool and software
// commodities of a task's occupations.
const ONET_OCCS_SHOWN = 3;
const ONET_TOOLS_SHOWN = 15;
// NOTE: A tool or technology that matches no ESCO concept becomes a row only
// when ONET_RARE_MIN or more occupations list it: one or two listings name a
// niche product ("AdSense Tracker"), not a skill a learner plans for. 1,252
// of 8,785 technologies and 2,358 of 4,127 tool commodities reach 3.
// Alternative: a row for every one. It adds about 9,000 rows that each pay
// for prompts in stage prereq.
export const ONET_RARE_MIN = 3;
// NOTE: Importance 3 of 5 ("important") is the bar of an element's topic, as
// in the crosswalk condition of stage status.
const ONET_IMPORTANT = 3;

type OnetKind = "dwa" | "task" | "tool" | "tech";
const ONET_KIND_NAME: Record<OnetKind, string> = {
  dwa: "detailed work activity",
  task: "occupational task",
  tool: "tool",
  tech: "software or technology",
};

const ONET_PROMPT =
  `You map an item from O*NET, the US occupational database, onto ESCO, the European skills taxonomy. Choose the one candidate that fits best, and label the relation:
- same: the candidate names the same skill, knowledge, or tool use, at the same scope.
- child: the item is a narrower part or a specific case of the candidate, or a specific tool or product that the candidate's skill uses.
- none: no candidate is the same as the item or broader than it.
Answer "same N" or "child N", where N is the candidate's number, or "none".`;

// "same N" and "child N" for candidate N.
const numbered = (labels: string[], from: number, to: number) =>
  labels.flatMap((l) =>
    Array.from({ length: to - from + 1 }, (_, i) => `${l} ${from + i}`)
  );

// ---------- Claude judge (stages onet and lightcast) ----------

// NOTE: One field holds the label and the candidate, so a reply cannot pair
// "none" with a candidate or "child" with none. Alternative: two fields. Claude
// paired them wrongly in 24 of 14,999 O*NET replies, and 13 again on a rerun.
const judgeSchema = (options: string[]) => ({
  type: "object",
  properties: {
    answer: { type: "string", enum: ["none", ...options] },
  },
  required: ["answer"],
  additionalProperties: false,
});

// The reply of stages onet and lightcast: one option, or "none".
const oneAnswer = (options: string[]) => ({
  schema: judgeSchema(options),
  parse: (raw: string, j: { options: Record<string, string> }) =>
    judgeAnswer(raw, j.options),
  refused: () => REFUSED,
  numPredict: 30,
});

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

// A judge's paid cache: its path, and its rows with typed answers.
type JudgeCache<A> = {
  path: string;
  read: () => { ref: string; answer: A }[];
};
const judgeCache = <A>(
  t: { path: string },
  read: () => { ref: string; answer: A }[],
): JudgeCache<A> => ({ path: t.path, read });
type JudgeItem = { id: string; refs: string[] };
type JudgeJob = {
  it: JudgeItem;
  kind: string;
  text: string;
  options: Record<string, string>;
};

// Drops the stale rows of a judge's paid cache: those whose ref or target is
// gone, or whose answer no longer fits (`keep` false). Throws on a row it
// cannot read: a prune never deletes a paid answer by guess.
function judgePrune<A>(
  t: Schema<{ ref: Cell<string>; answer: Cell<A> }>,
  stage: string,
  keep: (ref: string, answer: A) => boolean,
  why: string,
) {
  prune(t, (ref, v) => {
    if (t.columns.ref.parse(ref) === undefined) {
      throw new Error(
        `${t.path}: expected each ref as ${t.columns.ref.as}, received "${ref}". Delete that row, then rerun stage ${stage}: it asks again for the row's ref.`,
      );
    }
    const a = t.columns.answer.parse(v);
    if (a === undefined) {
      throw new Error(
        `${t.path}: expected the answer of ${ref} as ${t.columns.answer.as}, received "${v}". Delete that row, then rerun stage ${stage}: it asks again for that ref.`,
      );
    }
    return keep(ref, a);
  }, why);
}

// NOTE: A judge asks once per row of 1_skills.tsv, and each ref of the row
// takes that answer. Stage list folds items of one text into one row, so its
// refs name one skill. Alternative: ask once per ref. Two refs of a row can
// then get two answers, and stage dedupe merges two ESCO concepts or rewrites
// the parent of an ESCO row.
function rowAnswers<A>(
  map: JudgeCache<A>,
  items: JudgeItem[],
  stage: string,
): Map<string, A> {
  // The cache value of each ref, as written: two refs agree when it does.
  const raw = loadTsvCache(map.path);
  if (!raw.size) return new Map();
  const cached = new Map(map.read().map((r) => [r.ref, r.answer]));
  const out = new Map<string, A>();
  for (const it of items) {
    const got = it.refs.flatMap((r) => {
      const a = cached.get(r);
      return a ? [{ r, a }] : [];
    });
    if (new Set(got.map((g) => raw.get(g.r))).size > 1) {
      throw new Error(
        `${map.path}: expected one answer for the refs of row ${it.id}, received ${
          got.map((g) => `${g.r} ${raw.get(g.r)}`).join("; ")
        }. Stage ${stage} asks once per row. Delete the cache rows of the refs whose answer is wrong, then rerun stage ${stage}.`,
      );
    }
    if (got.length) { for (const r of it.refs) out.set(r, got[0].a); }
  }
  return out;
}

// Asks Claude the jobs whose row has no cached answer, unless SKIP_LLM=1, and
// returns the answer of each ref of `items`. Throws when a job's row still has
// none. A job's cache key is the first ref of its row with the prefix `key`
// ("lightcast:"): a row can hold refs of other sources. `what` names the refs
// in the error. `schema` constrains each reply, `parse` turns it into a cache
// value, or "" to reject it, and `refused` gives the cache value of a prompt
// that Claude refused JUDGE_REFUSAL_ASKS times.
async function judge<A, J extends JudgeJob>(
  stage: string,
  label: string,
  map: JudgeCache<A>,
  key: string,
  items: JudgeItem[],
  jobs: J[],
  reply: {
    schema: Record<string, unknown>;
    parse: (raw: string, job: J) => string;
    refused: (job: J) => string;
    // Default: resumableClaude's GEN_MODEL, with numPredict.
    model?: string;
    numPredict: number;
  },
  what: string,
): Promise<Map<string, A>> {
  const skip = Deno.env.get("SKIP_LLM") === "1";
  const keyOf = (j: J) => {
    const k = j.it.refs.find((r) => r.startsWith(key));
    if (k === undefined) {
      throw new Error(
        `${SKILL_LIST.path}: expected a ${key} ref on row ${j.it.id}, received ${
          j.it.refs.join(",")
        }. Stage ${stage} asks once per row and keys the answer on that ref. ${
          rerun(SKILL_LIST.path)
        }`,
      );
    }
    return k;
  };
  const known = rowAnswers(map, items, stage);
  const asked = jobs.flatMap((j) =>
    known.has(keyOf(j)) ? [] : [{ ...j, id: keyOf(j) }]
  );
  if (skip) console.log(`[${stage}] SKIP_LLM=1: using the existing cache only`);
  else if (asked.length) {
    await resumableClaude(label, map.path, asked, (t) => t.text, {
      ...(reply.model
        ? { model: reply.model }
        : { numPredict: reply.numPredict }),
      schema: reply.schema,
      parse: reply.parse,
      refused: reply.refused,
    });
  }
  const a = rowAnswers(map, items, stage);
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
      `${map.path}: expected an answer for each row of ${what} refs, received none for ${missing.length} (${
        [...n].map(([k, v]) => `${v} ${k}`).join(", ")
      }), first ${missing[0]}. ${
        skip
          ? `SKIP_LLM=1 asks no prompt: run stage ${stage} without it (it pays for the prompts), or restore the cache: jj restore ${map.path}`
          : `Claude rejected these answers: rerun stage ${stage}, and it asks again.`
      }`,
    );
  }
  return a;
}

// Maps each O*NET DWA, task, tool, and technology onto the ESCO spine with a
// Claude judge (ONET_MAP), DWAs first, then writes what later stages apply
// (ONET_LINKS): the same/child/none links, the rare drops, and the O*NET
// element topics of each ESCO concept.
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
      : tags.includes("onet:task")
      ? "task"
      : tags.includes("onet:tool")
      ? "tool"
      : tags.includes("onet:tech")
      ? "tech"
      : null;
  const items = list.flatMap((r) => {
    const kind = kindOf(r.tags.split(","));
    return kind && onetItem(r.refs) ? [{ ...r, kind }] : [];
  });

  // O*NET occupations of each item, and each occupation's tools.
  const tsv = (path: string, cols: string[]) => {
    const rows = readTsv(path);
    const is = cols.map((c) => col(rows, c, path));
    return rows.slice(1).map((r) => is.map((i) => r[i]?.trim() ?? ""));
  };
  const add = <K, V>(m: Map<K, V[]>, k: K, v: V) =>
    (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  const occsOf = new Map<string, string[]>(); // O*NET id → SOC codes
  const dwasOfTask = new Map<string, string[]>();
  for (
    const [code, id] of tsv("data/onet/Task Statements.txt", [
      "O*NET-SOC Code",
      "Task ID",
    ])
  ) {
    add(occsOf, id, code);
  }
  for (
    const [code, task, dwa] of tsv("data/onet/Tasks to DWAs.txt", [
      "O*NET-SOC Code",
      "Task ID",
      "DWA ID",
    ])
  ) {
    add(occsOf, dwa, code);
    add(dwasOfTask, task, dwa);
  }
  const toolsOf = new Map<string, string[]>(); // SOC code → commodity titles
  for (
    const [code, commodity, title] of tsv("data/onet/Tools Used.txt", [
      "O*NET-SOC Code",
      "Commodity Code",
      "Commodity Title",
    ])
  ) {
    add(occsOf, `tool/${commodity}`, code);
    add(toolsOf, code, title);
  }
  for (
    const [code, ex, title] of tsv("data/onet/Technology Skills.txt", [
      "O*NET-SOC Code",
      "Example",
      "Commodity Title",
    ])
  ) {
    add(occsOf, onetTechRef(ex.toLowerCase()).slice(5), code);
    add(toolsOf, code, title);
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
  // The narrower ESCO skills of each ESCO concept.
  const narrower = new Map<number, number[]>();
  for (const [c, bs] of escoBroader()) {
    const ci = escoIdx.get(c);
    if (ci === undefined) continue;
    for (const b of bs) {
      const bi = escoIdx.get(b.ref);
      if (bi !== undefined) add(narrower, bi, ci);
    }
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
  const candidates = (i: number, codes: string[], first: number[]) => {
    const q = nE + i;
    const out: number[] = [];
    const take = (xs: number[], upTo: number) => {
      for (const x of xs) {
        if (out.length >= upTo) return;
        if (!out.includes(x)) out.push(x);
      }
    };
    take(rank(q, first), ONET_DWA_K);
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
    const tools = it.kind === "task"
      ? [...new Set(codes.flatMap((c) => toolsOf.get(c) ?? []))].slice(
        0,
        ONET_TOOLS_SHOWN,
      )
      : [];
    return `${ONET_PROMPT}\n\nItem (${ONET_KIND_NAME[it.kind]}): ${it.title}${
      it.description ? `\nDescription: ${it.description.slice(0, 300)}` : ""
    }${
      titles.length
        ? `\nOccupations: ${titles.join("; ")}${
          more ? ` and ${more} more` : ""
        }`
        : ""
    }${
      tools.length
        ? `\nTools and software of these occupations: ${tools.join("; ")}`
        : ""
    }\n\nCandidates:\n${
      cands.map((c, k) =>
        `${k + 1}. ${esco[c].title}${
          esco[c].description ? ` — ${esco[c].description.slice(0, 150)}` : ""
        }`
      ).join("\n")
    }`;
  };

  // A cached answer is stale when its O*NET ref or its ESCO concept is gone.
  const refsNow = new Set(items.flatMap((it) => it.refs));
  judgePrune(
    ONET_MAP,
    "onet",
    (ref, a) => refsNow.has(ref) && (!("target" in a) || escoIdx.has(a.target)),
    "a gone O*NET ref or ESCO concept",
  );
  const ask = async (kinds: OnetKind[], firstOf: (i: number) => number[]) => {
    const jobs = items.flatMap((it, i) => {
      if (!kinds.includes(it.kind)) return [];
      const codes = codesOf(it);
      const c = candidates(i, codes, firstOf(i));
      return [{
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
      }];
    });
    const chars = jobs.reduce((n, j) => n + j.text.length, 0);
    console.log(
      `[onet] ${kinds.join(", ")}: ${jobs.length} prompts for ${
        jobs.reduce((n, j) => n + j.it.refs.length, 0)
      } refs, ${
        Math.round(chars / Math.max(1, jobs.length))
      } characters each on average; ${
        jobs.filter((j) => j.spine).length
      } search the whole spine`,
    );
    const answers = await judge(
      "onet",
      `onet:${kinds.join("+")}`,
      judgeCache(ONET_MAP, () => readTable(ONET_MAP)),
      "onet:",
      items,
      jobs,
      oneAnswer(numbered(["same", "child"], 1, ONET_K)),
      `O*NET ${kinds.join(", ")}`,
    );
    return { jobs, answers };
  };

  const { answers: a1 } = await ask(["dwa", "tool", "tech"], () => []);
  const viaDwas = (i: number) =>
    items[i].refs.flatMap((ref) =>
      (dwasOfTask.get(ref.slice(5)) ?? []).flatMap((d) => {
        const ans = a1.get(`onet:${d}`);
        const x = ans && "target" in ans ? escoIdx.get(ans.target) : undefined;
        return x === undefined ? [] : [x, ...narrower.get(x) ?? []];
      })
    );
  const { jobs: tasks, answers: a } = await ask(["task"], viaDwas);
  const unaided =
    tasks.filter((j) =>
      candidates(items.indexOf(j.it), codesOf(j.it), []).spine
    ).length;
  console.log(
    `[onet] tasks: ${unaided} would search the whole spine without their DWAs, ${
      tasks.filter((j) => j.spine).length
    } do`,
  );

  // Links, and the occupations behind each ESCO concept that items map onto.
  const links: string[][] = [];
  const occsOfEsco = new Map<string, Set<string>>();
  for (const it of items) {
    const codes = codesOf(it);
    for (const ref of it.refs) {
      const ans = a.get(ref)!;
      if (!("target" in ans)) {
        const rare = (it.kind === "tool" || it.kind === "tech") &&
          codes.length < ONET_RARE_MIN;
        links.push([
          ref,
          ans.label === REFUSED ? REFUSED : rare ? "rare" : "none",
          "",
        ]);
        continue;
      }
      links.push([ref, ans.label, ans.target]);
      const s = occsOfEsco.get(ans.target) ??
        occsOfEsco.set(ans.target, new Set()).get(ans.target)!;
      for (const c of codes) s.add(c);
    }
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
          `${path}: expected importance 1 to 5 for ${code} ${el}, received "${v}". Re-download O*NET: deno run -A data/download.ts`,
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
    } rare=${count("rare")} ${REFUSED}=${count(REFUSED)} topics=${
      count("topic")
    } → ${ONET_LINKS.path}`,
  );
}

// ---------- stage lightcast ----------

// NOTE: Each Lightcast skill gets three kinds of candidate: the LIGHTCAST_K
// ESCO skills nearest it by embedding over the whole spine; the
// LIGHTCAST_ONET_K nearest O*NET rows that stage onet put under those ESCO
// skills (child); and the ESCO skill groups nearest it, ISCED-F fields
// included (LIGHTCAST_GROUPS). Lightcast names no occupation, so no tier of
// occupation context comes first, as in stage onet.
// NOTE: LIGHTCAST_K is 10. On the 200 gold rows (10 Dec trial, Haiku 5.5),
// K=10 with the new prompt agrees on 79/200; K=30 agrees on 58/200, though its
// candidates hold the gold target for 82% of rows against 73%. Alternative:
// K=30. More candidates pull the judge off the right parent, and each prompt
// costs twice as much.
const LIGHTCAST_K = 10;
const LIGHTCAST_ONET_K = 5;
// NOTE: A Lightcast skill may be the same as an O*NET row, and no child of
// one. Lightcast and the O*NET technology examples often name one product
// ("Microsoft Excel"), and stage dedupe merges neither by embedding, so
// without "same" two rows hold one skill. Alternative: a child of an O*NET row
// too. Then a third tree level hangs on a row that stage finalize can drop as
// class area, and finalize must keep every row that is a parent.
// NOTE: Skill groups sit in every prompt, as candidates for "child" only, so a
// skill that no ESCO skill holds still gets a parent in the same prompt: each
// skill falls in one of ESCO's 420 skill groups or 220 ISCED-F fields. So
// "none" means that not even a group holds the skill, and the row keeps no
// parent, as any row outside the spine: most such names are no skill a
// learner plans for (a bare product code, a mislabel). The share condition
// of stage status counts each "none", so a retrieval miss or a strict judge
// shows there. Alternative: a second pass, against groups only,
// for each "none" skill. It pays a second prompt for each one. Alternative:
// the nearest candidate by embedding as the parent of a "none" skill. It
// overrules the judge, which found no candidate that holds the skill.
const LIGHTCAST_GROUPS = ["A", "B", "C"];
const LIGHTCAST_OPTIONS = [
  ...numbered(["same", "child"], 1, LIGHTCAST_K),
  ...numbered(["same"], LIGHTCAST_K + 1, LIGHTCAST_K + LIGHTCAST_ONET_K),
  ...LIGHTCAST_GROUPS.map((g) => `child ${g}`),
];

// NOTE: The prompt says that a synonym is "same", that a group is a last
// resort, and that the description ranks below the name. Claude Opus labelled
// data/_gold_lightcast.tsv so; the judge called 11 synonyms "child", chose a
// group or ISCED-F field in 20 rows (19 against the gold), and trusted 2 wrong
// descriptions from build/1b_infill.tsv.
const LIGHTCAST_PROMPT =
  `You map a skill from Lightcast, a taxonomy of the skills that US job postings name, onto ESCO, the European skills taxonomy. Choose the one candidate that fits best, and label the relation:
- same: the candidate names the same skill, knowledge, or tool, at the same scope. A synonym, an exact equivalent, another spelling, or a name in the candidate's "also" list is the same.
- child: the skill is a narrower part or a specific case of the candidate, or a specific tool or product that the candidate's skill uses. Choose the narrowest candidate that holds the skill.
- none: no candidate is the same as the skill or broader than it.
A skill group (a letter) is a last resort: choose one only when no ESCO skill or O*NET item is the same as the skill, and no ESCO skill holds it.
A machine wrote the skill's description, and it can be wrong. When the description and the skill's name disagree, trust the name.
Answer "same N" or "child N" for ESCO skill N, "same N" for O*NET item N, "child X" for skill group X, or "none".`;

// The altLabels of each ESCO skill, "; " joined, cut at the last whole label
// within LIGHTCAST_ALT_MAX characters.
// NOTE: LIGHTCAST_ALT_MAX is 120 characters, about 4 labels: 30 candidates
// then add at most 3,600 characters to a prompt. Alternative: every label.
// Some concepts list 20 or more, and the prompt doubles.
const LIGHTCAST_ALT_MAX = 120;
const ESCO_SKILLS_CSV = "data/esco/skills_en.csv";
function escoAltLabels(): Map<string, string> {
  const rows = readCsv(ESCO_SKILLS_CSV);
  const iUri = col(rows, "conceptUri", ESCO_SKILLS_CSV),
    iAlt = col(rows, "altLabels", ESCO_SKILLS_CSV);
  const out = new Map<string, string>();
  rows.slice(1).forEach((r, k) => {
    let alt = "";
    for (const l of r[iAlt].split("\n").map((l) => l.trim())) {
      if (!l) continue;
      const next = alt ? `${alt}; ${l}` : l;
      if (next.length > LIGHTCAST_ALT_MAX) break;
      alt = next;
    }
    out.set(escoRef(r[iUri], `${ESCO_SKILLS_CSV}:${k + 2}`), alt);
  });
  return out;
}

type ListRow = ReturnType<
  typeof readTable<(typeof SKILL_LIST)["columns"]>
>[number];

// The prompt of each Lightcast item of `items`, with its candidates and its
// options, and the O*NET refs that stage onet put under an ESCO skill.
export async function lightcastJobs(list: ListRow[], items: ListRow[]) {
  const kind = (r: { tags: string; refs: string[] }) =>
    spineKind({ tags: r.tags.split(","), refs: r.refs });
  const escoOf = (r: { refs: string[] }) =>
    r.refs.find((x) => x.startsWith("esco:"))!;
  const esco = list.filter((r) => kind(r) === "esco");
  const groups = list.filter((r) => kind(r) === "group");
  const alt = escoAltLabels();

  // The O*NET rows under each ESCO skill, one candidate per row.
  const rowOfRef = new Map(
    list.flatMap((r) => r.refs.map((x) => [x, r] as const)),
  );
  const onetRows: { row: ListRow; ref: string; under: string }[] = [];
  const onetRefs = new Set<string>();
  const onetSeen = new Set<string>();
  const onetUnder = new Map<string, number[]>();
  for (const [ref, { link, target }] of readOnetLinks().of) {
    if (link !== "child") continue;
    const row = rowOfRef.get(ref);
    if (!row) {
      throw new Error(
        `${ONET_LINKS.path}: expected a row of ${SKILL_LIST.path} for ${ref}, received none. The files come from different runs: ${
          rerun(ONET_LINKS.path)
        }`,
      );
    }
    onetRefs.add(ref);
    if (onetSeen.has(row.id)) continue;
    onetSeen.add(row.id);
    (onetUnder.get(target) ?? onetUnder.set(target, []).get(target)!)
      .push(onetRows.length);
    onetRows.push({ row, ref, under: target });
  }

  const nE = esco.length, nG = groups.length, nO = onetRows.length;
  const vecs = normalizedEmbeddingsForSkills([
    ...esco.map((r) => r.id),
    ...groups.map((r) => r.id),
    ...onetRows.map((o) => o.row.id),
    ...items.map((r) => r.id),
  ]);
  // NOTE: An exact cosine scan picks the LIGHTCAST_K ESCO skills, the items
  // split across one worker per core. Alternative: the IVF index (ivfTop) of
  // stages onet, downward, and prereq. It costs about 1/4 of the scan's CPU
  // time, but its top 10 missed the gold target of 3 of 200 gold rows (exact
  // 152/200, IVF 149/200). On the Mac, lightcastJobs takes 60 s with the scan
  // on every core, and 96 s with the index on one.
  const nQ = nE + nG + nO;
  const top = new Int32Array(
    new SharedArrayBuffer(items.length * LIGHTCAST_K * 4),
  );
  const of = Math.max(1, Math.min(navigator.hardwareConcurrency, items.length));
  await inWorkers(
    Array.from({ length: of }, (_, w): NearestShare => ({
      job: "nearest",
      mat: vecs.subarray(0, nE * EMBED_DIM),
      labels: vecs.subarray(nQ * EMBED_DIM),
      floor: -Infinity,
      k: LIGHTCAST_K,
      nearest: top,
      w,
      of,
    })),
    "lightcast",
    "the nearest ESCO skills",
  );
  const ranked = (q: number, xs: number[]) =>
    xs.map((j) => ({ j, sc: dot(vecs, q * EMBED_DIM, vecs, j * EMBED_DIM) }))
      .sort((a, b) => b.sc - a.sc || a.j - b.j).map((c) => c.j);
  // NOTE: Skill groups are unique by title: ISCED-F repeats a field title
  // ("... not further defined") under several codes, and the repeats filled
  // a slot in 89 of 194 sampled prompts. The nearest of a title stands for
  // it. Alternative: more slots. It pays for the repeats.
  const groupTitle = (g: number) => groups[g].title.toLowerCase();
  const jobs = await Promise.all(items.map(async (it, i) => {
    const q = nQ + i;
    const skills = [...top.subarray(i * LIGHTCAST_K, (i + 1) * LIGHTCAST_K)]
      .filter((s) => s >= 0);
    const onet = ranked(
      q,
      skills.flatMap((s) =>
        (onetUnder.get(escoOf(esco[s])) ?? []).map((o) => nE + nG + o)
      ),
    ).slice(0, LIGHTCAST_ONET_K).map((j) => j - nE - nG);
    const grps: number[] = [];
    for (const j of ranked(q, groups.map((_, g) => nE + g))) {
      if (grps.length === LIGHTCAST_GROUPS.length) break;
      const g = j - nE;
      if (!grps.some((h) => groupTitle(h) === groupTitle(g))) grps.push(g);
    }
    const options: Record<string, string> = {};
    skills.forEach((s, k) => {
      for (const l of ["same", "child"]) {
        options[`${l} ${k + 1}`] = `${l} ${escoOf(esco[s])}`;
      }
    });
    onet.forEach((o, k) => {
      options[`same ${LIGHTCAST_K + 1 + k}`] = `same ${onetRows[o].ref}`;
    });
    grps.forEach((g, k) => {
      options[`child ${LIGHTCAST_GROUPS[k]}`] = `child ${escoOf(groups[g])}`;
    });
    const type = it.tags.split(",").find((t) => t.startsWith("lightcast:"))
      ?.slice(10).toLowerCase();
    if (!type) {
      throw new Error(
        `${SKILL_LIST.path}: expected a lightcast:<type> tag on row ${it.id}, received "${it.tags}". ${
          rerun(SKILL_LIST.path)
        }`,
      );
    }
    const desc = (d: string, n: number) => d ? ` — ${d.slice(0, n)}` : "";
    const also = (s: number) => {
      const a = alt.get(escoOf(esco[s]));
      return a ? ` (also: ${a})` : "";
    };
    const text = `${LIGHTCAST_PROMPT}\n\nSkill (${type}): ${it.title}${
      it.description ? `\nDescription: ${it.description.slice(0, 300)}` : ""
    }\n\nESCO skills:\n${
      skills.map((s, k) =>
        `${k + 1}. ${esco[s].title}${also(s)}${desc(esco[s].description, 150)}`
      ).join("\n")
    }${
      onet.length
        ? `\n\nO*NET items filed under these ESCO skills:\n${
          onet.map((o, k) =>
            `${LIGHTCAST_K + 1 + k}. ${onetRows[o].row.title} (under ${
              skills.findIndex((s) => escoOf(esco[s]) === onetRows[o].under) +
              1
            })`
          ).join("\n")
        }`
        : ""
    }\n\nSkill groups:\n${
      grps.map((g, k) => `${LIGHTCAST_GROUPS[k]}. ${groups[g].title}`).join(
        "\n",
      )
    }`;
    const hash = await lightcastHash(it);
    return { it, kind: "skill", options, text, hash };
  }));
  return { jobs, onetRefs };
}

// The reply of stage lightcast: one option, or "none", after the hash of the
// skill text that its prompt showed.
export const lightcastReply = {
  ...oneAnswer(LIGHTCAST_OPTIONS),
  model: LIGHTCAST_MODEL,
  parse: (
    raw: string,
    j: { options: Record<string, string>; hash: string },
  ) => {
    const v = judgeAnswer(raw, j.options);
    return v && `${j.hash} ${v}`;
  },
  refused: (j: { hash: string }) => `${j.hash} ${REFUSED}`,
};

// Maps each Lightcast skill that no ESCO concept holds onto the spine with a
// Claude judge (LIGHTCAST_MAP), then writes the link of each Lightcast ref of
// a list row for stage dedupe (LIGHTCAST_LINKS).
export async function stageLightcast() {
  const list = readTable(SKILL_LIST);
  const kind = (r: { tags: string; refs: string[] }) =>
    spineKind({ tags: r.tags.split(","), refs: r.refs });
  const escoOf = (r: { refs: string[] }) =>
    r.refs.find((x) => x.startsWith("esco:"))!;
  const esco = list.filter((r) => kind(r) === "esco");
  const groups = list.filter((r) => kind(r) === "group");
  const items = list.filter((r) => lightcastItem(r.refs));
  const { jobs, onetRefs } = await lightcastJobs(list, items);

  // A cached answer is stale when its Lightcast ref or its target is gone,
  // when stage onet no longer puts its O*NET target under an ESCO skill, or
  // when the skill text its prompt showed or LIGHTCAST_VERSION changed
  // (lightcastHash).
  const hashOf = new Map(
    jobs.flatMap((j) => j.it.refs.map((r) => [r, j.hash] as const)),
  );
  const skillRefs = new Set(esco.map(escoOf));
  const groupRefs = new Set(groups.map(escoOf));
  judgePrune(
    LIGHTCAST_MAP,
    "lightcast",
    (ref, a) =>
      a.hash === hashOf.get(ref) &&
      (!("target" in a) || skillRefs.has(a.target) ||
        onetRefs.has(a.target) ||
        (a.label === "child" && groupRefs.has(a.target))),
    "a gone Lightcast ref, ESCO concept, or O*NET child row, or a changed skill text or prompt version",
  );
  const chars = jobs.reduce((n, j) => n + j.text.length, 0);
  const lightcastRefs = (r: { refs: string[] }) =>
    r.refs.filter((x) => x.startsWith("lightcast:"));
  console.log(
    `[lightcast] ${jobs.length} prompts for ${
      items.reduce((n, it) => n + lightcastRefs(it).length, 0)
    } refs, ${
      Math.round(chars / Math.max(1, jobs.length))
    } characters each on average; ${
      list.reduce(
        (n, r) => n + (lightcastItem(r.refs) ? 0 : lightcastRefs(r).length),
        0,
      )
    } refs sit on an ESCO row by name (stage list)`,
  );
  const a = await judge(
    "lightcast",
    "lightcast",
    judgeCache(LIGHTCAST_MAP, () => readTable(LIGHTCAST_MAP)),
    "lightcast:",
    items,
    jobs,
    lightcastReply,
    "Lightcast",
  );
  const links = list.flatMap((r) =>
    lightcastRefs(r).map((ref) => {
      if (!lightcastItem(r.refs)) return [ref, `same ${escoOf(r)}`];
      const ans = a.get(ref)!;
      return [ref, "target" in ans ? `${ans.label} ${ans.target}` : ans.label];
    })
  );
  writeTable(LIGHTCAST_LINKS, links);
  const count = (l: string) => links.filter((r) => r[1].startsWith(l)).length;
  console.log(
    `[lightcast] links: same=${count("same")} child=${count("child")} none=${
      count("none")
    } ${REFUSED}=${count(REFUSED)} → ${LIGHTCAST_LINKS.path}`,
  );
}

// NOTE: A reply names 1 to PICKS candidates, best first, or "none": one
// field per pick, so the schema caps the count (structured outputs support no
// maxItems). An objective often tests several skills ("Configure and
// troubleshoot DNS and DHCP"). Alternative: one answer per objective. It
// costs the same prompt, and drops the second and third skill of each such
// objective.
const PICK_FIELDS = Array.from({ length: PICKS }, (_, i) => `tag${i + 1}`);
// The reply schema of the picking judge of stage downward over k
// numbered candidates.
const picksSchema = (k: number) => {
  const nums = Array.from({ length: k }, (_, i) => `${i + 1}`);
  return {
    type: "object",
    properties: Object.fromEntries(
      PICK_FIELDS.map((f, i) => [f, {
        type: "string",
        enum: [i ? "-" : "none", ...nums],
      }]),
    ),
    required: PICK_FIELDS,
    additionalProperties: false,
  };
};
// The cache value of a picking judge's reply: "none", or "tag" and the
// target of each picked candidate in `options` ("1" → "esco:…"), best first.
// "" rejects any other reply, and resumableClaude asks again on the next run.
export function pickAnswer(
  raw: string,
  options: Record<string, string>,
): string {
  let r: unknown;
  try {
    r = JSON.parse(raw);
  } catch {
    return "";
  }
  if (
    typeof r !== "object" || r === null ||
    Object.keys(r).length !== PICK_FIELDS.length
  ) return "";
  const vs = PICK_FIELDS.map((f) => (r as Record<string, unknown>)[f]);
  if (vs.some((v) => typeof v !== "string")) return "";
  const [first, ...rest] = vs as string[];
  if (first === "none") return rest.every((v) => v === "-") ? "none" : "";
  const picked = [...new Set([first, ...rest.filter((v) => v !== "-")])];
  return picked.every((v) => Object.hasOwn(options, v))
    ? `tag ${picked.map((v) => options[v]).join(" ")}`
    : "";
}

// ---------- stage downward ----------

// NOTE: Only ESCO skill and knowledge rows ask: 13,939 rows on the 9 Dec
// data. An O*NET or Lightcast row under one (35,705 rows, 1,017 O*NET DWAs
// among them) takes its links through `parent` (readDownwardLinks, lib.ts),
// and a DWA that stage onet found "same" sits on its ESCO row. The K–12 reach
// condition of stage status samples rows with occupations: 11,351 ESCO rows,
// 34,598 Skills England rows, and 10 of the 35,705 O*NET and Lightcast rows.
// Alternative: ask for each DWA and child too. It costs 3.6 times the
// prompts, for rows whose parent already names the skill.
// NOTE: The candidates come in two tiers, as in stage onet: first the
// DOWNWARD_SUBJECT_K nearest standards in an academic subject that the row's
// O*NET elements bridge to (subjectBridge), then the nearest of the whole pool
// up to DOWNWARD_K. A row with no element of its own takes those of its
// nearest ancestor. Alternative: the whole pool alone. Then the subject that
// an occupation names (Mathematics for a pharmacist) competes with every
// standard whose words echo the skill's.
// NOTE: Tier 1 queries with the sum of the skill's and the element's
// embeddings, one query per bridged element, taken in turn: the embedding of
// "element title plus skill title" without a new embedding. The skill's own
// embedding returned siblings ("Count a collection of coins" for "Count
// money"); the sum leans toward the subject's general standards ("Use
// linguistic and grammatical knowledge" for "Use word processing software").
// Alternative: the element alone. Then every row with the element (thousands
// for Mathematics) sees the same 6 standards. Alternative: embed the joined
// text. It costs an Ollama call per row and element, and a cache. On the 16
// hand-gold rows no query shows the gold standard: 7 rows have no element,
// 4 only soft-skill ones, and the gold standard ranks 196th to 51,595th by
// the skill's embedding (readme step 8b).
const DOWNWARD_K = 10;
const DOWNWARD_SUBJECT_K = 6;
// Stage downward decodes the subject of each school standard from its
// Learning Commons framework or component attribution. A standard holds each
// subject that one of its refs decodes. The parked standards sources (readme)
// held the CTE, health, and other subjects.
const ACADEMIC = ["math", "ela", "science", "social-studies"] as const;
type Subject = (typeof ACADEMIC)[number];
const LC_SUBJECT: Record<string, Subject> = {
  Mathematics: "math",
  "English Language Arts": "ela",
  Science: "science",
  "Social Studies": "social-studies",
};
// Georgia's statements say "standards are provided by".
const LC_SUBJECT_RE =
  /\b(Mathematics|Science|English Language Arts|Social Studies) standards (?:are )?provided by/;
// Learning components carry no framework. The Achievement Network's 6,596
// are mathematics ("Solve problem situations for a number sentence involving
// addition within 1,000"); the ELA Learning Components are language arts.
const LC_COMPONENT_RE = /(Achievement Network)|(ELA Learning Components)/;
// NOTE: An O*NET Knowledge or Skills element bridges to an academic subject
// (ACADEMIC) when the subject holds at least BRIDGE_MIN of the element's
// nearest BRIDGE_SHARE of the standards with a subject, and
// BRIDGE_LIFT times its share of all of them. Persuasion's nearest standards
// sit in health (refusal skills) and Coordination's in physical education, so
// neither bridges. On the 9 Dec data the share is 554 of 249,165 standards.
// Alternative: bridge to any subject. Then Speaking bridged to health and
// Coordination to PE, and 46% of the rows with a bridge picked outside it.
// Alternative: BRIDGE_LIFT 3, as for per-source labels. The ten subjects are
// coarser, and math (10.5% of standards) then needs 32% of the nearest: Time
// Management, Systems Analysis, and Engineering and Technology lose theirs.
const BRIDGE_SHARE = 1 / 450;
const BRIDGE_MIN = 0.05;
const BRIDGE_LIFT = 2;
const ONET_AREA_RE = /(^|,)onet:(knowledge|skill)(,|$)/;
// NOTE: The prompt asks for foundations in the four academic subjects, bars a
// standard that restates the skill or is a part or variant of it, and shows
// one pick and "none" as normal answers. The paid run of version 1 asked for
// the highest-grade prerequisite: 78% of its picks started at grade 9–12, 39%
// restated the skill or a sibling, and 12,907 of 13,939 rows filled all 3
// slots. Alternative: keep the highest-grade rule, so the seeds carry the lower
// standards. Only 57 of 21,608 linked standards have a seed chain.
const DOWNWARD_PROMPT =
  `You link an occupational skill to the school standards (kindergarten to grade 12) that hold foundational knowledge a learner must have before learning the skill: mathematics, reading and writing, science, and social studies. The skill comes from ESCO, the European skills taxonomy. Each candidate is a school standard, with its grade.
Do not pick a standard that restates the skill, or that is a part, a step, or a variant of it: such a standard teaches the skill itself, not knowledge it builds on.
Put in ${
    PICK_FIELDS[0]
  } the number of the candidate that a learner most needs before the skill. Put in ${
    PICK_FIELDS.slice(1).join(" and ")
  } the numbers of other candidates that a learner also needs before the skill, or "-". One pick is a normal answer. Answer ${
    PICK_FIELDS[0]
  } "none" and "-" for the rest when no candidate holds foundational knowledge of the skill; that is a normal answer too.
Example of one pick: for the skill "count money", "Count a collection of coins (grade 2)" restates the skill, and "Add within 100 (grade 2)" is foundational. ${
    PICK_FIELDS[0]
  } is the number of "Add within 100", and ${
    PICK_FIELDS.slice(1).join(" and ")
  } are "-".
Example of none: for the skill "tolerate stress", "Identify healthy ways to manage stress (grade 6)" restates the skill, and no candidate holds knowledge it builds on. ${
    PICK_FIELDS[0]
  } is "none", and ${PICK_FIELDS.slice(1).join(" and ")} are "-".`;

// The grade of a school row as a prompt shows it: "grade 5", "grade K", or
// "grades 9–12", from its K–12 grade tags.
const gradeLabel = (tags: string) => {
  const gs = tagGrades(tags).filter((g) => g >= 1 && g <= 13);
  const name = (g: number) => g === 1 ? "K" : `${g - 1}`;
  const lo = Math.min(...gs), hi = Math.max(...gs);
  return lo === hi ? `grade ${name(lo)}` : `grades ${name(lo)}–${name(hi)}`;
};

// Links each ESCO skill and knowledge row to the school standards a learner
// needs before it: Claude picks from the nearest graded rows (DOWNWARD_MAP),
// and the stage writes the picked rows of each (DOWNWARD_LINKS).
export async function stageDownward() {
  const rows = readTable(TAGGED_DEDUPED);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const occ = rows.filter((r) =>
    spineKind({ tags: r.tags.split(","), refs: r.refs }) === "esco"
  );
  // NOTE: A school row with no ref cannot be a cached target, so it stays out
  // of the pool: on the 9 Dec data 8 rows, each a foundation of
  // data/_foundations.json (Addition, Counting). Stage seed-edges wires each
  // foundation to the standards its dependent_pattern names, so a link to such
  // a standard reaches it through the seed chain. Alternative: a target form
  // "foundation:<id>" in the paid cache, for 8 rows that no hand-gold row's
  // nearest 300 standards hold.
  const graded = rows.filter((r) => schoolRow(r));
  const school = graded.filter((r) => r.refs.length);
  const elements = rows.filter((r) => ONET_AREA_RE.test(r.tags));
  const isElement = new Set(elements.map((e) => e.id));

  // The subjects of each school row.
  const lc = readLearningCommons();
  const lcFramework = lc.frameworks.map((f): Subject | null => {
    const m = f.match(LC_SUBJECT_RE);
    if (m) return LC_SUBJECT[m[1]];
    const c = f.match(LC_COMPONENT_RE);
    return c ? (c[1] ? "math" : "ela") : null;
  });
  const lcSubject = new Map(
    [...lc.items, ...lc.components].map((it) => [
      it.id,
      lcFramework[it.framework],
    ]),
  );
  const subjectsOf = (r: (typeof school)[number]): Subject[] => {
    const out = new Set<Subject | null>();
    for (const ref of r.refs) {
      const id = ref.slice(ref.indexOf(":") + 1);
      if (ref.startsWith("learningcommons:")) {
        out.add(lcSubject.get(id) ?? null);
      }
    }
    out.delete(null);
    return [...out as Set<Subject>];
  };
  const subjectsAll = school.map(subjectsOf);
  // NOTE: The pool holds each standard with a subject. A standard with no
  // known subject (a Learning Commons framework outside LC_SUBJECT) stays out:
  // no source calls it academic. Version 1 of the prompt also offered CTE
  // standards of the parked sources; they restate an occupational skill and
  // filled 63% of its paid picks.
  const order = [...school.keys()].filter((j) => subjectsAll[j].length);
  const std = order.map((j) => school[j]);
  const subjects = order.map((j) => subjectsAll[j]);
  const nL = order.length;
  console.log(
    `[downward] pool: ${nL} of ${graded.length} school standards; out: ${
      school.length - nL
    } with no known subject, ${graded.length - school.length} with no ref`,
  );

  const nO = occ.length;
  const vecs = normalizedEmbeddingsForSkills([
    ...std.map((r) => r.id),
    ...occ.map((r) => r.id),
    ...elements.map((r) => r.id),
  ]);
  const vec = (i: number) => vecs.subarray(i * EMBED_DIM, (i + 1) * EMBED_DIM);

  // The subject bridge: element id → its academic subjects.
  const count = new Map<Subject, number>();
  for (const ss of subjects) {
    for (const s of ss) count.set(s, (count.get(s) ?? 0) + 1);
  }
  const top = Math.ceil(nL * BRIDGE_SHARE);
  const bridge = new Map<string, Set<Subject>>();
  elements.forEach((e, k) => {
    const near = subjects.map((_, j) => ({
      j,
      sc: dot(vecs, (nL + nO + k) * EMBED_DIM, vecs, j * EMBED_DIM),
    })).sort((a, b) => b.sc - a.sc || a.j - b.j).slice(0, top);
    const votes = new Map<Subject, number>();
    for (const { j } of near) {
      for (const s of subjects[j]) votes.set(s, (votes.get(s) ?? 0) + 1);
    }
    const picked = ACADEMIC.flatMap((s) => {
      const n = votes.get(s) ?? 0;
      return n >= Math.ceil(BRIDGE_MIN * top) &&
          n / top >= BRIDGE_LIFT * count.get(s)! / nL
        ? [[s, n] as const]
        : [];
    }).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (picked.length) bridge.set(e.id, new Set(picked.map(([s]) => s)));
    console.log(
      `[downward] bridge: ${e.title} → ${
        picked.length
          ? picked.map(([s, n]) => `${s} (${n} of ${top})`).join(", ")
          : "none"
      }`,
    );
  });

  // The O*NET elements of a row: its own, else those of its nearest
  // ancestor that has any.
  const elementsOf = (id: string) => {
    for (let at = id, n = 0; at; at = byId.get(at)?.parent ?? "", n++) {
      if (n > 100) {
        throw new Error(
          `${TAGGED_DEDUPED.path}: expected a parent chain under 100 rows from ${id}, received a longer one. A cycle: ${
            rerun(TAGGED_DEDUPED.path)
          }`,
        );
      }
      const own = (byId.get(at)?.spine_topics ?? []).filter((t) =>
        isElement.has(t)
      );
      if (own.length) return own;
    }
    return [];
  };
  const elementIdx = new Map(elements.map((e, k) => [e.id, nL + nO + k]));

  const ivf = ivfIndex(vecs, nL);
  const rowOfRef = new Map(
    std.slice(0, nL).flatMap((r) => r.refs.map((x) => [x, r] as const)),
  );
  const poolIdx = new Map(std.slice(0, nL).map((r, j) => [r.id, j]));
  const desc = (d: string) => d ? ` — ${d.slice(0, 150)}` : "";
  // NOTE: A prompt shows one candidate per statement: the nearest row of each
  // token signature (tokenSig, the key of stage dedupe's signature merge), or
  // of each lowercase title when the signature is empty. One state's standard
  // repeated by another state's set at other grades stays two rows, and
  // filled two of the 10 slots. Alternative: collapse candidates at cosine
  // 0.95 or more. It also catches a reworded copy ("using either staff paper
  // or …"), at the cost of a threshold choice that can fold two grades of a
  // progression into one slot.
  const statement = std.map((r) => tokenSig(r.title) || r.title.toLowerCase());
  const jobs = await Promise.all(occ.map(async (r, i) => {
    const els = elementsOf(r.id);
    const bridgedEls = els.filter((e) => bridge.has(e));
    const bridged = new Set(bridgedEls.flatMap((e) => [...bridge.get(e)!]));
    const q = vec(nL + i);
    const cands: number[] = [];
    const seen = new Set<string>();
    // Adds rows to `cands`, one per statement, until it holds upTo: the
    // nearest row of each query in turn that passes the query's `ok`. A query
    // fetches twice as many again until the pool runs out.
    const fill = (
      upTo: number,
      qs: { q: Float32Array; ok: (j: number) => boolean }[],
    ) => {
      const ls = qs.map(() => ({
        got: [] as number[],
        at: 0,
        k: upTo,
        end: false,
      }));
      const next = (n: number): number | undefined => {
        const l = ls[n];
        for (;;) {
          while (l.at < l.got.length) {
            const j = l.got[l.at++];
            if (!seen.has(statement[j])) return j;
          }
          if (l.end) return undefined;
          l.k *= 2;
          const got = ivfTop(ivf, vecs, qs[n].q, l.k, qs[n].ok);
          [l.got, l.at, l.end] = [got.map((g) => g.idx), 0, got.length < l.k];
        }
      };
      for (let more = true; more && cands.length < upTo;) {
        more = false;
        for (let n = 0; n < qs.length && cands.length < upTo; n++) {
          const j = next(n);
          if (j === undefined) continue;
          more = true;
          seen.add(statement[j]);
          cands.push(j);
        }
      }
    };
    fill(
      DOWNWARD_SUBJECT_K,
      bridgedEls.map((e) => {
        const ev = vec(elementIdx.get(e)!), sum = new Float32Array(EMBED_DIM);
        for (let d = 0; d < EMBED_DIM; d++) sum[d] = q[d] + ev[d];
        const to = bridge.get(e)!;
        return { q: sum, ok: (j) => subjects[j].some((s) => to.has(s)) };
      }),
    );
    fill(DOWNWARD_K, [{ q, ok: () => true }]);
    const areas = els.map((e) => byId.get(e)!.title);
    const text = `${DOWNWARD_PROMPT}\n\nSkill: ${r.title}${
      r.description ? `\nDescription: ${r.description.slice(0, 300)}` : ""
    }${
      areas.length ? `\nO*NET areas: ${areas.join("; ")}` : ""
    }\n\nCandidates:\n${
      cands.map((c, k) =>
        `${k + 1}. ${std[c].title} (${gradeLabel(std[c].tags)})${
          desc(std[c].description)
        }`
      ).join("\n")
    }`;
    return {
      it: { id: r.id, refs: r.refs },
      kind: "skill",
      bridged,
      options: Object.fromEntries(
        cands.map((c, k) => [`${k + 1}`, std[c].refs[0]]),
      ),
      text,
      hash: await downwardHash({
        title: r.title,
        description: r.description,
        elements: areas,
      }),
    };
  }));

  // A cached answer is stale when its row is gone, when the text its prompt
  // showed or DOWNWARD_VERSION changed (downwardHash), or when a pick left the
  // pool.
  const hashOf = new Map(
    jobs.map((j) => [j.it.refs.find((x) => x.startsWith("esco:"))!, j.hash]),
  );
  judgePrune(
    DOWNWARD_MAP,
    "downward",
    (ref, a) =>
      a.hash === hashOf.get(ref) &&
      (a.label !== "tag" || a.targets.every((t) => rowOfRef.has(t))),
    "a gone or changed skill, a new prompt version, or a gone standard",
  );
  const chars = jobs.reduce((n, j) => n + j.text.length, 0);
  console.log(
    `[downward] ${jobs.length} prompts, ${
      jobs.filter((j) => j.bridged.size).length
    } with an academic bridge, ${
      Math.round(chars / Math.max(1, jobs.length))
    } characters each on average`,
  );
  if (jobs.length) console.log(`[downward] first prompt:\n${jobs[0].text}`);
  // NOTE: Under SKIP_LLM=1 a skill with no fresh answer links to no standard,
  // with reason "unasked", and status counts it as unlinked. 3j_stats.json
  // stores the count: the status condition "No ESCO skill is left unasked by
  // stage downward." goes red. The parked
  // sources (readme) took most of the pool, so most cached picks name a gone
  // standard. Alternative: throw, as stages onet and lightcast do. Then no
  // free build reaches stage finalize until a paid run of this stage.
  const cache = judgeCache(DOWNWARD_MAP, () => readTable(DOWNWARD_MAP));
  const skip = Deno.env.get("SKIP_LLM") === "1";
  const fresh = skip
    ? rowAnswers(cache, jobs.map((j) => j.it), "downward")
    : undefined;
  const escoKey = (j: (typeof jobs)[number]) =>
    j.it.refs.find((x) => x.startsWith("esco:"))!;
  const askable = fresh ? jobs.filter((j) => fresh.has(escoKey(j))) : jobs;
  if (fresh) {
    console.log(
      `[downward] SKIP_LLM=1: ${
        jobs.length - askable.length
      } of ${jobs.length} skills have no fresh answer and link to nothing (unasked). A paid run asks them: sh chain.sh downward`,
    );
  }
  const a = await judge<PickAnswer, (typeof jobs)[number]>(
    "downward",
    "downward",
    cache,
    "esco:",
    askable.map((j) => j.it),
    askable,
    {
      schema: picksSchema(DOWNWARD_K),
      parse: (raw, j) => {
        const v = pickAnswer(raw, j.options);
        return v && `${j.hash} ${v}`;
      },
      refused: (j) => `${j.hash} ${REFUSED}`,
      numPredict: 40,
    },
    "ESCO skill and knowledge",
  );

  const links = jobs.map((j) => {
    const ans = a.get(escoKey(j));
    if (!ans) return [j.it.id, "", "unasked", ""];
    if (ans.label !== "tag") {
      return [
        j.it.id,
        "",
        ans.label === REFUSED ? "claude-refused" : "downward-none",
        "",
      ];
    }
    const picked = [...new Set(ans.targets.map((t) => rowOfRef.get(t)!.id))];
    const inSubject = picked.some((id) =>
      subjects[poolIdx.get(id)!].some((s) => j.bridged.has(s))
    );
    return [
      j.it.id,
      picked.join(","),
      "",
      j.bridged.size ? (inSubject ? "in" : "out") : "",
    ];
  });
  writeTable(DOWNWARD_LINKS, links);
  const n = (f: (l: string[]) => boolean) => links.filter(f).length;
  writeStats("3j", {
    esco_skills: links.length,
    unasked: n((l) => l[2] === "unasked"),
  });
  console.log(
    `[downward] links: ${n((l) => !!l[1])} rows link to standards (${
      n((l) => l[3] === "in")
    } in an academic bridge subject, ${n((l) => l[3] === "out")} outside), ${
      n((l) => l[2] === "downward-none")
    } need none, ${n((l) => l[2] === "unasked")} unasked, ${
      n((l) => l[2] === "claude-refused")
    } ${REFUSED} → ${DOWNWARD_LINKS.path}`,
  );
}

// ---------- stage dedupe ----------

export function stageDedupe() {
  const tagged = readTable(TAGGED_RAW);
  const { of: links, topics: onetTopics } = readOnetLinks();
  // A tool or technology that matched nothing and that few occupations list
  // drops here, before any stage pays for its row (ONET_RARE_MIN).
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
      `${ONET_LINKS.path}: expected a link for each O*NET DWA, task, tool, and technology ref of ${TAGGED_RAW.path}, received none for ${unlinked.length}, first ${
        unlinked[0]
      }. The files come from different runs: ${rerun(ONET_LINKS.path)}`,
    );
  }
  const lcLinks = new Map(
    readTable(LIGHTCAST_LINKS).map((r) => [r.ref, r.answer]),
  );
  const lcUnlinked = tagged.flatMap((r) =>
    r.refs.filter((x) => x.startsWith("lightcast:") && !lcLinks.has(x))
  );
  if (lcUnlinked.length) {
    throw new Error(
      `${LIGHTCAST_LINKS.path}: expected a link for each Lightcast ref of ${TAGGED_RAW.path}, received none for ${lcUnlinked.length}, first ${
        lcUnlinked[0]
      }. The files come from different runs: ${rerun(LIGHTCAST_LINKS.path)}`,
    );
  }
  // A Lightcast link to an O*NET ref names a row that stage onet put under an
  // ESCO concept (stage lightcast).
  for (const [ref, a] of lcLinks) {
    if (
      "target" in a && a.target.startsWith("onet:") &&
      links.get(a.target)?.link !== "child"
    ) {
      throw new Error(
        `${LIGHTCAST_LINKS.path}: expected the O*NET target of ${ref} (${a.label} ${a.target}) to have a "child" link in ${ONET_LINKS.path}, received ${
          links.get(a.target)?.link ?? "none"
        }. Stage onet ran after stage lightcast: ${
          rerun(LIGHTCAST_LINKS.path)
        }`,
      );
    }
  }
  // The same and child links of both judges, each with the file it came from.
  const judgedRaw = [
    ...[...links].flatMap(([ref, { link, target }]) =>
      link === "same" || link === "child"
        ? [{ ref, link, target, path: ONET_LINKS.path }]
        : []
    ),
    ...[...lcLinks].flatMap(([ref, a]) =>
      "target" in a
        ? [{ ref, link: a.label, target: a.target, path: LIGHTCAST_LINKS.path }]
        : []
    ),
  ];
  // A row drops when each of its refs is a rare O*NET tool or technology, or
  // names a prompt that Claude refused (JUDGE_REFUSAL_ASKS). Its refs land in
  // DEDUPE_REJECTED with the reason.
  const dropReason = (x: string) =>
    links.get(x)?.link === "rare"
      ? "onet-rare"
      : links.get(x)?.link === REFUSED || lcLinks.get(x)?.label === REFUSED
      ? "claude-refused"
      : undefined;
  const dropsRow = (r: { refs: string[] }) =>
    r.refs.length > 0 && r.refs.every((x) => dropReason(x) !== undefined);
  const rows = tagged.filter((r) => !dropsRow(r));
  // NOTE: A "child" item whose title slugs as its parent row's title merges
  // into that row, as a "same" item does: O*NET tool "Milling machines" under
  // ESCO "milling machines", O*NET technology "Scala" under "Scala". Two rows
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
    r.refs.map((x) => [x, dropReason(x)!])
  );
  console.log(
    `[dedupe] ${tagged.length - rows.length} rows drop: ${
      rejectedRows.filter((r) => r[1] === "onet-rare").length
    } rare O*NET tools and technologies, ${
      rejectedRows.filter((r) => r[1] === "claude-refused").length
    } refs that Claude refused`,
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
  const titleTokSet = (s: string): Set<string> => {
    const out = new Set<string>();
    for (const w of s.toLowerCase().split(/[^a-z0-9]+/)) {
      if (w.length >= 3 && !SIG_STOP.has(w)) out.add(w);
    }
    return out;
  };
  // Each group's lowest grade, Infinity for none. Two standards that start at
  // different grades are two steps of a progression ("word problems within
  // 20", grade 1; "within 100", grade 2), not one skill: the merge would anchor
  // both at the lower grade, since a band starts at the lowest grade.
  const lowest = rows.map((r) => Math.min(...tagGrades(r.tags)));
  // Each group's highest member lowest grade, -Infinity for none: a group's
  // members start at most GRADE_SPAN grades apart.
  const highest = lowest.map((g) => Number.isFinite(g) ? g : -Infinity);
  // NOTE: An aligned merge keeps a group's start grades within 2 of each
  // other: an alignment between grade 6 and grade 4 is one skill across two
  // states' sequences, and one between grade 9 and grade 5 is a
  // progression. Alternative: no span bound. Then a chain of aligned pairs
  // of overlapping grades can join K to grade 8.
  const GRADE_SPAN = 2;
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
  // An O*NET or Lightcast item merges only through its "same" link, at the end.
  const judgedItem = rows.map((r) => onetItem(r.refs) || lightcastItem(r.refs));
  // A merge of two groups that start at one grade, or, for an aligned pair
  // (hasStandardAlignment), of two rows that name a common grade, within
  // GRADE_SPAN. An aligned pair skips the antonym test: the alignment is
  // expert data.
  function union(a: number, b: number, aligned = false): boolean {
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
    if (!aligned && antonymClash(rows[ra].title, rows[rb].title)) return false;
    const la = lowest[ra], lb = lowest[rb];
    const ga = tagGrades(rows[a].tags), gb = tagGrades(rows[b].tags);
    if (
      aligned
        ? (ga.length && gb.length && !ga.some((g) => gb.includes(g))) ||
          Math.max(highest[ra], highest[rb]) - Math.min(la, lb) > GRADE_SPAN
        : Number.isFinite(la) && Number.isFinite(lb) && la !== lb
    ) {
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
      const tA = titleTokSet(rows[ra].title), tB = titleTokSet(rows[rb].title);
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
    highest[keep] = Math.max(highest[ra], highest[rb]);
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
    `[dedupe] token-sort merges: ${sigMerges} (blocked ${sigBlocked} antonym-clash)`,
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
  const sigSets = rows.map((r) => titleTokSet(r.title));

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
        let sc = 0;
        const oa = idxs[a] * EMBED_DIM, ob = idxs[b] * EMBED_DIM;
        for (let d = 0; d < EMBED_DIM; d++) sc += vecs[oa + d] * vecs[ob + d];
        if (sc < DEDUPE_COSINE) continue;
        if (union(idxs[a], idxs[b])) merged++;
        else cosBlocked++;
      }
    }
  }
  console.log(
    `[dedupe] cosine+jaccard merges: ${merged} (blocked ${cosBlocked} antonym, skipped ${skippedHuge} oversize buckets)`,
  );

  // NOTE: A Learning Commons alignment (hasStandardAlignment) merges its two
  // rows at any cosine, unless the grade rule of union forbids it: an
  // authoritative crosswalk outranks an embedding. Of 1,075 aligned pairs on
  // two rows that the cosine bar of 0.96 and the start-grade rule kept apart,
  // 590 started at one grade, and their cosines ran down to 0.5 on true pairs
  // ("Compute and interpret quotients of positive fractions" / "Compute
  // quotients of fractions", 0.79). Alternative: a lower bar, 0.80. It keeps
  // 241 pairs under 0.70 apart, though the crosswalk names them.
  {
    const rowOf = new Map(rows.map((r, i) => [r.id, i]));
    const skillOf = new Map(
      readTable(LC_IDS).map((r) => [r.node_id, r.skill_id]),
    );
    const rowOfNode = (node: string): number | undefined => {
      const id = skillOf.get(node);
      if (id === undefined) return undefined;
      const i = rowOf.get(id);
      if (i === undefined) {
        throw new Error(
          `${LC_IDS.path}: expected skill id "${id}" in ${TAGGED_RAW.path}, received none. The files come from different runs: ${
            rerun(LC_IDS.path)
          }, then every later stage.`,
        );
      }
      return i;
    };
    let alignedMerged = 0, alignedBlocked = 0;
    for (const e of lc.edges) {
      if (e.rel !== "hasStandardAlignment") continue;
      const a = rowOfNode(e.from), b = rowOfNode(e.to);
      if (a === undefined || b === undefined || a === b) continue;
      if (union(a, b, true)) alignedMerged++;
      else if (find(a) !== find(b)) alignedBlocked++;
    }
    console.log(
      `[dedupe] learning commons alignments: merged ${alignedMerged} (blocked ${alignedBlocked} by grade, framework, or spine)`,
    );
  }

  // Each "same" link moves its O*NET or Lightcast row into the group of its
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
    for (const { ref, link, target, path } of judged) {
      if (link !== "same") continue;
      const o = rowOfRef.get(ref), e = rowOfRef.get(target);
      if (o === undefined || e === undefined) {
        throw new Error(
          `${path}: expected rows in ${TAGGED_RAW.path} for ${ref} and its target ${target}, received ${
            o === undefined ? "none" : "one"
          } for the ref and ${
            e === undefined ? "none" : "one"
          } for the target. The files come from different runs: ${rerun(path)}`,
        );
      }
      const ro = find(o), re = find(e);
      if (ro === re) continue;
      // A group holds at most one ESCO concept, so an earlier "same" link of
      // another ref of this row has already merged it into another one.
      const held = escoOf.get(ro);
      if (held !== undefined) {
        throw new Error(
          `${path}: expected one ESCO concept per merged group, received ${ref} same ${target} on row ${
            rows[o].id
          }, whose group already holds ${held}. Each judge gives each ref of a row one answer: ${
            rerun(path)
          }`,
        );
      }
      parent[ro] = re;
      lowest[re] = Math.min(lowest[re], lowest[ro]);
      highest[re] = Math.max(highest[re], highest[ro]);
      same++;
    }
    console.log(
      `[dedupe] ${same} O*NET and Lightcast items merge into their target (same); ${judgedBlocked} other merges of O*NET and Lightcast items blocked`,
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
  const BF_STOP = new Set([
    "a",
    "an",
    "the",
    "of",
    "to",
    "for",
    "in",
    "on",
    "and",
    "or",
    "with",
    "at",
    "by",
    "from",
    "as",
  ]);
  const titleToks = (s: string): string[] =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
      .filter((w) => w.length >= 4 && !BF_STOP.has(w));
  const tokToCanons = new Map<string, number[]>();
  for (let k = 0; k < canons.length; k++) {
    for (const tok of titleToks(rows[canons[k].idx].title)) {
      const arr = tokToCanons.get(tok) ?? [];
      arr.push(k);
      tokToCanons.set(tok, arr);
    }
  }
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
      let sc = 0;
      const oOff = other.idx * EMBED_DIM;
      for (let d = 0; d < EMBED_DIM; d++) sc += vecs[qOff + d] * vecs[oOff + d];
      if (sc >= threshold) scored.push([i, sc]);
    }
    if (scored.length < 3) continue;
    scored.sort((a, b) => b[1] - a[1]);
    const top = scored.slice(0, 10);
    const topicVotes = new Map<string, number>();
    for (const [i, w] of top) {
      for (const t of tagTopics[i]) {
        topicVotes.set(t, (topicVotes.get(t) ?? 0) + w);
      }
    }
    const nt = [...topicVotes.entries()].filter(([, v]) => v >= 3 * threshold)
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
  if (lcshTree.size > 0) {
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
  }
  console.log(
    `[dedupe] backfill: topics+=${bfTopics}, lcsh-topics+=${bfLcsh}`,
  );

  // The spine: the parent of each ESCO row and of each O*NET or Lightcast
  // "child" row, and the spine topics (TAGGED_DEDUPED).
  const kept = canons.map((c) => ({ id: rows[c.idx].id, refs: c.refs }));
  const { parentOf, extraOf } = escoParents(kept);
  const rowOfRef = new Map(
    kept.flatMap((r) => r.refs.map((x) => [x, r.id] as const)),
  );
  const rowOf = (ref: string, why: string, path: string) => {
    const id = rowOfRef.get(ref);
    if (id === undefined) {
      throw new Error(
        `${path}: expected a row for ${ref}, ${why}, received none. Stage dedupe drops a row only when each of its refs is a rare O*NET tool or technology (onet-rare) or names a prompt that Claude refused (claude-refused); the files come from different runs: ${
          rerun(path)
        }`,
      );
    }
    return id;
  };
  for (const { ref, link, target, path } of judged) {
    if (link !== "child") continue;
    const id = rowOf(ref, `an item with a "child" link`, path);
    const p = rowOf(target, `the ESCO parent of ${ref}`, path);
    const old = parentOf.get(id);
    if (old !== undefined && old !== p) {
      throw new Error(
        `${path}: expected one parent for row ${id}, received ${old}, then ${p} from ${ref} child ${target}. Each judge gives each ref of a row one answer: ${
          rerun(path)
        }`,
      );
    }
    parentOf.set(id, p);
  }
  // NOTE: A row that holds a Learning Commons sub-standard ("7.RP.A.2.c",
  // "2.CE.1c": its parent code and one lowercase letter) takes the row of its
  // parent code in the same framework as parent, when it has no parent yet
  // and holds no ESCO, O*NET, or Lightcast ref. A coarse standard that aligns
  // to both codes then lands on a parent and its child, since lcClashes keeps
  // the two codes on two rows. A row whose nodes name two parent rows takes
  // the one most nodes name, a tie to the smaller id; a parent that would
  // close a cycle is skipped. Alternative: a parent from every code prefix
  // ("1.OA.A.1" under the cluster "1.OA.A"). It hangs most standards under
  // a cluster row, a hierarchy the alignments do not ask for. CSP keeps only
  // its leaf standards as rows, so no CSP row has a parent row.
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
      if (r.refs.some((x) => /^(esco|onet|lightcast):/.test(x))) continue;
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
      ONET_LINKS.path,
    );
    extraOf.set(id, [
      ...extraOf.get(id) ?? [],
      ...els.map((e) =>
        rowOf(e, `an O*NET element topic of ${x}`, ONET_LINKS.path)
      ),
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
    const answerText = (a: JudgeAnswer) =>
      "target" in a ? `${a.label} ${a.target}` : a.label;
    const lcMap = new Map(
      loadTsvCache(LIGHTCAST_MAP.path).size
        ? readTable(LIGHTCAST_MAP).map((r) => [r.ref, answerText(r.answer)])
        : [],
    );
    for (const [ref, a] of lcLinks) {
      const cached = lcMap.get(ref);
      if (cached !== undefined && cached !== answerText(a)) {
        bad.push(
          `${ref}: ${LIGHTCAST_LINKS.path} says "${
            answerText(a)
          }", ${LIGHTCAST_MAP.path} says "${cached}" (after its hash)`,
        );
      }
    }
    for (const { ref, link, target, path } of judged) {
      const at = rowOfRef.get(ref), to = rowOfRef.get(target);
      if (link === "same" ? at !== to : parentOf.get(at!) !== to) {
        bad.push(
          `${path}: ${ref} ${link} ${target}, but the ref sits on ${at} with parent ${
            parentOf.get(at!)
          }, and the target on ${to}`,
        );
      }
    }
    const nones = [
      ...[...links].filter(([, l]) => l.link === "none").map(([x]) => x),
      ...[...lcLinks].filter(([, a]) => a.label === "none").map(([x]) => x),
    ];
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
        `dedupe: expected each id of ${TAGGED_RAW.path} kept, aliased to a kept row, or rejected with all its refs, each ref on a row or rejected, and each answer of ${ONET_LINKS.path} and ${LIGHTCAST_LINKS.path} applied (same: one row; child: the target's row as parent; none: no parent and no ESCO ref), received ${bad.length} breaks, first ${
          bad.slice(0, 5).join("; ")
        }. A merge or parent step in stageDedupe (graph.ts) broke this; if the links and the map disagree, ${
          rerun(LIGHTCAST_LINKS.path)
        }.`,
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
  // Seconds per part: the CSP scale needs the slow one.
  const secs: Record<string, number> = {};
  let tl = performance.now();
  const lap = (part: string) => {
    const now = performance.now();
    secs[part] = (now - tl) / 1000;
    tl = now;
  };
  const skills = readTable(TAGGED_DEDUPED);
  const vecs = normalizedEmbeddingsForSkills(skills.map((s) => s.id));

  const anchor = new Float32Array(skills.length);
  anchor.fill(Number.NaN);
  let gradeAnchored = 0;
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
      gradeAnchored++;
    }
  }
  // NOTE: Only official grades anchor the raw score. Alternative: also anchor
  // each Khan exercise at its map V-Position. The map lays exercises out in
  // Khan's prereq order, which stage status holds out, so the held-out order
  // leaks into the raw score that breaks cycle ties and picks ancestor
  // candidates.
  // Job zones anchor nothing: a job zone rates the preparation of an
  // occupation, and zone 1 sat above grade 12 (decision, 10 Nov).
  const anchorIdxs: number[] = [];
  for (let i = 0; i < skills.length; i++) {
    if (!Number.isNaN(anchor[i])) anchorIdxs.push(i);
  }
  console.log(
    `[difficulty] anchors: grade=${gradeAnchored}, total=${anchorIdxs.length}`,
  );
  // With no anchor, kNN gives every skill the default.
  if (!gradeAnchored) {
    throw new Error(
      `difficulty: expected grade anchors, received none. Source: the grade:* tags of ${TAGGED}. Fix: stage list must tag Learning Commons standards with their grades: deno run -A pipeline.ts list, then every later stage.`,
    );
  }

  const K = 15;
  lap("load_and_anchors");
  const t0 = performance.now();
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

  const candidates = (i: number): number[] => {
    const seen = new Set<number>();
    for (const topic of skills[i].topics.split(",")) {
      if (!topic) continue;
      const arr = topicToAnchors.get(topic);
      if (arr) { for (const a of arr) seen.add(a); }
    }
    return [...seen];
  };
  // REVIEW: Each skill scores at most KNN_POOL_CAP anchors: a fixed stride
  // sample of its topic pool, or of all anchors when it has no topic. The scan
  // then grows with skills, not skills × anchors (290k anchors at the CSP
  // scale). Alternative: an approximate nearest-neighbor index such as HNSW.
  // It finds the true neighbors, but it is a new dependency.
  const KNN_POOL_CAP = 2000;
  const capPool = (pool: number[]) =>
    pool.length <= KNN_POOL_CAP
      ? pool
      : pool.filter((_, k) => k % Math.ceil(pool.length / KNN_POOL_CAP) === 0);
  const allAnchors = anchorIdxs.map((_, a) => a);
  const out = new Float32Array(skills.length);
  let withinTopic = 0, globalFallback = 0;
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
    for (let i = 0; i < skills.length; i++) {
      const sOff = i * EMBED_DIM;
      const top: { score: number; a: number }[] = [];
      const topicPool = candidates(i);
      if (topicPool.length) withinTopic++;
      else globalFallback++;
      const pool = capPool(topicPool.length ? topicPool : allAnchors);
      for (const a of pool) {
        let sc = 0;
        const aOff = a * EMBED_DIM;
        for (let d = 0; d < EMBED_DIM; d++) {
          sc += vecs[sOff + d] * anchorMat[aOff + d];
        }
        if (top.length < K) {
          top.push({ score: sc, a });
          if (top.length === K) top.sort((x, y) => x.score - y.score);
        } else if (sc > top[0].score) {
          top[0] = { score: sc, a };
          top.sort((x, y) => x.score - y.score);
        }
      }
      let num = 0, den = 0;
      for (const { score, a } of top) {
        // REVIEW: Weight cos^8, so the nearest anchors dominate. At 93k it
        // lifts Kendall τ against the anchors from 0.73 to 0.85. Alternative:
        // cos^2, or 5 neighbors (τ 0.79). Neither thins the band-11 pile:
        // nothing anchors above grade 12, so a workplace or college skill
        // averages its high-school neighbors.
        const w = Math.max(0, score) ** 8;
        num += w * anchorDiff[a];
        den += w;
      }
      out[i] = den > 0 ? num / den : (Number.isNaN(anchor[i]) ? 10 : anchor[i]);
      if ((i + 1) % 5000 === 0) console.log(`  ${i + 1}/${skills.length}`);
    }
  }

  lap("knn");
  // Seed pairs inside a cycle order nothing; stage postproc breaks them by
  // rank, and status bounds their share.
  const seedRows = readSeeds();
  const succ = new Map<string, string[]>();
  for (const { pre, dep } of seedRows) {
    (succ.get(pre) ?? succ.set(pre, []).get(pre)!).push(dep);
  }
  const cycleOf = new Map<string, number>();
  stronglyConnected(succ).forEach((comp, c) =>
    comp.forEach((v) => cycleOf.set(v, c))
  );
  const cyclePairs =
    seedRows.filter(({ pre, dep }) =>
      cycleOf.has(pre) && cycleOf.get(pre) === cycleOf.get(dep)
    ).length;
  writeTable(DIFFICULTY, skills.map((s, i) => [s.id, out[i].toFixed(4)]));
  console.log(
    `[difficulty] seconds: ${
      Object.entries(secs).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(" ")
    }`,
  );
  writeStats(4, {
    seconds: secs,
    skills: skills.length,
    anchors: { grade: gradeAnchored, total: anchorIdxs.length },
    within_topic: withinTopic,
    global_fallbacks: globalFallback,
    seed_pairs: seedRows.length,
    seed_cycle_pairs: cyclePairs,
    total_seconds: (performance.now() - t0) / 1000,
  });
}
