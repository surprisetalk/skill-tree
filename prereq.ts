import {
  ALIASES,
  appendRows,
  BUILD,
  col,
  DIFFICULTY,
  dot,
  DOWNWARD_LINKS,
  easier,
  EDGES,
  EMBED_DIM,
  embedBatch,
  ESCO_GROUP,
  escoRef,
  EXPAND,
  FINAL_REJECTED,
  inWorkers,
  isJunkTopic,
  type Ivf,
  IVF_EXACT_MAX,
  ivfIndex,
  ivfTop,
  loadAliasesCollapsed,
  loadTsvCache,
  normalize,
  normalizedEmbeddingsForSkills,
  onetElement,
  PATHOLOGICAL,
  poolHash,
  PREREQ_CACHE,
  PREREQ_POOLS,
  PREREQ_SAMPLE,
  PREREQS,
  RAW_DELTA,
  readCertAtlasLinks,
  readCsv,
  readDifficulty,
  readDownwardLinks,
  readSeeds,
  readTable,
  readText,
  readTree,
  rerun,
  resolveConcept,
  resumableClaude,
  SEEDS,
  SIG_STOP,
  skillIndex,
  SKILLS_OUT,
  slugify,
  SNAP,
  spineKind,
  STOPWORDS,
  stronglyConnected,
  TAGGED_DEDUPED,
  tagGrades,
  TESTABLE,
  TESTABLE_CLASSES,
  topicClassIds,
  topoOrder,
  writeTable,
  writeTables,
} from "./lib.ts";
import type { Columns, Schema } from "./lib.ts";
import { oakPriorNames } from "./sources.ts";

// ---------- stage prereq ----------

// A skill's Skills England levels, 2 (GCSE) to 7 (master's): one per standard
// that states it.
const seLevels = (tags: string): number[] =>
  [...tags.matchAll(/(?:^|,)skillsengland:level:(\d)/g)].map((m) =>
    Number(m[1])
  );
// REVIEW: A prereq whose lowest Skills England level sits above its
// dependent's highest level is no prereq: a level-6 statement does not lead
// to a level-2 one. Stage prereq leaves it out of the candidate pool, and
// stage postproc drops such a named edge. Alternative: a status condition
// that counts them. It reports such edges but ships them.
const seInverted = (depTags: string, preTags: string) => {
  const d = seLevels(depTags), p = seLevels(preTags);
  return d.length > 0 && p.length > 0 && Math.min(...p) > Math.max(...d);
};

// R2: a skill from grade 7 up takes no prereq that ends by grade 3. -2 is an
// unknown grade.
const gradeGap = (depStart: number, preEnd: number) =>
  depStart >= 7 && preEnd !== -2 && preEnd <= 3;

type SkillWithDiff = {
  id: string;
  title: string;
  description: string;
  topics: string;
  occupations: string;
  sources: string;
  tags: string;
  gradeStart: number; // -2 = unknown
  gradeEnd: number; // -2 = unknown
};

function parseSkillsWithDifficulty(): {
  skills: SkillWithDiff[];
  diff: Int32Array;
  raw: Float32Array;
} {
  const skills: SkillWithDiff[] = readTable(TAGGED_DEDUPED).map((s) => {
    const gs = tagGrades(s.tags);
    return {
      ...s,
      gradeStart: gs.length ? Math.min(...gs) : -2,
      gradeEnd: gs.length ? Math.max(...gs) : -2,
    };
  });
  const dm = readDifficulty();
  const diff = new Int32Array(skills.length);
  const raw = new Float32Array(skills.length);
  for (let i = 0; i < skills.length; i++) {
    const e = dm.get(skills[i].id);
    if (!e) {
      throw new Error(
        `${BUILD}/4_difficulty.tsv: expected a row for "${
          skills[i].id
        }", received none. ${rerun(`${BUILD}/4_difficulty.tsv`)}`,
      );
    }
    diff[i] = e.band;
    raw[i] = e.raw;
  }
  return { skills, diff, raw };
}

// One language is never a prereq of another.
const LANG_TOKENS = [
  "spanish",
  "french",
  "german",
  "italian",
  "portuguese",
  "chinese",
  "japanese",
  "greek",
  "latin",
  "arabic",
  "korean",
  "russian",
  "hebrew",
  "swazi",
  "kanuri",
  "pulaar",
];
export function langTokenOf(id: string): string | null {
  for (const t of LANG_TOKENS) {
    if (
      id === t || id.startsWith(`${t}-`) || id.includes(`-${t}-`) ||
      id.endsWith(`-${t}`)
    ) return t;
  }
  return null;
}

// Study skills are never candidate prereqs.
const STUDY_SKILL_RE =
  /^(take[- ]notes?|mental[- ]concentration|find[- ]a[- ]dedicated|test[- ]anxiety|time[- ]management|study[- ]space|ask[- ]for[- ]help)/i;

// Skills that pass the within-topic shared-token guard (R3) from any topic.
// The postproc cross-domain filter has its own list, FOUNDATION.
const FOUNDATION_IDS = new Set([
  "mathematics",
  "math",
  "arithmetic",
  "reading",
  "writing",
  "literacy",
  "numeracy",
  "problem-solving",
  "critical-thinking",
  "research",
  "communication",
  "algebra",
  "geometry",
  "statistics",
  "probability",
]);

// One worker's share of the candidate search: skills w, w + of, w + 2·of, …
// The arrays sit on SharedArrayBuffers, so no worker copies them.
export type CandidateShare = {
  job: "candidates";
  vecs: Float32Array;
  cent: Float32Array;
  // The IVF lists end to end: list c is members[starts[c]..starts[c + 1]].
  members: Int32Array;
  starts: Int32Array;
  w: number;
  of: number;
};

export function candidateShare(
  { vecs, cent, members, starts, w, of }: CandidateShare,
): {
  out: [number, number[]][];
  secs: Record<string, number>;
  fullScans: number;
} {
  const ivf = {
    cent,
    lists: Array.from(
      { length: starts.length - 1 },
      (_, c) => [...members.subarray(starts[c], starts[c + 1])],
    ),
  };
  const { skills, diff, raw } = parseSkillsWithDifficulty();
  const topicIdx = new Map<string, number[]>();
  for (let i = 0; i < skills.length; i++) {
    for (const t of skills[i].topics.split(",")) {
      if (!t) continue;
      let arr = topicIdx.get(t);
      if (!arr) {
        arr = [];
        topicIdx.set(t, arr);
      }
      arr.push(i);
    }
  }
  const pathological = new Set(readTable(PATHOLOGICAL).map((r) => r.id));
  // NOTE: A skill of class "area" or "other" is neither a candidate nor a
  // dependent: stage finalize drops each edge through it, so a pick of it, or
  // a prompt for its prereqs, buys no edge. A skill with no class stays in, as
  // in finalize. Its cached rows stay in PREREQS: finalize counts their ends
  // as linked, not orphans. Alternative: prompt it as a dependent. It costs a
  // prompt for each of its 43,677 cached rows, for edges that finalize drops.
  const topicClass = topicClassIds(skills);
  // TODO: Stage prereq classifies with Cloudflare Clef where Clef beats Haiku
  // 5.5.
  // Facts: `@cf/cloudflare/clef-flash` (9B), `noul` yes/no questions, 1–64 per
  // call, $0.038/M input, 10k neurons a day free. CLOUDFLARE_API_TOKEN is in
  // .env. Snap stays on Haiku: on 50 disagreements an Opus judge finds Haiku
  // right 35 times, Clef 13 (build/clef/snap_labels.tsv; you spot-check rows
  // 2, 4, 11, 14, 22, 26, 29, 32, 49, 50). Picks on Junyi (68 dependents):
  // clef-flash p ≥ 0.5 8/8, Haiku 5/5; too few graded edges to decide. Expert labels resolve at most 1
  // in 6 even with loose matching: about 60% name a concept the graph lacks
  // (LectureBank is ML, NLP, vision, bio). Study scripts: build/clef/.
  // NOTE: Clef neither imputes grades nor rescues guard-dropped edges (10 Dec
  // trials, 389 calls). Grades: it reads "first taught by grade g" as "taught
  // at grade g"; best estimator MAE 2.4 grades, 44% within ±1, overconfident.
  // Order: AUC 0.56 on 195 training seeds that guards drop, against cosine
  // neighbours. Its job-only question separates workplace rows (12/20 at p ≥
  // 0.5) from school rows (2%).
  //   1. Rerun the Junyi and LectureBank pick trials on the pools with COS_K
  //      cosine slots. Switch prereq to clef-flash only if its precision holds
  //      on at least 20 graded edges.
  const K = 15;
  // NOTE: After the K topic-gated slots, each pool takes the COS_K nearest
  // skills by plain cosine (IVF), any topic, under candOk. With the
  // `easier` rule of postproc in candOk, pool reach goes from 62 to 161 of
  // 749 held-out pairs and from 3 to 6 of 82 gold pairs; gold negatives go
  // from 1 to 3 of 75. A pool then holds 33 skills, not 13: a prompt takes
  // about 1.9× the input tokens, and the search takes 3× as long.
  // Alternative: 10 slots. Reach 136, pool 22. Alternative: 30 slots. Reach
  // 182, pool 42.
  const COS_K = 20;
  // Shorter tokens ("prepar") link prepare-medication to prepare-pasta.
  const TOK_MIN = 7;
  // Each skill's fields, split once: the filters read them for every pair.
  const longToks = (s: string) =>
    s.split("-").filter((t) => t.length >= TOK_MIN);
  const topicsOf = skills.map((s) => s.topics.split(",").filter(Boolean));
  const occsOf = skills.map((s) => s.occupations.split(",").filter(Boolean));
  const idToksOf = skills.map((s) => longToks(s.id));
  const topicToksOf = topicsOf.map((ts) => ts.map(longToks));
  const isPathological = skills.map((s) => pathological.has(s.id));
  const isFoundation = skills.map((s) => FOUNDATION_IDS.has(s.id));
  const isTopic = skills.map((s) => topicClass.has(s.id));
  // Each topic's members by raw difficulty, easiest first, for the ancestors.
  const byRaw = new Map(
    [...topicIdx].map((
      [t, arr],
    ) => [t, arr.toSorted((a, b) => raw[a] - raw[b])]),
  );
  // Each long topic token → the topics that hold it, in topicIdx order, so a
  // skill finds its cross-topic pool without a pass over every topic.
  const topicsOfTok = new Map<string, number[]>();
  const topicList = [...topicIdx.values()];
  [...topicIdx.keys()].forEach((t, ti) => {
    for (const tok of new Set(t.split("-"))) {
      if (tok.length < TOK_MIN) continue;
      const arr = topicsOfTok.get(tok) ?? [];
      arr.push(ti);
      topicsOfTok.set(tok, arr);
    }
  });
  const ANCESTOR_K = 5;
  const GLOBAL_K = 5;
  // A skill whose only topics are framework slugs becomes a phantom hub in the
  // global pool.
  const frameworkOnly = new Uint8Array(skills.length);
  const FRAME_RE =
    /-standards|^sced-|-\d{4}|framework|curriculum|scope-and-sequence/;
  for (let i = 0; i < skills.length; i++) {
    const topics = skills[i].topics.split(",").filter(Boolean);
    if (topics.length === 0) frameworkOnly[i] = 1;
    else if (topics.every((t) => FRAME_RE.test(t))) frameworkOnly[i] = 1;
  }
  // Precompute per-skill grade caps and filter flags
  const slugLangs = skills.map((s) => langTokenOf(s.id));
  const isSced = skills.map((s) =>
    s.tags.includes("sced:catalog") &&
    !/\b(esco|onet|lightcast)\b/.test(s.sources)
  );
  const isStudyMeta = skills.map((s) => STUDY_SKILL_RE.test(s.id));
  const seTags = skills.map((s) => s.tags.includes("skillsengland:level:"));
  const topQuintileRaw = (() => {
    const sorted = [...raw].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.8)] ?? Infinity;
  })();

  const candOk = (i: number, j: number): boolean => {
    if (i === j) return false;
    if (isPathological[j] || isTopic[j]) return false;
    if (isSced[j]) return false; // R1
    if (isStudyMeta[j] && !isStudyMeta[i]) return false; // R4
    const lj = slugLangs[j];
    if (lj && slugLangs[i] && lj !== slugLangs[i]) return false; // R6
    if (gradeGap(skills[i].gradeStart, skills[j].gradeEnd)) return false; // R2
    if (seTags[i] && seTags[j] && seInverted(skills[i].tags, skills[j].tags)) {
      return false;
    }
    // REVIEW: A candidate needs no gap below its target. Expert seed pairs sit
    // close in difficulty: a 1.5 gap admitted 22% of them, fewer than the 38%
    // of random pairs it admitted, and a 0 gap admits 60%. Alternative: read
    // the seed-ordered band (51%), or restore the old seed raw, which set a
    // prereq 1.0 below its dependent and so still failed the 1.5 gap.
    // As `easier` (lib.ts), on the arrays: this loop runs for every pair.
    return diff[j] < diff[i] ||
      (diff[j] === diff[i] && raw[j] <= raw[i] + RAW_DELTA);
  };

  const out: [number, number[]][] = [];
  // Seconds per part, summed over skills: the CSP scale needs the slow one.
  const secs: Record<string, number> = {};
  let tl = performance.now(), fullScans = 0;
  const lap = (part: string) => {
    const now = performance.now();
    secs[part] = (secs[part] ?? 0) + (now - tl) / 1000;
    tl = now;
  };
  for (let i = w; i < skills.length; i += of) {
    lap("other");
    if (isTopic[i]) {
      out.push([i, []]);
      continue;
    }
    const topics = topicsOf[i];
    const myOccs = new Set<string>(occsOf[i]);
    const myToks = new Set<string>(topicToksOf[i].flat());
    const sharesTok = (toks: string[]) => toks.some((t) => myToks.has(t));
    // How many of j's topics hold one of i's tokens, counted up to 2.
    const topicsSharingTok = (j: number) => {
      let n = 0;
      for (const toks of topicToksOf[j]) if (sharesTok(toks) && ++n >= 2) break;
      return n;
    };

    // R3 within-topic shared-token guard: candidate must share ≥1 topic token,
    // OR share an occupation, OR be in FOUNDATION_IDS.
    const withinTopicOk = (j: number): boolean =>
      isFoundation[j] || occsOf[j].some((o) => myOccs.has(o)) ||
      sharesTok(idToksOf[j]) || topicToksOf[j].some(sharesTok);

    const pool = new Set<number>();
    for (const t of topics) {
      const arr = topicIdx.get(t);
      if (!arr) continue;
      for (const j of arr) if (candOk(i, j) && withinTopicOk(j)) pool.add(j);
    }
    lap("topic_pool");
    // null: every skill that passes candOk.
    let cands: number[] | null;
    if (pool.size >= K) cands = [...pool];
    else if (
      skills[i].sources.split(",").filter(Boolean).length >= 2 && pool.size < 3
    ) {
      // M1: multi-source skill with sparse pool — skip global fallback, let LLM say "none"
      cands = [...pool];
    } else {
      cands = null;
      fullScans++;
    }
    lap("full_scan");

    // Ancestor candidates — foundations within same topic (or expanded for advanced skills)
    const ancestorSet = new Set<number>();
    // R9/R10: top-quintile OR specialized-tool skills get relaxed ancestor gap (0.1 vs 2)
    const isSpecialized = skills[i].sources.includes("lightcast") &&
      /specialized-skill|-package$|-framework$|-library$|-middleware$|-software$/
        .test(skills[i].id + "|" + skills[i].tags);
    const ancestorMin = (raw[i] >= topQuintileRaw || isSpecialized) ? 0.1 : 2;
    if (topics.length > 0) {
      const aMax = raw[i] - ancestorMin;
      for (const t of topics) {
        const sorted = byRaw.get(t);
        if (!sorted) continue;
        for (
          let k = 0;
          k < sorted.length && ancestorSet.size < ANCESTOR_K;
          k++
        ) {
          const j = sorted[k];
          if (raw[j] > aMax) break;
          if (!candOk(i, j)) continue;
          ancestorSet.add(j);
        }
        if (ancestorSet.size >= ANCESTOR_K) break;
      }
    }
    lap("ancestor");

    const sOff = i * EMBED_DIM;
    const top: { idx: number; score: number }[] = [];
    const globalTop: { idx: number; score: number }[] = [];
    const inTopicSlots = Math.max(1, K - ancestorSet.size - GLOBAL_K);
    const consider = (j: number) => {
      if (ancestorSet.has(j)) return;
      const sc = dot(vecs, sOff, vecs, j * EMBED_DIM);
      if (top.length < inTopicSlots) {
        top.push({ idx: j, score: sc });
        if (top.length === inTopicSlots) top.sort((a, b) => a.score - b.score);
      } else if (sc > top[0].score) {
        top[0] = { idx: j, score: sc };
        top.sort((a, b) => a.score - b.score);
      }
    };
    if (cands && cands.length <= IVF_EXACT_MAX) cands.forEach(consider);
    else {
      const inPool = cands ? new Set(cands) : null;
      top.push(
        ...ivfTop(
          ivf,
          vecs,
          vecs.subarray(sOff, sOff + EMBED_DIM),
          inTopicSlots,
          (j) => !ancestorSet.has(j) && (inPool ? inPool.has(j) : candOk(i, j)),
        ),
      );
    }
    top.sort((a, b) => b.score - a.score);
    lap("cosine_top");
    const picked = new Set<number>([
      ...ancestorSet,
      ...top.map((t) => t.idx),
      i,
    ]);
    if (topics.length > 0 || skills[i].occupations) {
      const crossTopics = new Set<number>();
      for (const tok of myToks) {
        for (const ti of topicsOfTok.get(tok) ?? []) crossTopics.add(ti);
      }
      const crossPool = new Set<number>();
      for (const ti of [...crossTopics].sort((a, b) => a - b)) {
        for (const j of topicList[ti]) crossPool.add(j);
      }
      for (const j of crossPool) {
        if (picked.has(j)) continue;
        if (!candOk(i, j)) continue;
        if (frameworkOnly[j]) continue; // H2: framework-only skills never enter global pool
        const occShared = occsOf[j].some((o) => myOccs.has(o));
        if (!occShared && topicsSharingTok(j) < 2) continue;
        const sc = dot(vecs, sOff, vecs, j * EMBED_DIM);
        if (globalTop.length < GLOBAL_K) {
          globalTop.push({ idx: j, score: sc });
          if (globalTop.length === GLOBAL_K) {
            globalTop.sort((a, b) => a.score - b.score);
          }
        } else if (sc > globalTop[0].score) {
          globalTop[0] = { idx: j, score: sc };
          globalTop.sort((a, b) => a.score - b.score);
        }
      }
      globalTop.sort((a, b) => b.score - a.score);
    }
    lap("cross_topic");

    // S5-3: near-duplicate cluster dedup — if >2 candidates have pairwise cosine ≥0.97,
    // keep only the highest-scoring. Prevents identical K-grade standards flooding slots.
    const allPicks: {
      idx: number;
      score: number;
      src: "anc" | "top" | "global";
    }[] = [
      ...[...ancestorSet].map((idx) => ({
        idx,
        score: 0,
        src: "anc" as const,
      })),
      ...top.map((t) => ({ ...t, src: "top" as const })),
      ...globalTop.map((t) => ({ ...t, src: "global" as const })),
    ];
    const DUP_COS = 0.97;
    const dropped = new Set<number>();
    for (let a = 0; a < allPicks.length; a++) {
      if (dropped.has(a)) continue;
      const aOff = allPicks[a].idx * EMBED_DIM;
      for (let b = a + 1; b < allPicks.length; b++) {
        if (dropped.has(b)) continue;
        const sc = dot(vecs, aOff, vecs, allPicks[b].idx * EMBED_DIM);
        if (sc >= DUP_COS) {
          // keep higher-scoring (or lower index for ancestors — score 0)
          if (allPicks[a].score >= allPicks[b].score) dropped.add(b);
          else {
            dropped.add(a);
            break;
          }
        }
      }
    }
    const kept = allPicks.filter((_, k) => !dropped.has(k));
    const idxs = kept.map((p) => p.idx).slice(0, K);
    lap("dedupe");
    const have = new Set([...idxs, i]);
    for (
      const { idx } of ivfTop(
        ivf,
        vecs,
        vecs.subarray(sOff, sOff + EMBED_DIM),
        COS_K,
        (j) => !have.has(j) && candOk(i, j),
      )
    ) idxs.push(idx);
    out.push([i, idxs]);
    lap("cosine_slots");
  }
  lap("other");
  return { out, secs, fullScans };
}

// REVIEW: Workers split the candidate search, one per core, and at least
// WORKER_SKILLS skills each: a worker first reads the skill tables itself.
// Each skill's candidates read only shared data, so the output is the same
// for any split. At 93k: 157 s on one thread, 22 s on 10 workers.
// Alternative: one thread. It took 41 min at 392k skills.
const WORKER_SKILLS = 10_000;
async function prereqCandidates(
  vecs: Float32Array,
  ivf: Ivf,
  ids: string[],
): Promise<Map<string, number[]>> {
  const shared = <T extends Float32Array | Int32Array>(
    make: (b: SharedArrayBuffer) => T,
    from: ArrayLike<number>,
  ): T => {
    const a = make(new SharedArrayBuffer(from.length * 4));
    a.set(from);
    return a;
  };
  const starts = [0];
  for (const l of ivf.lists) starts.push(starts.at(-1)! + l.length);
  const share = {
    job: "candidates" as const,
    vecs,
    cent: shared((b) => new Float32Array(b), ivf.cent),
    members: shared((b) => new Int32Array(b), ivf.lists.flat()),
    starts: shared((b) => new Int32Array(b), starts),
  };
  const of = Math.max(
    1,
    Math.min(
      navigator.hardwareConcurrency,
      Math.ceil(ids.length / WORKER_SKILLS),
    ),
  );
  const t0 = performance.now();
  const shares = await inWorkers<
    CandidateShare,
    ReturnType<typeof candidateShare>
  >(
    Array.from({ length: of }, (_, w) => ({ ...share, w, of })),
    "prereq",
    "candidate lists",
  );
  const secs: Record<string, number> = {};
  for (const r of shares) {
    for (const [k, v] of Object.entries(r.secs)) secs[k] = (secs[k] ?? 0) + v;
  }
  console.log(
    `[prereq] candidates: ${of} workers, ${
      ((performance.now() - t0) / 1000).toFixed(1)
    } s; worker seconds ${
      Object.entries(secs).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(" ")
    }; full scans ${shares.reduce((n, r) => n + r.fullScans, 0)}/${ids.length}`,
  );
  const byIdx: number[][] = [];
  for (const r of shares) for (const [i, c] of r.out) byIdx[i] = c;
  return new Map(ids.map((id, i) => [id, byIdx[i]]));
}

const PREREQ_PROMPT =
  `You identify true prerequisites for a skill. Given a skill and a numbered list of candidate prerequisites (all from easier/earlier material), return the numbers of candidates that MUST be understood first before learning the skill. Be strict — only include genuinely foundational dependencies, not merely related or adjacent topics. Return ONLY a comma-separated list of numbers (e.g. "2,5,9") or the word "none". No explanation.`;

const PREREQ_PICK_CAP = 8;

// Candidate indexes from "none" or "2,5,9", or null for any other reply: an
// empty or prose reply is a failed answer, not a "no prereqs" answer.
function parsePrereqResponse(text: string, n: number): number[] | null {
  const t = text.trim().toLowerCase().replace(/\.$/, "");
  if (t === "none" || t === "n/a") return [];
  if (!/^\d+(\s*,\s*\d+)*$/.test(t)) return null;
  const ks = [...new Set(t.split(",").map(Number))];
  if (ks.some((k) => k < 1 || k > n)) return null;
  return ks.map((k) => k - 1).slice(0, PREREQ_PICK_CAP);
}

// Rewrites a cache without its stale rows, so their prompts go out again. A
// repeated key (a torn append) keeps one row, as loadTsvCache reads it.
export function prune<C extends Columns>(
  t: Schema<C>,
  keep: (key: string, value: string) => boolean,
  why: string,
): void {
  const cache = loadTsvCache(t.path);
  if (!cache.size) return;
  const lines = readText(t.path).split("\n").length - 1;
  const fresh = [...cache].filter(([k, v]) => keep(k, v));
  if (fresh.length === lines) return;
  // An empty table does not write; a missing cache reads as empty.
  if (fresh.length) writeTable(t, fresh);
  else Deno.removeSync(t.path);
  console.log(
    `[prune] dropped ${
      lines - fresh.length
    } of ${lines} rows of ${t.path}: ${why}, or a repeated key`,
  );
}

export async function stagePrereq() {
  const { skills, diff, raw } = parseSkillsWithDifficulty();
  // A cache row is stale when it names an id outside this build (a rename or
  // a merge), or a pick no easier than its skill: raw difficulty moved, and
  // the pool the pick came from is gone.
  const dOf = new Map(
    skills.map((s, i) => [s.id, { band: diff[i], raw: raw[i] }]),
  );
  prune(PREREQS, (s, ps) => {
    const ds = dOf.get(s);
    return ds !== undefined &&
      (ps === "none" || ps.split(",").every((p) => easier(dOf.get(p), ds)));
  }, "a gone id or a pick no easier than its skill");
  prune(EXPAND, (s) => dOf.has(s), "a gone id");
  prune(TESTABLE, (s) => dOf.has(s), "a gone id");
  // SKIP_LLM=1 reuses the caches, less stale rows: a regression build needs no
  // generator.
  if (Deno.env.get("SKIP_LLM") === "1") {
    console.log("[prereq] SKIP_LLM=1: using existing caches only");
    return;
  }
  // NOTE: Claude sorts each skill into four classes, and "task" and
  // "knowledge" are testable: an assessor can grade the learner pass or fail.
  // Alternative: one yes/no question. On 70 skills Haiku then failed 41,
  // "test-wind-turbine-blades" among them; with four classes it failed 8 and
  // agreed with Sonnet 5.5 on 65. Alternative: require an existing exam per
  // skill. It gives ground truth but covers a small share of the catalogue.
  // Stage finalize turns a skill of class "area" or "other" into a topic, and
  // stage prereq leaves it out of the picks below, so this step runs first.
  await resumableClaude(
    "prereq:testable",
    TESTABLE.path,
    // An ESCO skill group is class area without a prompt (topicClassIds).
    skills.filter((s) => !s.tags.split(",").includes(ESCO_GROUP)),
    (s) =>
      `${TESTABLE_PROMPT}\n\nItem: ${s.title}${
        s.description ? `\nDescription: ${s.description.slice(0, 500)}` : ""
      }`,
    {
      numPredict: 20,
      schema: TESTABLE_SCHEMA,
      parse: (raw) => {
        const c = (JSON.parse(raw) as { class?: unknown })?.class;
        return typeof c === "string" && TESTABLE_CLASSES.includes(c) ? c : "";
      },
    },
  );
  const vecs = normalizedEmbeddingsForSkills(skills.map((s) => s.id));
  const tIvf = performance.now();
  const ivf = ivfIndex(vecs, skills.length);
  console.log(
    `[prereq] ivf: ${ivf.lists.length} lists in ${
      ((performance.now() - tIvf) / 1000).toFixed(1)
    } s`,
  );
  const candidates = await prereqCandidates(
    vecs,
    ivf,
    skills.map((s) => s.id),
  );
  // NOTE: A cached row answers the pool it was asked against, so a row whose
  // skill's pool hash changed is stale and asks again: a class, a source, or
  // a difficulty moved a candidate. Alternative: keep a row while its picks
  // stay in the pool. It misses every "none" row and every pool that gained a
  // candidate. Alternative: hash the whole prompt. A new title or description
  // then re-asks too.
  // NOTE: A row of a skill whose pool is now empty stays: no prompt can ask
  // again, and the gone-id and easier prunes above still check its picks.
  // Alternative: drop it. The 8 Dec paid run lost 734 rows that way, 472 of
  // them with picks, until they were restored from the cache before it.
  // The prune below runs before resumableClaude's key check: resumableClaude
  // counts its todo from the cache, and a run with nothing to ask needs no key.
  const topic = topicClassIds(skills);
  const pools: string[][] = [];
  for (const s of skills) {
    if (topic.has(s.id)) continue;
    const ids = candidates.get(s.id)!.map((j) => skills[j].id);
    pools.push([s.id, await poolHash(ids)]);
  }
  let hasPools = true;
  try {
    Deno.statSync(PREREQ_POOLS.path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
    hasPools = false;
  }
  const cachedPicks = loadTsvCache(PREREQS.path).size;
  if (!hasPools && cachedPicks) {
    throw new Error(
      `${PREREQ_POOLS.path}: expected the candidate pool hash of each of the ${cachedPicks} rows of ${PREREQS.path}, received no file. Without it every row would drop and ask again. Restore it: jj restore ${PREREQ_POOLS.path}`,
    );
  }
  const asked = new Map(
    hasPools ? readTable(PREREQ_POOLS).map((r) => [r.skill, r.pool]) : [],
  );
  const poolOf = new Map(pools.map(([s, h]) => [s, h]));
  // NOTE: A run whose sample skills have a changed pool asks only the sample
  // (PREREQ_SAMPLE): the skills that the graded pairs name, each with its full
  // pool. It keeps the other rows, stale or not, and their old pool hashes, so
  // stage status then grades the new sample picks among the old ones. The
  // next run finds the sample fresh and asks the rest. Alternative: a flag or
  // a stage for the sample. It is a second way to run one stage.
  const ids = new Set(skills.map((s) => s.id));
  const sampleRows = readTable(PREREQ_SAMPLE);
  const sample = new Set(
    sampleRows.map((r) => r.id).filter((id) => ids.has(id) && !topic.has(id)),
  );
  const stale = pools.filter(([s, h]) =>
    candidates.get(s)!.length && asked.get(s) !== h
  ).map(([s]) => s);
  const sampleStale = stale.filter((s) => sample.has(s)).length;
  const sampleRun = sampleStale > 0;
  console.log(
    `[prereq] ${stale.length} of ${pools.length} skills have a changed candidate pool, ${sampleStale} of the ${sample.size} sample skills (${sampleRows.length} rows of ${PREREQ_SAMPLE.path}; the others are gone or of class area or other)`,
  );
  prune(
    PREREQS,
    (s) =>
      (sampleRun && !sample.has(s)) || topic.has(s) ||
      candidates.get(s)?.length === 0 || asked.get(s) === poolOf.get(s),
    "a changed candidate pool",
  );
  writeTable(
    PREREQ_POOLS,
    sampleRun
      ? pools.flatMap(([s, h]) => {
        const old = asked.get(s);
        return sample.has(s) ? [[s, h]] : old ? [[s, old]] : [];
      })
      : pools,
  );
  if (sampleRun) {
    console.log(
      `[prereq] sample run: only the sample skills ask. Grade them: sh chain.sh snap. Then sh chain.sh prereq asks the other ${
        stale.length - sampleStale
      } skills.`,
    );
  }
  const asks = (id: string) => !sampleRun || sample.has(id);
  const jobs = skills.flatMap((s) => {
    const cands = candidates.get(s.id);
    return cands?.length && asks(s.id) ? [{ ...s, cands }] : [];
  });
  await resumableClaude(
    "prereq",
    PREREQ_CACHE,
    jobs,
    (job) => {
      const desc = job.description
        ? `\nDescription: ${job.description.slice(0, 200)}`
        : "";
      const list = job.cands.map((j, i) => `${i + 1}. ${skills[j].title}`)
        .join("\n");
      return `${PREREQ_PROMPT}\n\nSkill: ${job.title}${desc}\n\nCandidates:\n${list}\n\nPrerequisite numbers (or "none"):`;
    },
    {
      numPredict: 600,
      think: true,
      // "" rejects the reply; "none" caches an empty pick list.
      parse: (raw, job) => {
        const picks = parsePrereqResponse(raw, job.cands.length);
        if (!picks) return "";
        return picks.map((p) => skills[job.cands[p]].id).join(",") || "none";
      },
    },
  );

  // REVIEW: Claude also names each skill's prereqs, and each name snaps to a
  // skill: retrieval cannot reach a cross-domain prereq (linear-algebra →
  // computer-vision). On the 85 dependents of 252 missed expert pairs (11 Nov,
  // Haiku 5.5) it named 28 of them. Haiku runs both steps, as in the trial.
  // Alternative: Sonnet 5.5 for the names; a few times the
  // cost over every skill. Alternative: no expand. It saves about a quarter of
  // the cost, but in the 14 Nov build LectureBank recall falls from 0.207 to
  // 0.039 and Junyi recall from 0.173 to 0.128 without the named edges.
  await resumableClaude(
    "prereq:expand",
    EXPAND.path,
    skills.filter((s) => !topic.has(s.id) && asks(s.id)),
    (s) =>
      `${EXPAND_PROMPT}\n\nSkill: ${s.title}${
        s.description ? `\nDescription: ${s.description.slice(0, 2500)}` : ""
      }`,
    {
      numPredict: 200,
      schema: EXPAND_SCHEMA,
      parse: (raw) => {
        const names = parseExpand(raw);
        return names === null ? "" : names.join("; ") || "none";
      },
    },
  );
}

// ---------- stage snap ----------

// Matches each named prereq to a skill: Claude's expand names, and Oak's
// prior-knowledge statements. An exact match needs no prompt; else Claude
// picks from the name's SNAP_K nearest skills.
// REVIEW: Every inexact name gets a prompt. Alternative: take the nearest
// skill above a cosine gate without one. Over 21,634 cached answers, 0.5% of
// names reach 0.90, and there Claude chose the nearest skill only 51% of the
// time.
export async function stageSnap() {
  const { skills } = parseSkillsWithDifficulty();
  const ids = new Set(skills.map((s) => s.id));
  // A merge in stage dedupe renames a match; postproc follows the alias.
  const alias = loadAliasesCollapsed();
  prune(
    SNAP,
    (_, m) => m === "none" || ids.has(alias.get(m) ?? m),
    "a gone id",
  );
  // NOTE: No skill of class area or other is a match: not an exact title, and
  // not a candidate. A cached match to one is stale, and its name asks again.
  // Stage finalize drops each edge to such a skill, as stage prereq leaves it
  // out of its pools. Alternative: keep the match. Finalize then drops the
  // edge, and the name never reaches a testable skill.
  // The prune runs before resumableClaude's key check, as in stage prereq: a
  // keyless run rewrites the cache and then stops. `jj restore` brings the
  // rows back (claude.md).
  const topic = topicClassIds(skills);
  prune(
    SNAP,
    (_, m) => !topic.has(alias.get(m) ?? m),
    "a match of class area or other",
  );
  if (Deno.env.get("SKIP_LLM") === "1") {
    console.log("[snap] SKIP_LLM=1: using existing caches only");
    return;
  }
  const named: { dep: string; name: string }[] = [
    ...[...loadTsvCache(EXPAND.path)].flatMap(([dep, names]) =>
      names === "none" || !ids.has(dep)
        ? []
        : names.split("; ").map((name) => ({ dep, name }))
    ),
    ...oakPriorNames(skills),
  ];
  const vecs = normalizedEmbeddingsForSkills(skills.map((s) => s.id));
  const ivf = ivfIndex(vecs, skills.length);
  const idx = skillIndex(
    skills.filter((s) => !topic.has(s.id)),
    loadAliasesCollapsed(),
  );
  const snapped = loadTsvCache(SNAP.path);
  const exact: string[][] = [];
  const toSnap = new Map<string, { id: string; name: string; dep: string }>();
  for (const { dep, name } of named) {
    const key = slugify(name);
    if (snapped.has(key) || toSnap.has(key)) continue;
    const id = resolveConcept(name, idx);
    if (id) {
      snapped.set(key, id);
      exact.push([key, id]);
    } else toSnap.set(key, { id: key, name, dep });
  }
  // An exact match needs no prompt; it joins the cache as an answer.
  if (exact.length) {
    appendRows(SNAP.path, exact.map((r) => r.join("\t") + "\n").join(""));
  }
  const byId = new Map(skills.map((s) => [s.id, s]));
  const ask = [...toSnap.values()];
  console.log(
    `[snap] ${exact.length} exact, ${ask.length} to snap`,
  );
  const vecsOf = await embedBatch(
    ask.map((t) =>
      t.name.length < 40 ? `${t.name}. Skill: ${t.name}. ${t.name}.` : t.name
    ),
    "snap",
  );
  const snapJobs = ask.map((t, k) => ({
    ...t,
    cands: ivfTop(
      ivf,
      vecs,
      normalize(vecsOf[k], `prereq name "${t.name}"`),
      SNAP_K,
      (j) => !topic.has(skills[j].id),
    ).map((c) => skills[c.idx].id),
  }));
  await resumableClaude(
    "snap",
    SNAP.path,
    snapJobs,
    (j) =>
      `${SNAP_PROMPT}\n\nSkill: ${j.name} (a prerequisite of ${
        byId.get(j.dep)!.title
      })\n\nCandidates:\n${
        j.cands.map((id, i) => {
          const c = byId.get(id)!;
          return `${i + 1}. ${c.title}${
            c.description ? ` — ${c.description.slice(0, 100)}` : ""
          }`;
        }).join("\n")
      }`,
    { numPredict: 20, schema: SNAP_SCHEMA, parse: snapClean },
  );
}

// ---------- stage postproc ----------

// REVIEW: A skill is a subject area when its id is the topic of 50 or more
// skills (problem-solving, geometry, mathematics); the cutoff is your decision
// of 10 Nov. An edge drops when its prereq is a subject area and its dependent
// carries that area as a topic: "mathematics → arithmetic" orders nothing.
// "linear-algebra → dimensionality-reduction" stays. Alternative: drop every
// edge of a subject area, the first plan. Then 59 of the 258 expert
// positives (linear-algebra → word-embedding, …) can never be recalled.
// Topics come from 3b_tagged_deduped.tsv: stage finalize adds LCSH ancestors
// after this stage, and the areas must not move under the filter.
export const SUBJECT_MIN = 50;

export function subjectAreaEdge(
  skills: { id: string; topics: string[] }[],
): (dep: string, pre: string) => boolean {
  const n = new Map<string, number>();
  const topicsOf = new Map<string, Set<string>>();
  for (const s of skills) {
    const ts = new Set(s.topics);
    topicsOf.set(s.id, ts);
    for (const t of ts) n.set(t, (n.get(t) ?? 0) + 1);
  }
  return (dep, pre) =>
    (n.get(pre) ?? 0) >= SUBJECT_MIN && (topicsOf.get(dep)?.has(pre) ?? false);
}

export function stagePostproc() {
  const tagged = readTable(TAGGED_DEDUPED);
  const skill = new Map(
    tagged.map((s) => [s.id, {
      title: s.title,
      tags: s.tags,
      topics: new Set(s.topics.split(",").filter(Boolean)),
    }]),
  );
  const diffs = readDifficulty();
  for (const id of skill.keys()) {
    if (!diffs.has(id)) {
      throw new Error(
        `${BUILD}/4_difficulty.tsv: expected a row for "${id}", received none. ${
          rerun(`${BUILD}/4_difficulty.tsv`)
        }`,
      );
    }
  }
  const diffOf = (id: string) => {
    const d = diffs.get(id);
    if (!d) {
      throw new Error(
        `${BUILD}/4_difficulty.tsv: expected a difficulty row for "${id}", received none. ${
          rerun(`${BUILD}/4_difficulty.tsv`)
        }`,
      );
    }
    return d;
  };

  // Both tables name skills from before dedupe, so an alias maps them in.
  const alias = loadAliasesCollapsed();
  // Stage prereq resumes from its cache, so a rerun keeps a stale row.
  const fix = (path: string) =>
    path === PREREQS.path
      ? `${rerun(path)}. It drops the rows that name a gone id and asks again.`
      : rerun(path);
  const inSkills = (id: string, path: string, line: number) => {
    if (!skill.has(alias.get(id) ?? id)) {
      throw new Error(
        `${path}:${line}: expected a skill id from ${TAGGED_DEDUPED.path}, received "${id}". ${
          fix(path)
        }`,
      );
    }
  };
  let raw: [string, string][] = readTable(PREREQS).flatMap(
    ({ skill: s, picks }, i) =>
      picks.map((p): [string, string] => {
        inSkills(s, PREREQS.path, i + 1);
        inSkills(p, PREREQS.path, i + 1);
        return [alias.get(s) ?? s, alias.get(p) ?? p];
      }).filter(([a, b]) => a !== b),
  );
  readTable(SEEDS).forEach((r, i) => {
    inSkills(r.src_id, SEEDS.path, i + 2);
    inSkills(r.dst_id, SEEDS.path, i + 2);
  });
  // Named prereqs: stage prereq's expand names, snapped to skills.
  const snapOf = new Map<string, string>();
  readTable(SNAP).forEach(({ name, match }, i) => {
    if (match !== "none") inSkills(match, SNAP.path, i + 1);
    snapOf.set(name, match);
  });
  const named = new Set<string>();
  let names = 0, unsnapped = 0;
  const addNamed = (s: string, name: string) => {
    names++;
    const m = snapOf.get(slugify(name));
    if (m === undefined) unsnapped++;
    if (m === undefined || m === "none") return;
    const p = alias.get(m) ?? m;
    if (p !== s) named.add(`${s}\t${p}`);
  };
  readTable(EXPAND).forEach(({ skill: s0, names: ns }, i) => {
    if (ns === "none") return;
    inSkills(s0, EXPAND.path, i + 1);
    for (const name of ns.split("; ")) addNamed(alias.get(s0) ?? s0, name);
  });
  for (const { dep, name } of oakPriorNames(tagged)) {
    addNamed(dep, name);
  }
  // A rejected snap reply stays unanswered, as a rejected prereq reply does.
  // More than that means stage prereq did not finish.
  if (unsnapped > names * 0.05) {
    throw new Error(
      `${SNAP.path}: expected an answer for at least 95% of the ${names} names in ${EXPAND.path}, received none for ${unsnapped}. ${
        rerun(SNAP.path)
      }`,
    );
  }
  // Each edge's first origin; a seed overwrites it at seed ingestion.
  const origin = new Map<string, string>();
  for (const [s, p] of raw) origin.set(`${s}\t${p}`, "pick");
  for (const k of named) {
    if (origin.has(k)) continue;
    origin.set(k, "snap");
    raw.push(k.split("\t") as [string, string]);
  }
  console.log(
    `[postproc] raw edges: ${raw.length} (${named.size} named, ${unsnapped} of ${names} names unsnapped)`,
  );

  // Load seed edges for exemption
  const seeds = readSeeds();
  const seedEdgeKeys = new Set(seeds.map((e) => `${e.dep}\t${e.pre}`));
  const isSeed = (s: string, p: string): boolean =>
    seedEdgeKeys.has(`${s}\t${p}`);
  // REVIEW: A course-catalog seed whose prereq sits in a higher band than its
  // dependent drops; an expert seed stays. A catalog names a course
  // requirement ("calculus → probability"), and stage difficulty orders course
  // seeds last, so an inverted one contradicts the anchors and expert pairs.
  // Alternative: drop every course seed. Recall fell 54 → 31 at CSP scale.
  const expertKeys = new Set(
    seeds.filter((e) => e.source !== "courses").map((e) =>
      `${e.dep}\t${e.pre}`
    ),
  );
  console.log(`[postproc] seed keys: ${seeds.length}`);

  // K-3 ELA frameworks give holiday-retell leaves 1,800+ dependents, and the
  // hub caps miss them.
  const LEAF_PATTERN =
    /retell-stories-related-to-.*-day|customs-around-.*-day|-national-independence-day|classify-character-traits-and-their-influence|understand-object-naming-and-naming-conventions/;
  const beforeLeaf = raw.length;
  let leafExempt = 0;
  raw = raw.filter(([s, p]) => {
    if (!LEAF_PATTERN.test(p)) return true;
    if (isSeed(s, p)) {
      leafExempt++;
      return true;
    }
    return false;
  });
  console.log(
    `[postproc] dropped ${
      beforeLeaf - raw.length
    } leaf-pattern edges (${leafExempt} seed exempt)`,
  );

  // Candidate generation drops a cross-language pair; a named prereq skips it.
  const beforeLang = raw.length;
  raw = raw.filter(([s, p]) => {
    const ls = langTokenOf(s), lp = langTokenOf(p);
    return !ls || !lp || ls === lp || isSeed(s, p);
  });
  console.log(
    `[postproc] dropped ${beforeLang - raw.length} cross-language edges`,
  );
  const beforeSe = raw.length;
  raw = raw.filter(([s, p]) =>
    isSeed(s, p) || !seInverted(skill.get(s)!.tags, skill.get(p)!.tags)
  );
  console.log(
    `[postproc] dropped ${
      beforeSe - raw.length
    } edges whose prereq has a higher Skills England level`,
  );

  // Filter 0: band-inverted
  let bandExempt = 0;
  const beforeBand = raw.length;
  // REVIEW: A named prereq of an unanchored skill skips filters 0 and 0a.
  // The dependent sits in the band-11 pile, so a true prereq (linear-algebra
  // for computer-vision) is rarely easier; the chain lift in stage finalize
  // then orders the bands. In the trial the guard blocked half the named
  // prereqs, 90% with an unanchored dependent, and all 14 lost expert pairs.
  // Alternative: the guard for every edge; recall stays under the floor.
  // You approved this on 11 Nov.
  const liftable = (s: string, p: string) =>
    named.has(`${s}\t${p}`) && !diffOf(s).anchored;
  let namedExempt = 0;
  raw = raw.filter(([s, p]) => {
    if (diffOf(p).band <= diffOf(s).band) return true;
    if (isSeed(s, p)) {
      bandExempt++;
      return true;
    }
    if (liftable(s, p)) {
      namedExempt++;
      return true;
    }
    return false;
  });
  console.log(
    `[postproc] dropped ${
      beforeBand - raw.length
    } band-inverted (${bandExempt} seed exempt)`,
  );

  // Filter 0a: raw-difficulty monotonicity (catches same-band reversals)
  const RAW_EPS = 0.05;
  // A same-band prereq may sit up to RAW_DELTA above its dependent (lib.ts).
  let rawExempt = 0;
  const beforeRaw = raw.length;
  raw = raw.filter(([s, p]) => {
    const sR = diffOf(s).raw;
    const pR = diffOf(p).raw;
    if (pR - sR <= RAW_DELTA || diffOf(p).band < diffOf(s).band) return true;
    if (isSeed(s, p)) {
      rawExempt++;
      return true;
    }
    if (liftable(s, p)) {
      namedExempt++;
      return true;
    }
    return false;
  });
  console.log(
    `[postproc] dropped ${
      beforeRaw - raw.length
    } raw-inverted (${rawExempt} seed exempt)`,
  );
  console.log(
    `[postproc] filters 0 and 0a kept ${namedExempt} named prereqs of unanchored skills`,
  );

  // NOTE: A short skill (1-2 words) keeps a long prereq. Alternative: drop
  // each such edge as a sub-concept picked as a prereq. That filter cut
  // 35,125 final edges of 20,286 skills. In a hand-read sample of 60, about
  // 50 are right (`calipers` ← measure length with standard tools,
  // `travel-insurance` ← how insurance protects a person) and 2 are the
  // sub-concept it aimed at (`define-bacteria` ← compare prokaryotic and
  // eukaryotic cells). Filters 0 and 0a already drop a harder prereq.
  // Filter 0b: hypernym
  const sigSlugToks = (id: string): Set<string> => {
    const out = new Set<string>();
    for (const w of id.split("-")) {
      if (w.length >= 3 && !SIG_STOP.has(w)) out.add(w);
    }
    return out;
  };
  const beforeHyp = raw.length;
  raw = raw.filter(([s, p]) => {
    if (isSeed(s, p)) return true;
    const pT = sigSlugToks(p);
    if (pT.size < 2) return true;
    const sT = sigSlugToks(s);
    if (sT.size === 0) return true;
    for (const t of pT) if (!sT.has(t)) return true;
    return sT.size <= pT.size;
  });
  console.log(`[postproc] hypernym: dropped ${beforeHyp - raw.length}`);

  // Filter 1: onet:tech
  const bySkill = new Map<string, string[]>();
  for (const [s, p] of raw) {
    const arr = bySkill.get(s) ?? [];
    arr.push(p);
    bySkill.set(s, arr);
  }
  let droppedTech = 0;
  const techFiltered: [string, string][] = [];
  for (const [s, prereqs] of bySkill) {
    const ssk = skill.get(s);
    const sIsTech = ssk?.tags.includes("onet:tech") ?? false;
    const sRaw = diffOf(s).raw;
    const kept = prereqs.filter((p) => {
      if (isSeed(s, p)) return true;
      const psk = skill.get(p);
      if (!psk) return true;
      const pIsTech = psk.tags.includes("onet:tech");
      if (!pIsTech) return true;
      if (sIsTech) return sRaw - diffOf(p).raw >= 2.0;
      if (ssk?.topics.has(p)) return true;
      return false;
    });
    let final = kept;
    if (final.length === 0 && !sIsTech && prereqs.length > 0) {
      const firstNonTech = prereqs.find((p) =>
        !(skill.get(p)?.tags.includes("onet:tech") ?? false)
      );
      if (firstNonTech) final = [firstNonTech];
    }
    droppedTech += prereqs.length - final.length;
    for (const p of final) techFiltered.push([s, p]);
  }
  raw = techFiltered;
  console.log(`[postproc] dropped ${droppedTech} onet:tech edges`);

  // Filter 2: per-topic + global hub cap
  const PER_TOPIC_CAP = 30;
  // NOTE: A prereq keeps its 1,000 dependents nearest in difficulty. At 150
  // the cap cut 343k edges, often a skill's only bridge to its foundations
  // (medicines ← chemistry). At 1,000 (28 Nov), occupational closures that
  // reach band 2 rose from 84.7% to 89.2%, LectureBank recall from 54 to 64,
  // and Junyi recall fell from 33 to 30: the cycle breaker dropped 1,443
  // edges, not 718. Alternative: no global cap, the per-topic cap alone. Not
  // measured; it lets a hub keep thousands of dependents.
  const GLOBAL_CAP = 1000;
  const TECH_HUB_CAP = 15;
  const downstream = new Map<string, [string, string][]>();
  for (const e of raw) {
    const arr = downstream.get(e[1]) ?? [];
    arr.push(e);
    downstream.set(e[1], arr);
  }
  let droppedHub = 0, droppedPerTopic = 0;
  const keep = new Set<string>();
  for (const [prereqId, edges] of downstream) {
    const pIsTech = skill.get(prereqId)?.tags.includes("onet:tech") ?? false;
    const pRaw = diffOf(prereqId).raw;
    edges.sort((a, b) =>
      Math.abs(diffOf(a[0]).raw - pRaw) -
      Math.abs(diffOf(b[0]).raw - pRaw)
    );
    if (pIsTech) {
      for (let i = 0; i < edges.length; i++) {
        const [s, p] = edges[i];
        if (isSeed(s, p)) {
          keep.add(`${s}\t${p}`);
          continue;
        }
        if (i < TECH_HUB_CAP) keep.add(`${s}\t${p}`);
        else droppedHub++;
      }
      continue;
    }
    const perTopic = new Map<string, number>();
    let kept = 0;
    for (const [s, p] of edges) {
      if (isSeed(s, p)) {
        keep.add(`${s}\t${p}`);
        kept++;
        continue;
      }
      const ct = skill.get(s)?.topics;
      const topics = ct && ct.size ? [...ct] : ["_notopic"];
      const allowed = topics.filter((t) =>
        (perTopic.get(t) ?? 0) < PER_TOPIC_CAP
      );
      if (allowed.length === 0) {
        droppedPerTopic++;
        continue;
      }
      if (kept >= GLOBAL_CAP) {
        droppedHub++;
        continue;
      }
      keep.add(`${s}\t${p}`);
      for (const t of allowed) perTopic.set(t, (perTopic.get(t) ?? 0) + 1);
      kept++;
    }
  }
  // NOTE: The caps never take the last prereq of a skill: it keeps the capped
  // prereq nearest in difficulty. A cap keeps the dependents nearest the hub,
  // so a hard skill lost its one link to a foundation (accounting-techniques
  // ← arithmetic). It keeps 4,983 such edges (29 Nov), 1,230 of them to
  // reading-comprehension; about 38 of a sample of 45 are right, and
  // occupational closures that reach band 2 rose from 94.8% to 95.9%.
  // The gain rests on generic hubs: without each edge from a skill to its
  // one prereq among reading-comprehension, basic-reading, arithmetic,
  // active-listening, computer-literacy, understand-basic-communication-skills,
  // and critical-thinking, reach is 94.9%; without reading-comprehension
  // alone it is 95.7%.
  // Alternative: raise the caps. A hub then keeps thousands of
  // dependents that reach it through another prereq anyway.
  const hasPrereq = new Set([...keep].map((k) => k.split("\t")[0]));
  const lastOf = new Map<string, string>();
  for (const [s, p] of raw) {
    if (hasPrereq.has(s) || skill.get(p)?.tags.includes("onet:tech")) continue;
    const q = lastOf.get(s);
    const gap = (x: string) => Math.abs(diffOf(s).raw - diffOf(x).raw);
    if (q === undefined || gap(p) < gap(q)) lastOf.set(s, p);
  }
  for (const [s, p] of lastOf) keep.add(`${s}\t${p}`);
  let final: [string, string][] = raw.filter((e) =>
    keep.has(`${e[0]}\t${e[1]}`)
  );
  console.log(
    `[postproc] hub caps: dropped ${droppedPerTopic} per-topic, ${droppedHub} global/tech; kept the last prereq of ${lastOf.size} skills`,
  );

  // Heuristic orphan fix
  const orphanSkills = new Set<string>();
  const hasEdge = new Set(final.map(([s]) => s));
  for (const id of skill.keys()) if (!hasEdge.has(id)) orphanSkills.add(id);
  const wordCount = new Map<string, number>();
  for (const [id] of skill) {
    for (const w of id.split("-")) {
      if (w.length >= 5) wordCount.set(w, (wordCount.get(w) ?? 0) + 1);
    }
  }
  const stopWords = new Set<string>();
  for (const [w, n] of wordCount) if (n > 300) stopWords.add(w);
  const heurUseCount = new Map<string, number>();
  const HEUR_CAP = 15;
  const HEUR_MIN_GAP = 4;
  let orphanFixed = 0;
  const orphanTitleTok = (id: string): Set<string> => {
    const out = new Set<string>();
    for (const w of id.split("-")) {
      if (w.length >= 4 && !stopWords.has(w)) out.add(w);
    }
    return out;
  };
  for (const orphanId of orphanSkills) {
    const sRaw = diffOf(orphanId).raw;
    // A candidate is a skill whose whole id is one word of the orphan's title.
    const ranked: string[] = [];
    for (const w of orphanTitleTok(orphanId)) {
      const c = skill.get(w);
      if (w.length < 5 || w === orphanId || !c) continue;
      if (c.tags.includes("onet:tech")) continue;
      if (sRaw - diffOf(w).raw < HEUR_MIN_GAP) continue;
      ranked.push(w);
    }
    ranked.sort((a, b) =>
      (heurUseCount.get(a) ?? 0) - (heurUseCount.get(b) ?? 0) ||
      diffOf(a).raw - diffOf(b).raw
    );
    for (const candId of ranked) {
      const n = heurUseCount.get(candId) ?? 0;
      if (n >= HEUR_CAP) continue;
      final.push([orphanId, candId]);
      origin.set(`${orphanId}\t${candId}`, "orphan");
      heurUseCount.set(candId, n + 1);
      orphanFixed++;
      break;
    }
  }
  console.log(
    `[postproc] orphan fix: added ${orphanFixed}/${orphanSkills.size}`,
  );

  // Cross-domain filter
  const FOUNDATION = new Set([
    "mathematics",
    "math",
    "arithmetic",
    "reading",
    "writing",
    "reading-comprehension",
    "written-expression",
    "active-listening",
    "speaking",
    "problem-solving",
    "critical-thinking",
    "complex-problem-solving",
    "deductive-reasoning",
    "inductive-reasoning",
    "active-learning",
    "learning-strategies",
  ]);
  const outPerSkill = new Map<string, number>();
  for (const [s] of final) outPerSkill.set(s, (outPerSkill.get(s) ?? 0) + 1);
  let droppedCross = 0;
  for (let i = final.length - 1; i >= 0; i--) {
    const [s, p] = final[i];
    if (isSeed(s, p)) continue;
    if (FOUNDATION.has(p)) continue;
    const srcT = skill.get(p)?.topics, dstT = skill.get(s)?.topics;
    if (!srcT || !dstT || srcT.size < 2 || dstT.size < 2) continue;
    if ([...srcT].some((t) => dstT.has(t))) continue;
    const st = orphanTitleTok(p), dt = orphanTitleTok(s);
    let tOverlap = 0;
    for (const t of st) if (dt.has(t)) tOverlap++;
    if (tOverlap > 0) continue;
    if ((outPerSkill.get(s) ?? 0) <= 1) continue;
    final.splice(i, 1);
    outPerSkill.set(s, (outPerSkill.get(s) ?? 0) - 1);
    droppedCross++;
  }
  console.log(`[postproc] cross-domain: dropped ${droppedCross}`);

  // Stage downward's links: each linked school standard is a prereq of its
  // ESCO row. A link passes the band, raw, and grade guards of a pick, and the
  // cycle breaker below; the other pick filters judge a pair that the
  // downward judge already judged, across domains by design.
  // NOTE: A row under an ESCO row through `parent` takes the ESCO row's links
  // as its own edges (readDownwardLinks). `parent` is no prereq edge, so
  // otherwise an O*NET or Lightcast row under a linked skill reaches no
  // standard. Alternative: edges on the ESCO row only. It adds fewer edges,
  // but each row under it loses the path to school that the hand-gold
  // condition of stage downward already counts.
  {
    const own = new Set(readTable(DOWNWARD_LINKS).map((r) => r.id));
    const gradeEnds = (id: string) => {
      const g = tagGrades(skill.get(id)!.tags);
      return g.length ? [Math.min(...g), Math.max(...g)] : [-2, -2];
    };
    const existing = new Set(final.map(([s, p]) => `${s}\t${p}`));
    let links = 0, inherited = 0, band = 0, rawInv = 0, gap = 0, added = 0;
    for (const [s, ps] of readDownwardLinks(tagged)) {
      for (const p of ps) {
        links++;
        if (!own.has(s)) inherited++;
        const ds = diffOf(s), dp = diffOf(p);
        if (dp.band > ds.band) band++;
        else if (dp.raw > ds.raw - RAW_EPS && dp.band === ds.band) rawInv++;
        else if (gradeGap(gradeEnds(s)[0], gradeEnds(p)[1])) gap++;
        else if (!existing.has(`${s}\t${p}`)) {
          existing.add(`${s}\t${p}`);
          origin.set(`${s}\t${p}`, "downward");
          final.push([s, p]);
          added++;
        }
      }
    }
    console.log(
      `[postproc] downward: ${links} links (${inherited} through parent); dropped ${band} band-inverted, ${rawInv} raw-inverted, ${gap} past the grade gap; added ${added}`,
    );
  }

  // Seed ingestion
  let seedAdded = 0, seedDup = 0, seedMissing = 0, courseInverted = 0;
  {
    const existing = new Set(final.map(([s, p]) => `${s}\t${p}`));
    // The first seed of a pair names it, as the first one adds it.
    const seeded = new Set<string>();
    for (const { pre: src, dep: dst, source } of seeds) {
      if (!skill.has(src) || !skill.has(dst) || src === dst) {
        seedMissing++;
        continue;
      }
      const key = `${dst}\t${src}`;
      if (!expertKeys.has(key) && diffOf(src).band > diffOf(dst).band) {
        courseInverted++;
        continue;
      }
      if (!seeded.has(key)) origin.set(key, source);
      seeded.add(key);
      if (existing.has(key)) {
        seedDup++;
        continue;
      }
      final.push([dst, src]);
      existing.add(key);
      seedAdded++;
    }
  }
  console.log(
    `[postproc] seeds: added=${seedAdded}, dup=${seedDup}, missing=${seedMissing}, inverted course seeds dropped=${courseInverted}`,
  );

  // A subject area is no prereq of a skill inside it (SUBJECT_MIN), seed
  // edges included.
  {
    const areaEdge = subjectAreaEdge(
      [...skill].map(([id, s]) => ({ id, topics: [...s.topics] })),
    );
    const gone = final.filter(([s, p]) => areaEdge(s, p));
    final = final.filter(([s, p]) => !areaEdge(s, p));
    console.log(
      `[postproc] subject areas: dropped ${gone.length} edges (${
        gone.filter(([s, p]) => isSeed(s, p)).length
      } seed)`,
    );
  }

  // Cycle breaker (Tarjan + rank-based back-edge drop)
  let cyclesBroken = 0, cyclesSeedDropped = 0, cyclesDownward = 0;
  for (let round = 0;; round++) {
    const adj = new Map<string, string[]>();
    for (const [s, p] of final) {
      const arr = adj.get(p) ?? [];
      arr.push(s);
      adj.set(p, arr);
    }
    const sccs = stronglyConnected(adj);
    if (sccs.length === 0) break;
    if (round === 100) {
      throw new Error(
        `postproc: expected a DAG within 100 cycle-breaker rounds, received ${sccs.length} cycles still left. Check the rank rule in the cycle breaker.`,
      );
    }
    const toDrop = new Set<string>();
    for (const scc of sccs) {
      const sccSet = new Set(scc);
      const internal: { s: string; p: string; seed: boolean }[] = [];
      for (const [s, p] of final) {
        if (!sccSet.has(s) || !sccSet.has(p)) continue;
        internal.push({ s, p, seed: isSeed(s, p) });
      }
      const seedInDeg = new Map<string, number>(),
        seedAdj = new Map<string, string[]>();
      for (const n of scc) seedInDeg.set(n, 0);
      for (const e of internal) {
        if (e.seed) {
          const arr = seedAdj.get(e.p) ?? [];
          arr.push(e.s);
          seedAdj.set(e.p, arr);
          seedInDeg.set(e.s, (seedInDeg.get(e.s) ?? 0) + 1);
        }
      }
      const rankFor = new Map<string, number>();
      const ready: string[] = [...scc].filter((n) =>
        (seedInDeg.get(n) ?? 0) === 0
      );
      ready.sort((a, b) => diffOf(a).raw - diffOf(b).raw);
      let rank = 0;
      const seedCycleNodes = new Set(scc);
      while (ready.length) {
        const u = ready.shift()!;
        rankFor.set(u, rank++);
        seedCycleNodes.delete(u);
        for (const v of seedAdj.get(u) ?? []) {
          seedInDeg.set(v, (seedInDeg.get(v) ?? 0) - 1);
          if (seedInDeg.get(v) === 0) {
            let ins = 0;
            while (
              ins < ready.length &&
              diffOf(ready[ins]).raw <= diffOf(v).raw
            ) ins++;
            ready.splice(ins, 0, v);
          }
        }
      }
      const leftover = [...seedCycleNodes].sort((a, b) =>
        diffOf(a).raw - diffOf(b).raw
      );
      for (const n of leftover) rankFor.set(n, rank++);
      // Ranks are distinct, so each cycle holds an edge that does not rise in
      // rank, and each round drops at least one edge per cycle.
      for (const e of internal) {
        if ((rankFor.get(e.p)!) >= (rankFor.get(e.s)!)) {
          toDrop.add(`${e.s}\t${e.p}`);
          if (e.seed) cyclesSeedDropped++;
          if (origin.get(`${e.s}\t${e.p}`) === "downward") cyclesDownward++;
        }
      }
    }
    const before = final.length;
    for (let i = final.length - 1; i >= 0; i--) {
      if (toDrop.has(`${final[i][0]}\t${final[i][1]}`)) final.splice(i, 1);
    }
    if (before === final.length) {
      throw new Error(
        `postproc: expected round ${round} of the cycle breaker to drop an edge from ${sccs.length} cycles, received none. Check the rank rule in the cycle breaker.`,
      );
    }
    cyclesBroken += before - final.length;
  }
  console.log(
    `[postproc] cycle-breaker: ${cyclesBroken} edges (${cyclesSeedDropped} seed, ${cyclesDownward} downward)`,
  );

  // Transitive reduction: drop s -> p when another prereq of s reaches p.
  // REVIEW: Per node, walk the prereqs nearest first and mark what each walk
  // reaches. Memory is O(nodes + edges). Alternative: one reachability bitset
  // per node. It is faster, but it costs nodes^2 / 8 bytes, 1.25 GB at 10^5.
  // NOTE: The walk does not go past a skill of class area or other: stage
  // finalize drops each edge through it, so a path through it implies no
  // edge. Alternative: let finalize reconnect the prereqs of an area skill to
  // its dependents. A broad skill then hands its many loose prereqs to each
  // dependent (finalize's NOTE).
  {
    const topic = topicClassIds(tagged);
    // An alias can fold two picks into one edge. A repeat would mark itself redundant.
    final = [...new Map(final.map((e) => [`${e[0]}\t${e[1]}`, e])).values()];
    const ids = [...new Set(final.flat())];
    const idx = new Map(ids.map((id, i) => [id, i]));
    const pres: number[][] = ids.map(() => []);
    const deps: number[][] = ids.map(() => []);
    for (const [s, p] of final) {
      pres[idx.get(s)!].push(idx.get(p)!);
      deps[idx.get(p)!].push(idx.get(s)!);
    }
    // Kahn order: every prereq comes before its dependents.
    const left = pres.map((a) => a.length);
    const pos = new Int32Array(ids.length).fill(-1);
    const queue = left.flatMap((n, i) => n === 0 ? [i] : []);
    for (let head = 0; head < queue.length; head++) {
      pos[queue[head]] = head;
      for (const d of deps[queue[head]]) if (--left[d] === 0) queue.push(d);
    }
    if (queue.length !== ids.length) {
      throw new Error(
        `postproc: expected a DAG before the transitive reduction, received ${
          ids.length - queue.length
        } of ${ids.length} nodes on or below a cycle. Check the cycle breaker.`,
      );
    }
    const MAX_STEPS = 2_000_000_000;
    let steps = 0;
    const mark = new Int32Array(ids.length).fill(-1);
    const redundant = new Set<string>();
    for (let s = 0; s < ids.length; s++) {
      for (const p of pres[s].toSorted((a, b) => pos[b] - pos[a])) {
        if (mark[p] === s) {
          redundant.add(`${ids[s]}\t${ids[p]}`);
          continue;
        }
        mark[p] = s;
        const stack = [p];
        while (stack.length) {
          const n = stack.pop()!;
          if (topic.has(ids[n])) continue;
          for (const q of pres[n]) {
            if (++steps > MAX_STEPS) {
              throw new Error(
                `postproc: expected the transitive reduction within ${MAX_STEPS} edge visits, received ${steps} at node ${s} of ${ids.length} (${
                  ids[s]
                }). Cap the edges per skill in the hub caps, or switch to bitsets.`,
              );
            }
            if (mark[q] !== s) {
              mark[q] = s;
              stack.push(q);
            }
          }
        }
      }
    }
    final = final.filter(([s, p]) => !redundant.has(`${s}\t${p}`));
    const seedsImplied = [...redundant].filter((k) => seedEdgeKeys.has(k));
    const downImplied = [...redundant].filter((k) =>
      origin.get(k) === "downward"
    );
    console.log(
      `[postproc] transitive reduction: dropped ${redundant.size} edges (${seedsImplied.length} seed, ${downImplied.length} downward, each implied by a path) in ${steps} visits`,
    );
  }

  // Write (sorted for deterministic output across runs)
  final.sort((a, b) =>
    a[0] === b[0]
      ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
      : (a[0] < b[0] ? -1 : 1)
  );
  const perSource = new Map<string, number>();
  const rows = final.map(([s, p]) => {
    const o = origin.get(`${s}\t${p}`);
    if (!o) {
      throw new Error(
        `postproc: expected an origin for edge ${s} ← ${p}, received none. A step adds edges without origin.set; give it one.`,
      );
    }
    perSource.set(o, (perSource.get(o) ?? 0) + 1);
    return [s, p, o];
  });
  const twin = final.findIndex((e, i) =>
    i > 0 && e[0] === final[i - 1][0] && e[1] === final[i - 1][1]
  );
  if (twin >= 0) {
    throw new Error(
      `postproc: expected each (skill_id, prereq_id) pair once in ${EDGES.path}, received ${
        final[twin].join(" ← ")
      } twice. A step in stagePostproc (prereq.ts) pushes an edge to final without the seen-pair check; dedupe it there.`,
    );
  }
  console.log(
    `[postproc] edges per source: ${
      [...perSource].sort((a, b) => b[1] - a[1]).map(([o, n]) => `${o}=${n}`)
        .join(", ")
    }`,
  );
  writeTable(EDGES, rows);
}

// ---------- stage finalize ----------

// The chain lift moves an unanchored skill at most 4 bands (decision, 12 Nov).
// At 93k skills, cap 4 recovers 37 expert pairs and cap 3 recovers 36;
// precision is 7/26 and 7/24.
const LIFT_CAP = 4;

export function stageFinalize() {
  const skills = readTable(TAGGED_DEDUPED);
  const dm = readDifficulty();
  const skillIdSet = new Set<string>(skills.map((s) => s.id));
  [...dm.keys()].forEach((id, i) => {
    if (!skillIdSet.has(id)) {
      throw new Error(
        `${DIFFICULTY.path}:${i + 2}: expected a skill id, received "${id}". ${
          rerun(DIFFICULTY.path)
        }`,
      );
    }
  });

  // NOTE: A skill of class "area" or "other" leaves skills.tsv, and its id
  // becomes a topic of each dependent. Each edge through it drops; its prereqs
  // do not reconnect to its dependents. Alternative: reconnect them. A broad
  // skill then hands its many loose prereqs to each dependent.
  const topicIds = topicClassIds(skills);
  const testable = readTable(TESTABLE);
  testable.forEach(({ skill }, i) => {
    if (!skillIdSet.has(skill)) {
      throw new Error(
        `${TESTABLE.path}:${
          i + 1
        }: expected a skill id from ${TAGGED_DEDUPED.path}, received "${skill}". ${
          rerun(TESTABLE.path)
        }. It drops the rows that name a gone id and asks again.`,
      );
    }
  });
  // NOTE: A skill with no class (Claude refused, so the prompt stays
  // uncached) stays a node, as a rejected snap reply stays unanswered. The 29
  // Nov build has 31 refusals; a bound of 100 leaves room, and a missed prereq
  // run exceeds it. Alternative: stop on any unclassified skill. Then
  // finalize could never run.
  const classOf = new Map(testable.map((r) => [r.skill, r.class]));
  // An ESCO skill group has no class: it is class area by construction.
  const unclassified = skills.filter((s) =>
    !classOf.has(s.id) && !s.tags.split(",").includes(ESCO_GROUP)
  ).map((s) => s.id);
  const firstIds = unclassified.slice(0, 5).join(", ");
  if (unclassified.length > 100) {
    throw new Error(
      `${TESTABLE.path}: expected a class for all but at most 100 of the ${skills.length} skills in ${TAGGED_DEDUPED.path}, received none for ${unclassified.length} (${firstIds}). ${
        rerun(TESTABLE.path)
      }`,
    );
  }
  if (topicIds.size === skills.length) {
    throw new Error(
      `${TESTABLE.path}: expected at least one skill of class task or knowledge, received every one of the ${skills.length} skills as class area or other. ${
        rerun(TESTABLE.path)
      }`,
    );
  }

  const alias = loadAliasesCollapsed();
  const remap = (id: string) => alias.get(id) ?? id;

  const prereqs = new Map<string, string[]>();
  // Each dependent's prereqs of class "area" or "other", as topics.
  const topicsOf = new Map<string, string[]>();
  let topicEdges = 0;
  // The skills an edge through an area or other skill links: not orphans.
  const topicLinked = new Set<string>();
  const edgesPath = EDGES.path;
  readTable(EDGES).forEach(({ skill_id: s0, prereq_id: p0 }, i) => {
    const s = remap(s0), p = remap(p0);
    // postproc wrote these edges from the same skills and aliases.
    for (const id of [s, p]) {
      if (!skillIdSet.has(id)) {
        throw new Error(
          `${edgesPath}:${i + 2}: expected a skill id, received "${id}". ${
            rerun(edgesPath)
          }`,
        );
      }
    }
    if (s === p) {
      throw new Error(
        `${edgesPath}:${
          i + 2
        }: expected two skills, received "${s0}" → "${p0}", which aliases to one. ${
          rerun(edgesPath)
        }`,
      );
    }
    if (topicIds.has(s) || topicIds.has(p)) {
      topicEdges++;
      topicLinked.add(s).add(p);
      if (!topicIds.has(s)) {
        const ts = topicsOf.get(s) ?? [];
        if (!ts.includes(p)) ts.push(p);
        topicsOf.set(s, ts);
      }
      return;
    }
    const arr = prereqs.get(s) ?? [];
    if (!arr.includes(p)) arr.push(p);
    prereqs.set(s, arr);
  });
  const finalRejected: string[][] = [];
  // NOTE: A row that another row names as `parent` stays, as a spine row
  // does: a Learning Commons sub-standard hangs under the row of its parent
  // code (stage dedupe), which may be of class area or other, or an orphan.
  // Alternative: the child drops its parent. Then a standard leaves the tree
  // because its parent's class changed.
  const parents = new Set(skills.map((s) => s.parent).filter(Boolean));
  const nodes = skills.filter((s) => {
    if (!topicIds.has(s.id) || spineRow(s) || parents.has(s.id)) return true;
    for (const r of s.refs) {
      finalRejected.push([r, `class-${classOf.get(s.id)}`]);
    }
    return false;
  });
  console.log(
    `[finalize] ${
      skills.length - nodes.length
    } skills of class area or other become topics; ${topicEdges} edges through them drop; ${unclassified.length} skills have no class${
      firstIds ? ` (${firstIds})` : ""
    }`,
  );

  // REVIEW: Chain lift. In prereq order, an unanchored skill sits at least one
  // band above each prereq, and below each anchored skill that depends on it
  // through a chain. A long chain then carries a skill past grade 12 with no
  // anchor there: algebra (8) → linear algebra → regression → neural networks
  // (12+). Alternative: college-level anchors (you, 11 Nov: no). Risk: one
  // wrong edge lifts each skill above it, so status bounds the lifts. A tight
  // ceiling can leave a prereq in its dependent's band: an anchor outranks the
  // lift, and status allows equal bands.
  const order = topoOrder(
    nodes.map((s) => ({ id: s.id, prereqs: prereqs.get(s.id) ?? [] })),
  );
  if (order.length !== nodes.length) {
    throw new Error(
      `${edgesPath}: expected a DAG over ${nodes.length} skills, received a cycle through ${
        nodes.length - order.length
      } of them. ${rerun(edgesPath)}`,
    );
  }
  const bandOf = (id: string) => {
    const d = dm.get(id);
    if (d === undefined) {
      throw new Error(
        `${DIFFICULTY.path}: expected a row for skill "${id}", received none. ${
          rerun(DIFFICULTY.path)
        }`,
      );
    }
    return d;
  };
  const dependents = new Map<string, string[]>();
  for (const [s, ps] of prereqs) {
    for (const p of ps) dependents.set(p, [...dependents.get(p) ?? [], s]);
  }
  // The highest band each skill may take: one below its lowest anchored
  // dependent through any chain, and never below its own band.
  const ceiling = new Map<string, number>();
  for (const id of order.toReversed()) {
    const d = bandOf(id);
    let c = d.anchored ? d.band : 20;
    if (!d.anchored) {
      for (const x of dependents.get(id) ?? []) {
        c = Math.min(c, ceiling.get(x)! - 1);
      }
    }
    ceiling.set(id, Math.max(c, d.band));
  }
  // REVIEW: An edge the lift cannot order drops: its prereq ends above the
  // dependent's ceiling or cap. Seeds stay. Each drop counts in status. The
  // transitive reduction ran before this step, so a dropped edge also loses
  // each edge its path implied. Alternative: keep the edge inverted; one
  // inverted edge puts every skill above it below a transitive prereq.
  const seedKeys = new Set(readSeeds().map((e) => `${e.dep}\t${e.pre}`));
  const diff = new Map<string, number>();
  let unfit = 0;
  for (const id of order) {
    const d = bandOf(id);
    const top = d.anchored
      ? d.band
      : Math.min(ceiling.get(id)!, d.band + LIFT_CAP);
    const kept: string[] = [];
    for (const p of prereqs.get(id) ?? []) {
      if (diff.get(p)! <= top || seedKeys.has(`${id}\t${p}`)) kept.push(p);
      else unfit++;
    }
    if (kept.length) prereqs.set(id, kept);
    else prereqs.delete(id);
    let b = d.band;
    for (const p of kept) b = Math.max(b, diff.get(p)! + 1);
    diff.set(id, Math.min(b, top));
  }
  console.log(`[finalize] chain lift dropped ${unfit} edges it cannot order`);

  const STOP = new Set([...STOPWORDS, "these", "those"]);
  const sigTokens = (id: string) =>
    new Set(id.split("-").filter((t) => t.length >= 4 && !STOP.has(t)));

  // Cruft drop
  const aliasCanonicals = new Set(
    readTable(ALIASES).map((r) => r.canonical_id),
  );
  const childCount = new Map<string, number>();
  for (const [, p] of prereqs) {
    for (const pid of p) childCount.set(pid, (childCount.get(pid) ?? 0) + 1);
  }
  const isOrphanLeaf = (id: string) =>
    (prereqs.get(id) || []).length === 0 &&
    (childCount.get(id) ?? 0) === 0 && !topicLinked.has(id);
  const isCruft = (
    s: Parameters<typeof spineRow>[0] & {
      id: string;
      parent: string;
      title: string;
      description: string;
      topics: string;
    },
  ) => {
    // A row with a parent hangs in the tree, so it is no orphan.
    if (
      aliasCanonicals.has(s.id) || spineRow(s) || s.parent || parents.has(s.id)
    ) return false;
    const desc = (s.description || "").trim();
    const topics = (s.topics || "").split(",").filter(Boolean);
    if (!desc && !topics.length) return true;
    // Empty description AND only 1 topic: not enough signal for a skill node.
    if (!desc && topics.length < 2) return true;
    if (s.id.split("-").length >= 5 && desc.length < 60) return true;
    if (/^review-records|^prepare-inserts|^seal-containers/.test(s.id)) {
      return true;
    }
    return false;
  };

  // A period after a single capital or a common abbreviation ends no
  // sentence: "U.S.", "Robert E.", "e.g.", "vs.".
  const ABBREV = /(\b[A-Z]|\b(etc|vs|e\.g|i\.e|Dr|St|Mr|Mrs|Ms|No))$/;
  const deriveDisplay = (title: string, tags: string): string => {
    if (title.length <= 80) return title;
    for (const t of tags.split(",")) {
      if (t.startsWith("code:")) {
        const code = t.slice(5).trim();
        if (code.length <= 80 && /\p{L}/u.test(code)) return code;
      }
    }
    const head = title.slice(0, 80);
    const lastDot = Math.max(
      -1,
      ...[...head.matchAll(/[.?!] /g)].filter((m) =>
        m[0][0] !== "." || !ABBREV.test(head.slice(0, m.index))
      ).map((m) => m.index),
    );
    if (lastDot > 30) return head.slice(0, lastDot + 1).trim();
    const trim = title.slice(0, 79);
    const lastSpace = trim.lastIndexOf(" ");
    return (lastSpace > 30 ? trim.slice(0, lastSpace) : trim).trim() + "…";
  };

  // Load LCSH + DBpedia ancestor chains
  const lcshTree = readTree(`${BUILD}/1j_lcsh_tree.tsv`);
  for (const [slug, anc] of readTree(`${BUILD}/1k_dbpedia_tree.tsv`)) {
    const existing = lcshTree.get(slug);
    lcshTree.set(slug, existing ? [...new Set([...existing, ...anc])] : anc);
  }
  console.log(
    `[finalize] loaded ${lcshTree.size} LCSH/DBpedia ancestor chains`,
  );

  type Row = {
    id: string;
    title: string;
    display: string;
    desc: string;
    d: number;
    ps: string;
    occ: string;
    topics: string[];
    gStart: string;
    gEnd: string;
    sources: string;
    parent: string;
    spineTopics: string[];
    refs: string[];
    group: boolean;
  };
  const pending: Row[] = [];
  let cruft = 0;
  const TOPIC_CAP = 5;
  for (const s of nodes) {
    if (isOrphanLeaf(s.id) && isCruft(s)) {
      for (const r of s.refs) finalRejected.push([r, "orphan-cruft"]);
      cruft++;
      continue;
    }
    const d = diff.get(s.id)!;
    const ps = (prereqs.get(s.id) ?? []).join(",");
    const existing = s.topics.split(",").filter(Boolean);
    const skillTokens = sigTokens(s.id);
    for (const tok of sigTokens(s.title.toLowerCase().replace(/\s+/g, "-"))) {
      skillTokens.add(tok);
    }
    for (
      const tok of sigTokens(
        (s.description || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ")
          .replace(/\s+/g, "-"),
      )
    ) skillTokens.add(tok);
    for (const t of s.occupations.split(",").filter(Boolean)) {
      for (const tok of sigTokens(t)) {
        skillTokens.add(tok);
      }
    }
    const filtered = existing.filter((t) =>
      t !== s.id && !isJunkTopic(t) &&
      sigTokens(t).size > 0
    );
    // LCSH/DBpedia ancestor enrichment
    const lcshTopics: string[] = [];
    for (const cand of [s.id, slugify(s.title), ...filtered]) {
      const anc = lcshTree.get(cand);
      if (!anc) continue;
      for (const a of anc) {
        if (lcshTopics.includes(a) || a === s.id || isJunkTopic(a)) continue;
        if (![...sigTokens(a)].some((tok) => skillTokens.has(tok))) continue;
        lcshTopics.push(a);
        if (lcshTopics.length >= 3) break;
      }
      if (lcshTopics.length >= 3) break;
    }
    const topics = [...new Set([...filtered, ...lcshTopics])].slice(
      0,
      TOPIC_CAP,
    );
    const gradeMap: Record<string, number> = { "PK": -1, "K": 0 };
    const grades: number[] = [];
    for (const tag of s.tags.split(",")) {
      if (!tag.startsWith("grade:")) continue;
      const v = tag.slice(6).toUpperCase();
      const n = gradeMap[v] ?? (/^\d+$/.test(v) ? Number(v) : NaN);
      if (!Number.isNaN(n)) grades.push(n);
    }
    pending.push({
      id: s.id,
      title: s.title,
      display: deriveDisplay(s.title, s.tags),
      desc: s.description,
      d,
      ps,
      occ: s.occupations,
      topics,
      gStart: grades.length ? Math.min(...grades).toString() : "",
      gEnd: grades.length ? Math.max(...grades).toString() : "",
      sources: s.sources,
      parent: s.parent,
      spineTopics: s.spine_topics,
      refs: s.refs,
      group: s.tags.split(",").includes(ESCO_GROUP),
    });
  }

  // Topic frequency cap
  const topicFreq = new Map<string, number>();
  for (const r of pending) {
    for (const t of r.topics) topicFreq.set(t, (topicFreq.get(t) ?? 0) + 1);
  }
  const MAX_FREQ = Math.max(1200, Math.floor(pending.length * 0.013));
  const whitelist = new Set([
    "mathematics",
    "science",
    "biology",
    "chemistry",
    "physics",
    "engineering",
    "technology",
    "economics",
    "history",
    "literature",
    "philosophy",
    "medicine",
    "law",
    "education",
    "problem-solving",
    "critical-thinking",
    "communication",
    "management",
    "leadership",
    "computer-science",
    "software-engineering",
    "data-analysis",
    "statistics",
    "research",
    "information-skills",
    "management-skills",
    "nondestructive-testing",
    "mathematical-optimization",
    "handling-and-moving",
    "personnel-management",
    "working-with-machinery-and-specialised-equipment",
  ]);
  const blocklist = new Set([
    "photomechanical-processes",
    "flying-machines",
    "rome-officials-and-employees",
    "traffic-regulations",
    "units-of-measurement",
    "professional-employees",
    "employees",
    "persons",
    "specialists",
    "scientists",
    "workers",
    "people",
    "occupations",
    "officials",
    "personnel",
    "staff",
    "professionals",
    "practitioners",
    "technicians",
    "operators",
    "judaism-customs-and-practices",
    "descriptive-cataloging",
    "ibm-computers",
    "wikiproject-countries-projects",
    "wikiproject-africa-projects",
    "computer-input-output-equipment",
    "history-of-technology",
    "personality-tests",
    "diagnostic-equipment-industry",
    "industrial-equipment-industry",
    "portable-computers",
    "telecommunication-equipment-industry",
    "law-interpretation-and-construction",
  ]);
  // A topic with 2-3 members forms no useful cluster.
  const TOPIC_MIN_FREQ = 4;
  for (const r of pending) {
    r.topics = r.topics.filter((t) => {
      const f = topicFreq.get(t) ?? 0;
      if (f < TOPIC_MIN_FREQ) return false;
      if (blocklist.has(t)) return false;
      if (f > MAX_FREQ && !whitelist.has(t)) return false;
      return true;
    });
    // NOTE: A topic from a dropped area or other skill skips TOPIC_CAP and the
    // frequency filter: it replaces a prereq edge, which no cap limited.
    // Alternative: filter it as a tagged topic. Most area skills have under 4
    // dependents, so most would vanish without a trace.
    r.topics = [
      ...new Set([
        ...(topicsOf.get(r.id) ?? []),
        ...r.topics,
      ]),
    ];
  }

  // Stage dedupe assigned `parent` and the spine topics; each names an ESCO
  // or O*NET element row or a parent row, which stays.
  const kept = new Set(pending.map((r) => r.id));
  for (const r of pending) {
    const gone = [r.parent, ...r.spineTopics].find((x) => x && !kept.has(x));
    if (gone !== undefined) {
      throw new Error(
        `${TAGGED_DEDUPED.path}: expected the parent and spine topics of ${r.id} to stay rows, received "${gone}", which stage finalize dropped. Each names an ESCO or O*NET element row or a parent row, and finalize keeps those; the files come from different runs: ${
          rerun(TAGGED_DEDUPED.path)
        }`,
      );
    }
  }
  // NOTE: An ESCO group whose display title equals a child's takes the suffix
  // " (field)": "Physics (field)" holds the skill "Physics". Children go
  // first, so in a chain of three equal labels only the middle group takes
  // it. Alternative: collapse the chain into one row. It breaks the rule of
  // one row per ESCO concept (spineApart).
  {
    const byId = new Map(pending.map((r) => [r.id, r]));
    const depth = (r: Row) => {
      let d = 0;
      for (let p = r.parent; p; p = byId.get(p)!.parent) {
        if (++d > pending.length) {
          throw new Error(
            `finalize: expected a parent chain of at most ${pending.length} rows above ${r.id}, received a cycle. ${
              rerun(TAGGED_DEDUPED.path)
            }`,
          );
        }
      }
      return d;
    };
    const children = new Map<string, Row[]>();
    for (const r of pending) {
      if (r.parent) {
        children.set(r.parent, [...children.get(r.parent) ?? [], r]);
      }
    }
    const deepest = pending.map((r) => [depth(r), r] as const)
      .sort((a, b) => b[0] - a[0]);
    for (const [, r] of deepest) {
      if (
        r.group &&
        (children.get(r.id) ?? []).some((c) => c.display === r.display)
      ) r.display += " (field)";
    }
    const twins = pending.filter((r) =>
      r.parent && byId.get(r.parent)!.display === r.display
    );
    if (twins.length) {
      throw new Error(
        `finalize: expected each child row's display_title to differ from its parent's, received ${twins.length} children that repeat it, first ${
          twins.slice(0, 5).map((r) =>
            `${r.id} under ${r.parent} ("${r.display}")`
          )
            .join(", ")
        }. Only an ESCO group parent takes the " (field)" suffix; a parent of another kind holds a child with its own name, which the judge of stage onet or lightcast should have called "same".`,
      );
    }
  }
  // NOTE: A row that a Cert Atlas objective tags takes the slug of the exam
  // id as a topic ("comptia-a-plus-core-1"), past the topic filters, as a
  // badge of the exam. The id leads with the certifying body. Two ids with
  // one slug (google_cloud-x, google-cloud-x) name one exam, and share the
  // topic. Alternative: a `certatlas:<exam>` ref. A ref names one source item,
  // and the coverage and one-row conditions of stage status would count the
  // exam as one.
  const examOf = (ref: string) =>
    ref.startsWith("certatlas:")
      ? [slugify(ref.slice(10, ref.lastIndexOf("/")))]
      : [];
  const rows: string[][] = [];
  for (const r of pending) {
    const exams = r.refs.flatMap(examOf);
    const topics = [...new Set([...r.topics, ...r.spineTopics, ...exams])];
    // NOTE: A row credits each source it holds a ref of, so a merge or a
    // Lightcast tag ref never adds data without its licence credit (lightcast:
    // refs on 205 rows had none). Alternative: carry the merged sources only.
    // A ref that a later step adds then goes uncredited.
    const sources = [
      ...new Set([
        ...r.sources.split(","),
        ...r.refs.map((x) => x.slice(0, x.indexOf(":"))),
      ]),
    ].sort();
    if (topics.includes(r.id)) {
      throw new Error(
        `finalize: expected no topic of ${r.id} to be its own id, received ${
          topics.join(",")
        }. A topic source in stageFinalize (prereq.ts) skips the self filter; add it there.`,
      );
    }
    const clash = exams.find((e) => kept.has(e));
    if (clash !== undefined) {
      throw new Error(
        `${TAGGED_DEDUPED.path}: expected each Cert Atlas exam id to name no skill, received "${clash}", a topic of ${r.id} and a skill id. Rename the topic in stage finalize (examOf, prereq.ts).`,
      );
    }
    rows.push([
      r.id,
      r.title,
      r.display,
      r.desc,
      r.d.toString(),
      r.ps,
      r.occ,
      topics.join(","),
      r.gStart,
      r.gEnd,
      sources.join(","),
      r.parent,
      r.refs.join(","),
    ]);
  }
  if (!pending.length) {
    throw new Error(
      `finalize: expected at least one skill, received none after the cruft drop. skills.tsv is unchanged. Check isCruft against ${TAGGED_DEDUPED.path}.`,
    );
  }

  // A tag ref (stage certatlas) sits on several rows: it lands in the
  // rejections only when no kept row holds it, and once. Any other ref sits on
  // one row, and a second rejection of it stops the write.
  const tagRefs = readCertAtlasLinks().tags;
  const keptRefs = new Set(pending.flatMap((r) => r.refs));
  const once = new Set<string>();
  const rejectedOnce = finalRejected.filter(([ref]) => {
    if (!tagRefs.has(ref)) return true;
    if (keptRefs.has(ref) || once.has(ref)) return false;
    once.add(ref);
    return true;
  });
  // A held-out seed pair may come out reversed: the eval grades it. A training
  // seed pair may not.
  const reversed = pending.flatMap((r) =>
    r.ps
      ? r.ps.split(",").filter((p) => seedKeys.has(`${p}\t${r.id}`)).map((p) =>
        `${r.id} ← ${p}`
      )
      : []
  );
  if (reversed.length) {
    throw new Error(
      `finalize: expected no skills.tsv edge to reverse a training seed pair of ${SEEDS.path}, received ${reversed.length}, first ${
        reversed.slice(0, 5).join(", ")
      }. Stage postproc keeps each seed edge and orders the rest by it; check its seed and DAG steps (stagePostproc, prereq.ts), then ${
        rerun(EDGES.path)
      }.`,
    );
  }
  writeTables([[FINAL_REJECTED, rejectedOnce], [SKILLS_OUT, rows]]);
  const gz = new Deno.Command("gzip", { args: ["-kf", "skills.tsv"] })
    .outputSync();
  if (!gz.success) {
    throw new Error(
      `gzip -kf skills.tsv: expected exit 0, received ${gz.code}: ${
        new TextDecoder().decode(gz.stderr)
      }`,
    );
  }
  console.log(
    `[finalize] emitted ${rows.length} skills, ${
      [...prereqs.values()].reduce((s, a) => s + a.length, 0)
    } edges; ${cruft} orphan cruft skills drop`,
  );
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
        }. Re-download ESCO: deno run -A data/download.ts`,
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

// The rows that stage finalize keeps whatever their class: the spine.
// NOTE: An ESCO row of class area or other (each skill group, by
// construction) stays a row, so that the spine keeps every ESCO concept and
// its `parent` chain. Its edges drop and its id becomes a topic of each
// dependent, as for any area skill. Alternative: drop it as any area skill.
// Then the children of 640 groups and of each area skill lose their parent.
// NOTE: An O*NET element row stays too, as the ESCO rows do: it is a topic of
// the ESCO rows that stage onet links to it, a second hierarchy beside
// `parent`. Alternative: let it drop as any area skill. Its topic then names
// no row.
export const spineRow = (s: { tags: string; refs: string[] }) =>
  spineKind({ tags: s.tags.split(","), refs: s.refs }) !== "" ||
  onetElement(s.tags);

// NOTE: Each other broader concept that is no ancestor through `parent`
// becomes a topic of the row (extraOf), so every ESCO broader pair stays held.
// Alternative: a multi-parent column. It ends the forest that the forest
// condition and a tree UI need.
export function escoParents(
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
        `${ESCO_BROADER}: expected broader chains under 50 deep, received one through ${c}. The export has a broader cycle; fix it or re-download ESCO.`,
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

// ---------- expand and snap prompts ----------

const SNAP_K = 10;

const EXPAND_PROMPT =
  `You list the prerequisites of a skill, course, or occupation. Return the skills a learner MUST understand before learning it. Be strict — only genuinely foundational dependencies, not merely related or adjacent topics, and not its own subtopics. At most ${PREREQ_PICK_CAP}. Name each in 1-6 words, as a skill a curriculum teaches. Return an empty list when it is a primitive that needs no prior skill (e.g. counting, adding small numbers).`;

const EXPAND_SCHEMA = {
  type: "object",
  properties: { prereqs: { type: "array", items: { type: "string" } } },
  required: ["prereqs"],
  additionalProperties: false,
};

const TESTABLE_PROMPT =
  `Classify one item from a catalogue of skills. Judge the item as written, not what it could become.
- task: the item says what a learner does, and an assessor can watch or read the result and grade it pass or fail. "Test wind turbine blades", "Add two fractions", "Describe American expansion between 1776 and 1900", "Addition".
- knowledge: a concept, fact, rule, or method that a few exam questions can cover, or a software product, tool, or programming language. "Ohm's law", "Redox reactions", "Noun phrase", "Google Calendar", "Haskell".
- area: a field, industry, subject, course, unit, or a bundle of many skills, too broad for one section of an exam. "Mining engineering", "Hotel industry", "People management", "Computer systems".
- other: an attitude, a disposition, a statement about a teacher or a programme, or no skill at all. "Appreciate cultural diversity".`;

const TESTABLE_SCHEMA = {
  type: "object",
  properties: { class: { type: "string", enum: TESTABLE_CLASSES } },
  required: ["class"],
  additionalProperties: false,
};

const SNAP_PROMPT =
  `You match a skill name to a list of skills. Answer the number of the candidate that names the same skill: the same concept at the same scope. A broader, narrower, or merely related skill is not a match. Answer "none" when no candidate matches.`;

const SNAP_SCHEMA = {
  type: "object",
  properties: {
    match: {
      type: "string",
      enum: ["none", ...Array.from({ length: SNAP_K }, (_, i) => `${i + 1}`)],
    },
  },
  required: ["match"],
  additionalProperties: false,
};

// A snap reply's skill id, "none", or "" (rejected) for any other reply.
function snapClean(raw: string, j: { cands: string[] }): string {
  let match: unknown;
  try {
    match = (JSON.parse(raw) as { match?: unknown })?.match;
  } catch {
    return "";
  }
  if (match === "none") return "none";
  return typeof match === "string" && /^[1-9]\d?$/.test(match)
    ? j.cands[Number(match) - 1] ?? ""
    : "";
}

// The names of an expand reply, or null when a name is a sentence (over 8
// words) or has no slug. The schema fixes the shape.
// The cache joins names with "; " and reads "none" as no prereqs, so a ";"
// splits a name, and a name "none" is no name.
function parseExpand(raw: string): string[] | null {
  let reply: unknown;
  try {
    reply = JSON.parse(raw);
  } catch {
    return null;
  }
  const prereqs = (reply as { prereqs?: unknown })?.prereqs;
  if (!Array.isArray(prereqs) || prereqs.some((n) => typeof n !== "string")) {
    return null;
  }
  const names = [
    ...new Set(
      (prereqs as string[]).flatMap((n) => n.split(/[;\t\r\n]/))
        .map((n) => n.trim()).filter((n) => n && !/^none$/i.test(n)),
    ),
  ];
  if (names.some((n) => n.split(/\s+/).length > 8 || !slugify(n))) {
    return null;
  }
  return names.slice(0, PREREQ_PICK_CAP);
}
