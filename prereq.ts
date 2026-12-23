import {
  appendRows,
  areaByTag,
  BUILD,
  col,
  CONCEPT_PICKS,
  CONCEPTS,
  depths,
  DIFFICULTY,
  dot,
  EDGES,
  EMBED_DIM,
  embedBatch,
  ESCO_GROUP,
  escoRef,
  EXPAND,
  FINAL_REJECTED,
  gradeLabel,
  headForms,
  holdsHead,
  inWorkers,
  isJobSkill,
  isJunkTopic,
  type Ivf,
  ivfIndex,
  ivfTop,
  LC_SUBJECTS,
  loadAliasesCollapsed,
  loadTsvCache,
  normalize,
  normalizedEmbeddingsForSkills,
  onetElement,
  poolHash,
  PREREQ_POOLS,
  PREREQ_SAMPLE,
  PREREQS,
  prune,
  pushTop,
  readCsv,
  readSeeds,
  readTable,
  readTree,
  rerun,
  resolveConcept,
  resumableClaude,
  SEEDS,
  sha256Hex,
  sigTokens,
  skillIndex,
  SKILLS_OUT,
  slugify,
  SNAP,
  spineKind,
  STOPWORDS,
  stronglyConnected,
  SUBJECT,
  TAGGED_DEDUPED,
  tagGrades,
  TESTABLE,
  TESTABLE_CLASSES,
  topicClassIds,
  wordSet,
  writeStats,
  writeTable,
  writeTables,
  WRONG_EDGES,
} from "./lib.ts";
import { readFoundations } from "./sources.ts";
import type { Top } from "./lib.ts";

// ---------- stage prereq ----------

// Whether the official grades (grade:* tags) of a prereq start after its
// skill's. -2 is an unknown grade.
// NOTE: The only grade veto, for a candidate and for a named prereq alike. A
// seed keeps its order. Alternative: let a candidate start up to 2 grades
// later. 746 picks then ran to a later grade ("Recognizing numbers as tens"
// before "Place value"). A skill's band comes from its depth in the tree (stage
// finalize), so no band vetoes an edge. Alternative: the old bands. They encode
// where schools teach a skill, and barred linear-algebra (band 8) from nothing
// but school order.
const gradeGap = (depStart: number, preStart: number) =>
  depStart !== -2 && preStart !== -2 && preStart > depStart;

// Whether an edge may join two rows: both are job skills or both school skills
// (isJobSkill), and two standards share a subject. Core concepts and expert
// seeds are exempt.
// NOTE: A standard needs standards of its own subject only. Alternative: let
// the picks cross subjects. Some are true ("Drawing scaled graphs of data"
// under a science standard), but one link from mathematics to reading brings
// most of the reading standards into every path above it.
const kindOf = (r: { refs: string[]; tags: string }) => ({
  job: isJobSkill(r),
  subjects: LC_SUBJECTS.flatMap(([, t]) =>
    r.tags.split(",").includes(t) ? [t] : []
  ),
});
type Kind = ReturnType<typeof kindOf>;
const sameKind = (a: Kind, b: Kind) =>
  a.job === b.job &&
  (!a.subjects.length || !b.subjects.length ||
    a.subjects.some((x) => b.subjects.includes(x)));

// NOTE: The raw score (kNN over grade anchors, stage difficulty)
// breaks ties for heuristics that need an order (the cycle breaker's rank, the
// hub caps' nearness, and the onet:tech gap) and gates the
// ancestor slots of a candidate pool (ancestorMin). No
// band or raw score vetoes a content edge; stage finalize sets each band from
// tree depth. Alternative: bands from the raw score, as before. They encode
// where schools teach a skill, not what it needs.
function readDifficulty(): (id: string) => number {
  const raw = new Map(
    readTable(DIFFICULTY).map((r) => [r.id, r.difficulty_raw]),
  );
  return (id) => {
    const d = raw.get(id);
    if (d === undefined) {
      throw new Error(
        `${DIFFICULTY.path}: expected a row for "${id}", received none. ${
          rerun(DIFFICULTY.path)
        }`,
      );
    }
    return d;
  };
}

// The first official grade of a skill, or -2 for none.
const gradeStart = (tags: string) => {
  const gs = tagGrades(tags);
  return gs.length ? Math.min(...gs) : -2;
};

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

// Skills that pass the within-topic shared-token guard from any topic.
// The postproc cross-domain filter has its own list, FOUNDATION.
const FOUNDATION_IDS = new Set([
  "mathematics",
  "writing",
  "critical-thinking",
  "communication",
  "algebra",
  "geometry",
  "statistics",
]);

// REVIEW: An inverted-file index bounds the cosine top of a pool over
// IVF_EXACT_MAX skills, and of the full scan: a query scans the members of its
// IVF_PROBE nearest lists. On 938 of 93,795 skills it cut the cosine top from
// 9.4 s to 1.3 s; mean pool Jaccard vs exact 0.966, 826 pools identical. The
// index builds in 55 s. Alternative: HNSW (hnswlib-node), a native npm addon
// and a new dependency; or exact scans, which grow with skills squared.
const IVF_EXACT_MAX = 4000;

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
  const diffOf = readDifficulty();
  const skills = pickRows().map((s) => ({
    ...s,
    gradeStart: gradeStart(s.tags),
  }));
  const raw = Float32Array.from(skills, (s) => diffOf(s.id));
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
  // NOTE: A skill of class "area" or "other" is neither a candidate nor a
  // dependent: stage finalize drops each edge to it, so a pick of it buys no
  // edge. A skill with no class stays in, as
  // in finalize. Its cached rows stay in PREREQS: finalize makes an area
  // prereq a topic of its dependent. Alternative: prompt it as a dependent. It pays
  // for picks of rows that no other skill needs; the ones cached before this
  // rule still give it a path.
  const topicClass = topicClassIds(skills);
  // NOTE: Claude Haiku 5.5 picks the prereqs. Alternative: Cloudflare
  // clef-flash, one yes/no question per candidate, free up to 10k neurons a
  // day. On the pools of 206 skills that gold, Junyi, and held-out pairs name,
  // Haiku is right on 20 of 22 graded picks, and clef-flash on 20 of 26 at its
  // best cutoff with the same recall (0.7).
  const K = 15;
  // NOTE: After the K topic-gated slots, each pool takes the COS_K nearest
  // skills by plain cosine (IVF), any topic, under candOk. The slots reach
  // held-out and gold pairs whose ends share no topic, and they cost longer
  // prompts and a slower search. Alternative: 10 slots. A smaller pool reaches
  // fewer pairs. Alternative: 30 slots. A larger pool costs more tokens per
  // prompt. Remeasure the reach of each with the pools of the next paid run.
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
  const isFoundation = skills.map((s) => FOUNDATION_IDS.has(s.id));
  const isTopic = skills.map((s) => topicClass.has(s.id));
  const kinds = skills.map(kindOf);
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
  const slugLangs = skills.map((s) => langTokenOf(s.id));
  const isStudyMeta = skills.map((s) => STUDY_SKILL_RE.test(s.id));
  const topQuintileRaw = (() => {
    const sorted = [...raw].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.8)] ?? Infinity;
  })();

  const candOk = (i: number, j: number): boolean => {
    if (i === j) return false;
    if (isTopic[j] || !sameKind(kinds[i], kinds[j])) return false;
    if (isStudyMeta[j] && !isStudyMeta[i]) return false;
    const lj = slugLangs[j];
    if (lj && slugLangs[i] && lj !== slugLangs[i]) return false;
    if (gradeGap(skills[i].gradeStart, skills[j].gradeStart)) return false;
    return true;
  };

  const out: [number, number[]][] = [];
  // Seconds per part, summed over skills.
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

    // Within-topic shared-token guard: a candidate must share ≥1 topic token,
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
      // A skill of several sources with a sparse pool skips the full scan, so
      // Claude can say "none".
      cands = [...pool];
    } else {
      cands = null;
      fullScans++;
    }
    lap("full_scan");

    // Ancestor candidates — foundations within same topic (or expanded for advanced skills)
    const ancestorSet = new Set<number>();
    // Top-quintile skills get a relaxed ancestor gap (0.1 vs 2)
    const ancestorMin = raw[i] >= topQuintileRaw ? 0.1 : 2;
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
    lap("ancestor");

    const sOff = i * EMBED_DIM;
    const top: Top = [], globalTop: Top = [];
    const inTopicSlots = K - ancestorSet.size - GLOBAL_K;
    const consider = (j: number) => {
      if (ancestorSet.has(j)) return;
      pushTop(top, inTopicSlots, j, dot(vecs, sOff, vecs, j * EMBED_DIM));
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
      const occShared = occsOf[j].some((o) => myOccs.has(o));
      if (!occShared && topicsSharingTok(j) < 2) continue;
      pushTop(globalTop, GLOBAL_K, j, dot(vecs, sOff, vecs, j * EMBED_DIM));
    }
    globalTop.sort((a, b) => b.score - a.score);
    lap("cross_topic");

    // Of two candidates at cosine 0.97 or more, the higher score stays, so
    // copies of one standard do not fill the slots. An ancestor scores 0.
    const allPicks: Top = [
      ...[...ancestorSet].map((idx) => ({ idx, score: 0 })),
      ...top,
      ...globalTop,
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
          if (allPicks[a].score >= allPicks[b].score) dropped.add(b);
          else {
            dropped.add(a);
            break;
          }
        }
      }
    }
    const idxs = allPicks.filter((_, k) => !dropped.has(k)).map((p) => p.idx);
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
  `You identify true prerequisites for a skill. Given a skill and a numbered list of candidate prerequisites, return the numbers of candidates that MUST be understood first before learning the skill. Be strict — only include genuinely foundational dependencies, not merely related or adjacent topics. A candidate that needs this skill, or is a harder form of it, is not a prerequisite. Return ONLY a comma-separated list of numbers (e.g. "2,5,9") or the word "none". No explanation.`;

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

// Asks Claude which core concepts (CONCEPTS) each job skill needs.
// NOTE: Claude names the step of the work before the concept, answers with the
// concept's name, and marks it "always" or "sometimes"; only "always" makes a
// link. Alternative: numbers from the list. Claude lost its place in a list of
// 190 and gave "What plants need to grow" to "Heat metals". Alternative: keep
// "sometimes" too. It fills all three slots with skills that only some of the
// workers need.
const CONCEPT_CAP = 3;
const CONCEPT_PROMPT =
  `Which core concepts must the learner know before starting? For each one, first write the step of this work that uses it, in at most 10 words, then the concept, copied exactly from the list, then whether everyone who does this skill needs it: "always", or "sometimes" when only some jobs or some workers do. Include a concept only when that step cannot be done without it. Leave out a concept that only shares a theme with the skill, that is useful in most jobs, or that another concept you give already builds on. Give at most ${CONCEPT_CAP}, the most needed first. An empty list is a normal answer: many manual, social, and organizational skills need none.`;
export const conceptPrompt = (
  concepts: { concept: string }[],
  s: { title: string; description: string },
) =>
  `Core concepts:\n${
    concepts.map((c) => `- ${c.concept}`).join("\n")
  }\n\nA learner wants to learn this job skill.\nSkill: ${s.title}\nDescription: ${
    s.description.slice(0, 300)
  }\n\n${CONCEPT_PROMPT}`;
export const conceptHash = async (prompt: string) =>
  (await sha256Hex(prompt)).slice(0, 8);
async function askConcepts(
  skills: ReturnType<typeof readTable<typeof TAGGED_DEDUPED.columns>>,
) {
  const concepts = readTable(CONCEPTS);
  const held = new Set(skills.flatMap((s) => s.refs));
  const gone = concepts.filter((c) => !held.has(c.ref));
  if (gone.length) {
    throw new Error(
      `${CONCEPTS.path}: expected each ref on a row of ${TAGGED_DEDUPED.path}, received ${gone.length} on none, first ${
        gone.slice(0, 3).map((c) => `"${c.concept}" ${c.ref}`).join(", ")
      }. Give the concept the ref of a row that teaches it.`,
    );
  }
  const refOf = new Map(concepts.map((c) => [c.concept, c.ref]));
  const topic = topicClassIds(skills);
  const jobs = await Promise.all(
    skills.filter((s) => !topic.has(s.id) && isJobSkill(s)).map(async (s) => {
      const prompt = conceptPrompt(concepts, s);
      return {
        id: s.id,
        prompt,
        own: new Set(s.refs),
        hash: await conceptHash(prompt),
      };
    }),
  );
  const hashOf = new Map(jobs.map((j) => [j.id, j.hash]));
  prune(
    CONCEPT_PICKS,
    (id, v) => v.slice(0, 8) === hashOf.get(id),
    "a changed prompt",
  );
  await resumableClaude(
    "prereq:concepts",
    CONCEPT_PICKS.path,
    jobs,
    (j) => j.prompt,
    {
      numPredict: 250,
      schema: {
        type: "object",
        properties: {
          needs: {
            type: "array",
            items: {
              type: "object",
              properties: {
                step: { type: "string" },
                concept: { type: "string" },
                needed: { type: "string", enum: ["always", "sometimes"] },
              },
              required: ["step", "concept", "needed"],
              additionalProperties: false,
            },
          },
        },
        required: ["needs"],
        additionalProperties: false,
      },
      // A name outside the list is no concept; a reply with only such names
      // fails, so the prompt goes out again.
      parse: (raw, j) => {
        const { needs } = JSON.parse(raw) as {
          needs: { concept: string; needed: string }[];
        };
        const always = needs.filter((n) => n.needed === "always");
        const refs = [
          ...new Set(always.flatMap((n) => refOf.get(n.concept.trim()) ?? [])),
        ];
        if (always.length && !refs.length) return "";
        const other = refs.filter((r) => !j.own.has(r)).slice(0, CONCEPT_CAP);
        return `${j.hash} ${other.join(",") || "none"}`;
      },
    },
  );
}

async function askClasses(
  skills: ReturnType<typeof readTable<typeof TAGGED_DEDUPED.columns>>,
) {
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
    // An ESCO skill group and a subject are areas without a prompt.
    skills.filter((s) => !areaByTag(s.tags)),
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
  await askConcepts(skills);
}

// The rows of stage prereq.
// NOTE: A subject with a row of its own ("Calculus") stays out. It is never a
// candidate or a dependent, but the search (ivfIndex) starts from every n-th
// row, so five new rows changed the pools of 9,370 skills, and each changed
// pool is a paid prompt. Alternative: search the rows that can be candidates
// alone. It is cleaner, and it changes every pool once.
const pickRows = () =>
  readTable(TAGGED_DEDUPED).filter((s) =>
    s.refs.length > 0 || !s.tags.split(",").includes(SUBJECT)
  );

export async function stagePrereq() {
  const skills = pickRows();
  // A cache row is stale when it names an id outside this build (a rename or
  // a merge).
  const dOf = new Set(skills.map((s) => s.id));
  prune(
    PREREQS,
    (s, ps) =>
      dOf.has(s) && (ps === "none" || ps.split(",").every((p) => dOf.has(p))),
    "a gone id",
  );
  prune(EXPAND, (s) => dOf.has(s), "a gone id");
  prune(TESTABLE, (s) => dOf.has(s), "a gone id");
  // The prompt lists concept names, not refs, so a concept that moves to
  // another row changes no prompt hash: a row with its old ref asks again.
  const core = new Set(["none", ...readTable(CONCEPTS).map((c) => c.ref)]);
  prune(
    CONCEPT_PICKS,
    (s, v) => dOf.has(s) && v.slice(9).split(",").every((ref) => core.has(ref)),
    "a gone id, or a ref that data/_concepts.tsv no longer lists",
  );
  // SKIP_LLM=1 reuses the caches, less stale rows: a regression build needs no
  // generator. It still compares the candidate pools below, so that stage
  // status shows the picks that a paid run asks again.
  const skip = Deno.env.get("SKIP_LLM") === "1";
  if (skip) console.log("[prereq] SKIP_LLM=1: using existing caches only");
  else await askClasses(skills);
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
  // again, and the gone-id prune above still checks its picks.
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
  // pool. It keeps the other rows, and drops the pool hash of each stale one, so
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
  if (skip) {
    writeTable(PREREQ_POOLS, pools.filter(([s, h]) => asked.get(s) === h));
    return;
  }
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
      ? pools.filter(([s, h]) => sample.has(s) || asked.get(s) === h)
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
    PREREQS.path,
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

// Matches each named prereq to a skill: Claude's expand names. An exact match needs no prompt; else Claude
// picks from the name's SNAP_K nearest skills.
// REVIEW: Every inexact name gets a prompt. Alternative: take the nearest
// skill above a cosine gate without one. Over 21,634 cached answers, 0.5% of
// names reach 0.90, and there Claude chose the nearest skill only 51% of the
// time.
export async function stageSnap() {
  const skills = readTable(TAGGED_DEDUPED);
  const ids = new Set(skills.map((s) => s.id));
  // A merge in stage dedupe renames a match; postproc follows the alias.
  const alias = loadAliasesCollapsed();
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
    (_, m) => {
      const id = alias.get(m) ?? m;
      return m === "none" || (ids.has(id) && !topic.has(id));
    },
    "a gone id, or a match of class area or other",
  );
  if (Deno.env.get("SKIP_LLM") === "1") {
    console.log("[snap] SKIP_LLM=1: using existing caches only");
    return;
  }
  const named = [...loadTsvCache(EXPAND.path)].flatMap(([dep, names]) =>
    names === "none" || !ids.has(dep)
      ? []
      : names.split("; ").map((name) => ({ dep, name }))
  );
  const idx = skillIndex(
    skills.filter((s) => !topic.has(s.id)),
    alias,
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
  // The index takes most of a minute, so a run with nothing to ask skips it.
  const vecs = normalizedEmbeddingsForSkills(
    ask.length ? skills.map((s) => s.id) : [],
  );
  const ivf = ivfIndex(vecs, vecs.length / EMBED_DIM);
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
    (j) => {
      const dep = byId.get(j.dep)!;
      const dg = gradeLabel(dep.tags);
      return `${SNAP_PROMPT}\n\nSkill: ${j.name} (a prerequisite of ${dep.title}${
        dg ? `, ${dg}` : ""
      })\n\nCandidates:\n${
        j.cands.map((id, i) => {
          const c = byId.get(id)!;
          const g = gradeLabel(c.tags);
          return `${i + 1}. ${c.title}${g ? ` (${g})` : ""}${
            c.description ? ` — ${c.description.slice(0, 100)}` : ""
          }`;
        }).join("\n")
      }`;
    },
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

// NOTE: A skill with no pick, no named prereq, and no link stays a root.
// Alternative: link it to the skill whose whole id is one word of its own id.
// It costs 40 lines and links under 1% of such skills.
export function stagePostproc() {
  const tagged = readTable(TAGGED_DEDUPED);
  const skill = new Map(
    tagged.map((s) => [s.id, {
      title: s.title,
      tags: s.tags,
      topics: new Set(s.topics.split(",").filter(Boolean)),
    }]),
  );
  const diffOf = readDifficulty();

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
  // A rejected snap reply stays unanswered, as a rejected prereq reply does.
  // More than that means stage prereq did not finish.
  // NOTE: Under SKIP_LLM=1 an unsnapped name links to nothing, and
  // 6_stats.json stores the count: the status condition "Under 5% of named prereqs are unsnapped." goes red. The prune
  // drops each snap row whose match left the build, and only a paid snap asks
  // again. Alternative: the hard stop of a paid run. It blocks every free
  // rebuild after an id rename (a slug that no longer collides loses its
  // suffix), so no regression build runs until a paid snap.
  if (Deno.env.get("SKIP_LLM") === "1") {
    console.log(
      `[postproc] SKIP_LLM=1: ${unsnapped} of ${names} names have no snap answer and link to nothing. A paid run asks them: sh chain.sh prereq`,
    );
  } else if (unsnapped > names * 0.05) {
    throw new Error(
      `${SNAP.path}: expected an answer for at least 95% of the ${names} names in ${EXPAND.path}, received none for ${unsnapped}. ${
        rerun(SNAP.path)
      }`,
    );
  }
  writeStats(6, { names, unsnapped });
  // Each edge's first origin; a seed overwrites it at seed ingestion.
  const origin = new Map<string, string>();
  for (const [s, p] of raw) origin.set(`${s}\t${p}`, "pick");
  for (const k of named) {
    if (origin.has(k)) continue;
    origin.set(k, "snap");
    raw.push(k.split("\t") as [string, string]);
  }
  {
    const wrong = new Set(
      readTable(WRONG_EDGES).map((e) =>
        `${alias.get(e.skill) ?? e.skill}\t${alias.get(e.prereq) ?? e.prereq}`
      ),
    );
    const before = raw.length;
    raw = raw.filter(([s, p]) => !wrong.has(`${s}\t${p}`));
    console.log(
      `[postproc] dropped ${
        before - raw.length
      } edges of the ${wrong.size} in ${WRONG_EDGES.path}`,
    );
  }
  {
    const kind = new Map(tagged.map((r) => [r.id, kindOf(r)]));
    const before = raw.length;
    raw = raw.filter(([s, p]) => sameKind(kind.get(s)!, kind.get(p)!));
    console.log(
      `[postproc] dropped ${
        before - raw.length
      } edges between a job and a school skill, or between two school subjects`,
    );
  }
  console.log(
    `[postproc] raw edges: ${raw.length} (${named.size} named, ${unsnapped} of ${names} names unsnapped)`,
  );

  // Candidate generation drops a cross-language pair; a named prereq skips it.
  const beforeLang = raw.length;
  raw = raw.filter(([s, p]) => {
    const ls = langTokenOf(s), lp = langTokenOf(p);
    return !ls || !lp || ls === lp;
  });
  console.log(
    `[postproc] dropped ${beforeLang - raw.length} cross-language edges`,
  );
  const startOf = (id: string) => gradeStart(skill.get(id)!.tags);
  // An edge drops when its prereq starts in a later official grade than its
  // skill (gradeGap). A seed joins below and keeps its order.
  const beforeGap = raw.length;
  raw = raw.filter(([s, p]) => !gradeGap(startOf(s), startOf(p)));
  console.log(
    `[postproc] dropped ${
      beforeGap - raw.length
    } edges whose prereq starts in a later grade than its skill`,
  );
  // NOTE: A pair picked both ways gives no order: both edges drop, as a seed
  // pair that one source names both ways does (contested-order). Alternative:
  // keep one direction by rank, through the cycle breaker. Off the seed
  // order, rank is the raw difficulty score, so the kept direction rests on
  // embedding neighbours, not on any source, and a wrong edge reaches
  // skills.tsv as if Claude had picked it once.
  {
    const picked = new Set(
      raw.filter(([s, p]) => origin.get(`${s}\t${p}`) === "pick").map((
        [s, p],
      ) => `${s}\t${p}`),
    );
    const before = raw.length;
    raw = raw.filter(([s, p]) =>
      !picked.has(`${s}\t${p}`) ||
      !picked.has(`${p}\t${s}`)
    );
    console.log(
      `[postproc] dropped ${
        before - raw.length
      } picks of pairs picked both ways`,
    );
  }

  // NOTE: A short skill (1-2 words) keeps a long prereq. Alternative: drop
  // each such edge as a sub-concept picked as a prereq. That filter cut
  // 35,125 final edges of 20,286 skills. In a hand-read sample of 60, about
  // 50 are right (`calipers` ← measure length with standard tools,
  // `travel-insurance` ← how insurance protects a person) and 2 are the
  // sub-concept it aimed at (`define-bacteria` ← compare prokaryotic and
  // eukaryotic cells).
  // Filter 0b: hypernym
  const beforeHyp = raw.length;
  raw = raw.filter(([s, p]) => {
    const pT = sigTokens(p);
    if (pT.size < 2) return true;
    const sT = sigTokens(s);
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
    const sRaw = diffOf(s);
    const kept = prereqs.filter((p) => {
      const psk = skill.get(p);
      if (!psk) return true;
      const pIsTech = psk.tags.includes("onet:tech");
      if (!pIsTech) return true;
      if (sIsTech) return sRaw - diffOf(p) >= 2.0;
      if (ssk?.topics.has(p)) return true;
      return false;
    });
    droppedTech += prereqs.length - kept.length;
    for (const p of kept) techFiltered.push([s, p]);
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
    const pRaw = diffOf(prereqId);
    edges.sort((a, b) =>
      Math.abs(diffOf(a[0]) - pRaw) -
      Math.abs(diffOf(b[0]) - pRaw)
    );
    if (pIsTech) {
      for (let i = 0; i < edges.length; i++) {
        const [s, p] = edges[i];
        if (i < TECH_HUB_CAP) keep.add(`${s}\t${p}`);
        else droppedHub++;
      }
      continue;
    }
    const perTopic = new Map<string, number>();
    let kept = 0;
    for (const [s, p] of edges) {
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
    const gap = (x: string) => Math.abs(diffOf(s) - diffOf(x));
    if (q === undefined || gap(p) < gap(q)) lastOf.set(s, p);
  }
  for (const [s, p] of lastOf) keep.add(`${s}\t${p}`);
  let final: [string, string][] = raw.filter((e) =>
    keep.has(`${e[0]}\t${e[1]}`)
  );
  console.log(
    `[postproc] hub caps: dropped ${droppedPerTopic} per-topic, ${droppedHub} global/tech; kept the last prereq of ${lastOf.size} skills`,
  );

  // Cross-domain filter
  const wordCount = new Map<string, number>();
  for (const [id] of skill) {
    for (const w of id.split("-")) {
      if (w.length >= 5) wordCount.set(w, (wordCount.get(w) ?? 0) + 1);
    }
  }
  const stopWords = new Set<string>();
  for (const [w, n] of wordCount) if (n > 300) stopWords.add(w);
  const idTokens = (id: string): Set<string> => {
    const out = new Set<string>();
    for (const w of id.split("-")) {
      if (w.length >= 4 && !stopWords.has(w)) out.add(w);
    }
    return out;
  };
  const FOUNDATION = new Set([
    "mathematics",
    "writing",
    "reading-comprehension",
    "written-expression",
    "active-listening",
    "speaking",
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
    if (FOUNDATION.has(p)) continue;
    const srcT = skill.get(p)?.topics, dstT = skill.get(s)?.topics;
    if (!srcT || !dstT || srcT.size < 2 || dstT.size < 2) continue;
    if ([...srcT].some((t) => dstT.has(t))) continue;
    const st = idTokens(p), dt = idTokens(s);
    let tOverlap = 0;
    for (const t of st) if (dt.has(t)) tOverlap++;
    if (tOverlap > 0) continue;
    if ((outPerSkill.get(s) ?? 0) <= 1) continue;
    final.splice(i, 1);
    outPerSkill.set(s, (outPerSkill.get(s) ?? 0) - 1);
    droppedCross++;
  }
  console.log(`[postproc] cross-domain: dropped ${droppedCross}`);

  const seeds = readSeeds();
  const seedEdgeKeys = new Set(seeds.map((e) => `${e.dep}\t${e.pre}`));
  const isSeed = (s: string, p: string): boolean =>
    seedEdgeKeys.has(`${s}\t${p}`);
  // Seed ingestion
  let seedAdded = 0, seedDup = 0, seedMissing = 0;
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
    `[postproc] seeds: added=${seedAdded}, dup=${seedDup}, missing=${seedMissing}`,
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

  // Each job skill's core concepts (askConcepts).
  // NOTE: They join after the hub caps and the subject-area filter: a core
  // concept is a hub by design, and thousands of skills measure a length.
  // Alternative: cap them as picks. Each concept then keeps the few skills
  // nearest it in difficulty.
  {
    const rowOf = new Map(tagged.flatMap((r) => r.refs.map((x) => [x, r.id])));
    const topic = topicClassIds(tagged);
    const existing = new Set(final.map(([s, p]) => `${s}\t${p}`));
    let added = 0;
    for (const { skill: s, picks } of readTable(CONCEPT_PICKS)) {
      if (!skill.has(s) || topic.has(s)) continue;
      for (const ref of picks.refs) {
        const p = rowOf.get(ref);
        if (!p) {
          throw new Error(
            `${CONCEPT_PICKS.path}: expected ${ref} (skill ${s}) on a row of ${TAGGED_DEDUPED.path}, received none. ${
              rerun(CONCEPT_PICKS.path)
            }`,
          );
        }
        if (p === s || existing.has(`${s}\t${p}`)) continue;
        existing.add(`${s}\t${p}`);
        origin.set(`${s}\t${p}`, "concept");
        final.push([s, p]);
        added++;
      }
    }
    console.log(`[postproc] core concepts: added ${added} edges`);
  }

  // Cycle breaker (Tarjan + rank-based back-edge drop)
  let cyclesBroken = 0, cyclesSeedDropped = 0, cyclesConceptDropped = 0;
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
      ready.sort((a, b) => diffOf(a) - diffOf(b));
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
              diffOf(ready[ins]) <= diffOf(v)
            ) ins++;
            ready.splice(ins, 0, v);
          }
        }
      }
      const leftover = [...seedCycleNodes].sort((a, b) =>
        diffOf(a) - diffOf(b)
      );
      for (const n of leftover) rankFor.set(n, rank++);
      // Ranks are distinct, so each cycle holds an edge that does not rise in
      // rank, and each round drops at least one edge per cycle.
      for (const e of internal) {
        if ((rankFor.get(e.p)!) >= (rankFor.get(e.s)!)) {
          toDrop.add(`${e.s}\t${e.p}`);
          if (e.seed) cyclesSeedDropped++;
          if (origin.get(`${e.s}\t${e.p}`) === "concept") {
            cyclesConceptDropped++;
          }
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
    `[postproc] cycle-breaker: ${cyclesBroken} edges (${cyclesSeedDropped} seed, ${cyclesConceptDropped} concept)`,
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
    console.log(
      `[postproc] transitive reduction: dropped ${redundant.size} edges (${seedsImplied.length} seed, each implied by a path) in ${steps} visits`,
    );
  }

  // Each subject needs its standards, less those that another one of them
  // implies. The walk skips topics: finalize drops each edge through one.
  {
    const topic = topicClassIds(tagged);
    const pres = new Map<string, string[]>();
    for (const [s, p] of final) {
      if (topic.has(s) || topic.has(p)) continue;
      (pres.get(s) ?? pres.set(s, []).get(s)!).push(p);
    }
    const codes = tagged.filter((r) => !topic.has(r.id)).map((r) => ({
      id: r.id,
      codes: r.tags.split(",").flatMap((t) =>
        t.startsWith("code:") ? [t.slice(5)] : []
      ),
    }));
    const rowsOf = new Map(
      tagged.filter((r) => r.tags.split(",").includes(SUBJECT)).map((
        r,
      ) => [slugify(r.title), r]),
    );
    // A build with no subject row (a test) has none to link.
    for (
      const subject of rowsOf.size ? readFoundations().subjects : []
    ) {
      const stop = (expected: string, received: string) =>
        new Error(
          `data/_foundations.json: expected the subject "${subject.title}" ${expected}, received ${received}. Fix that subject, then: sh chain.sh list`,
        );
      const row = rowsOf.get(slugify(subject.title));
      if (!row) {
        throw stop(`on a row of ${TAGGED_DEDUPED.path}`, "no row of that name");
      }
      const { id } = row;
      if (
        /(^|,)foundation:/.test(row.tags) || !topic.has(id) ||
        row.refs.some((x) => x.startsWith("learningcommons:"))
      ) {
        throw stop(
          "on its own row or an ESCO area",
          `the row ${id}, which is a foundation, a standard, or a core concept (data/_concepts.tsv)`,
        );
      }
      const re = new RegExp(subject.codes);
      const own = codes.filter((r) => r.codes.some((c) => re.test(c)))
        .map((r) => r.id);
      if (!own.length) {
        throw stop("with codes that match a standard", `none for ${re.source}`);
      }
      const implied = new Set<string>();
      const stack = own.flatMap((x) => pres.get(x) ?? []);
      while (stack.length) {
        const x = stack.pop()!;
        if (implied.has(x)) continue;
        implied.add(x);
        stack.push(...pres.get(x) ?? []);
      }
      final = final.filter(([s]) => s !== id);
      for (const p of own) {
        if (implied.has(p)) continue;
        final.push([id, p]);
        origin.set(`${id}\t${p}`, "subject");
      }
    }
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
  console.log(
    `[postproc] edges per source: ${
      [...perSource].sort((a, b) => b[1] - a[1]).map(([o, n]) => `${o}=${n}`)
        .join(", ")
    }`,
  );
  writeTable(EDGES, rows);
}

// ---------- stage finalize ----------

export function stageFinalize() {
  const skills = readTable(TAGGED_DEDUPED);
  const skillIdSet = new Set<string>(skills.map((s) => s.id));

  // NOTE: Nothing needs a skill of class "area" or "other": its id becomes a
  // topic of each dependent, and that edge drops. Its own prereqs stay, so a
  // learner who looks up "JavaScript" gets a path. Alternative: let its
  // dependents need it, or reconnect them to its prereqs. A broad skill then
  // hands its many loose prereqs to each dependent. A broad dependent takes no
  // topic from the drop. The cost: on 100 random kept edges, a blind judge
  // called 72 right and 17 wrong.
  // NOTE: An ESCO skill group keeps only its subject edges: it is a shelf of
  // the hierarchy. Alternative: keep its picks. "Services" then needs "Solve
  // problems".
  const groupIds = new Set(
    skills.filter((s) => s.tags.split(",").includes("esco:group")).map((s) =>
      s.id
    ),
  );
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
  // An ESCO skill group and a subject have no class: areas by construction.
  const unclassified = skills.filter((s) =>
    !classOf.has(s.id) && !areaByTag(s.tags)
  ).map((s) => s.id);
  const firstIds = unclassified.slice(0, 5).join(", ");
  // NOTE: Under SKIP_LLM=1 an unclassified skill stays a node, as an unsnapped
  // name links to nothing, and 7_stats.json stores the count: the status
  // condition "Under 100 skills have no class." goes red. Only a paid run
  // classifies them. Alternative: the hard stop of a paid run. It blocks every
  // free rebuild after an id rename (a slug that no longer collides loses its
  // suffix), so no regression build runs until a paid prereq run.
  if (Deno.env.get("SKIP_LLM") === "1") {
    console.log(
      `[finalize] SKIP_LLM=1: ${unclassified.length} skills have no class (${firstIds}). A paid run asks them: sh chain.sh prereq`,
    );
  } else if (unclassified.length > 100) {
    throw new Error(
      `${TESTABLE.path}: expected a class for all but at most 100 of the ${skills.length} skills in ${TAGGED_DEDUPED.path}, received none for ${unclassified.length} (${firstIds}). ${
        rerun(TESTABLE.path)
      }`,
    );
  }
  writeStats(7, { skills: skills.length, unclassified: unclassified.length });
  if (topicIds.size === skills.length) {
    throw new Error(
      `${TESTABLE.path}: expected at least one skill of class task or knowledge, received every one of the ${skills.length} skills as class area or other. ${
        rerun(TESTABLE.path)
      }`,
    );
  }

  const prereqs = new Map<string, string[]>();
  // Each dependent's prereqs of class "area" or "other", as topics.
  const topicsOf = new Map<string, string[]>();
  let topicEdges = 0;
  const edgesPath = EDGES.path;
  readTable(EDGES).forEach(({ skill_id: s, prereq_id: p, source }, i) => {
    for (const id of [s, p]) {
      if (!skillIdSet.has(id)) {
        throw new Error(
          `${edgesPath}:${i + 2}: expected a skill id, received "${id}". ${
            rerun(edgesPath)
          }`,
        );
      }
    }
    if (topicIds.has(p) || (groupIds.has(s) && source !== "subject")) {
      topicEdges++;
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
  // code (stage dedupe), which may be of class area or other.
  // Alternative: the child drops its parent. Then a standard leaves the tree
  // because its parent's class changed. A subject stays: a learner looks it up.
  const parents = new Set(skills.map((s) => s.parent).filter(Boolean));
  const nodes = skills.filter((s) => {
    if (
      !topicIds.has(s.id) || spineRow(s) || parents.has(s.id) ||
      s.tags.split(",").includes(SUBJECT)
    ) return true;
    for (const r of s.refs) {
      finalRejected.push([r, `class-${classOf.get(s.id)}`]);
    }
    return false;
  });
  console.log(
    `[finalize] ${
      skills.length - nodes.length
    } skills of class area or other become topics; ${topicEdges} edges to them drop; ${unclassified.length} skills have no class${
      firstIds ? ` (${firstIds})` : ""
    }`,
  );

  // NOTE: A skill's band comes from its depth: the longest prereq path from a
  // root, after the DAG is built. Band = min(20, 1 + round(19 · depth / D)),
  // where D is the 99th-percentile depth of the rows this build emits. A skill
  // needs what its prereqs need, wherever schools teach it. Alternative: a log
  // map fitted to the official-grade medians. It puts grades back in as an
  // input, and it compresses the middle bands. Official grades and job zones
  // stay evidence that stage status checks depth against.
  const depth = depths(
    nodes.map((s) => ({ id: s.id, prereqs: prereqs.get(s.id) ?? [] })),
    edgesPath,
  );
  const seedKeys = new Set(readSeeds().map((e) => `${e.dep}\t${e.pre}`));

  const STOP = new Set([...STOPWORDS, "these", "those"]);
  const longTokens = (id: string) =>
    new Set(id.split("-").filter((t) => t.length >= 4 && !STOP.has(t)));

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
  // NOTE: A skill with no edge, topic link, or description stays a row: it is
  // a source item, most often a standard with no named prereq yet, or one
  // whose named edge postproc drops.
  // Alternative: drop it as cruft. That hid 1,009 rows, nearly all of them real
  // skills, and it raised depth ρ from 0.44 to 0.46.
  const pending: Row[] = [];
  const TOPIC_CAP = 5;
  for (const s of nodes) {
    const d = depth.get(s.id)!;
    const ps = (prereqs.get(s.id) ?? []).join(",");
    const existing = s.topics.split(",").filter(Boolean);
    const skillTokens = longTokens(s.id);
    for (const tok of longTokens(s.title.toLowerCase().replace(/\s+/g, "-"))) {
      skillTokens.add(tok);
    }
    for (
      const tok of longTokens(
        (s.description || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ")
          .replace(/\s+/g, "-"),
      )
    ) skillTokens.add(tok);
    for (const t of s.occupations.split(",").filter(Boolean)) {
      for (const tok of longTokens(t)) {
        skillTokens.add(tok);
      }
    }
    const filtered = existing.filter((t) =>
      t !== s.id && !isJunkTopic(t) &&
      longTokens(t).size > 0
    );
    // LCSH/DBpedia ancestor enrichment
    const own = wordSet(`${s.title} ${s.description}`);
    const lcshTopics: string[] = [];
    for (const cand of [s.id, slugify(s.title), ...filtered]) {
      const anc = lcshTree.get(cand);
      if (!anc) continue;
      for (const a of anc) {
        if (lcshTopics.includes(a) || a === s.id || isJunkTopic(a)) continue;
        // An ancestor of the skill's own name is a true broader term: one
        // shared word is enough.
        const fits = filtered.includes(cand)
          ? holdsHead(headForms(a), own)
          : [...longTokens(a)].some((tok) => skillTokens.has(tok));
        if (!fits) continue;
        lcshTopics.push(a);
        if (lcshTopics.length >= 3) break;
      }
      if (lcshTopics.length >= 3) break;
    }
    const topics = [...new Set([...filtered, ...lcshTopics])].slice(
      0,
      TOPIC_CAP,
    );
    // skills.tsv counts K as 0 and PK as -1, one below tagGrades.
    const grades = tagGrades(s.tags).map((g) => g - 1);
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

  {
    const ds = pending.map((r) => r.d).sort((a, b) => a - b);
    const D = Math.max(1, ds[Math.floor(0.99 * (ds.length - 1))] ?? 0);
    for (const r of pending) r.d = Math.min(20, 1 + Math.round(19 * r.d / D));
    console.log(
      `[finalize] depth: 99th percentile ${D}, max ${ds.at(-1) ?? 0}`,
    );
  }

  // Topic frequency cap
  const topicFreq = new Map<string, number>();
  for (const r of pending) {
    for (const t of r.topics) topicFreq.set(t, (topicFreq.get(t) ?? 0) + 1);
  }
  const MAX_FREQ = 1200;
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
    "traffic-regulations",
    "units-of-measurement",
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
  // NOTE: A parent whose display title equals a child's takes a suffix. An
  // ESCO group takes " (field)": "Physics (field)" holds the skill "Physics".
  // A Learning Commons standard above its own sub-standard takes
  // " (whole standard)", since one summary can fit both 7.SP.8 and 7.SP.8.c.
  // Children go first, so in a chain of three equal labels only the middle
  // row takes it. Alternative: collapse the chain into one row. It breaks the
  // rule of one row per ESCO concept (spineApart), and it puts a standard and
  // its part on one row (lcClashes).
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
      const twins = (children.get(r.id) ?? []).filter((c) =>
        c.display === r.display
      );
      if (!twins.length) continue;
      if (r.group) r.display += " (field)";
      else if (
        r.refs.some((x) => x.startsWith("learningcommons:")) &&
        twins.every((c) =>
          c.refs.every((x) => x.startsWith("learningcommons:"))
        )
      ) r.display += " (whole standard)";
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
        }. An ESCO group takes the suffix " (field)", and a standard above its sub-standards " (whole standard)"; any other parent holds an O*NET child with its own name, which the judge of stage onet should have called "same".`,
      );
    }
  }
  // NOTE: The aliases are ESCO's preferred and alternative labels, each on the
  // one row that holds it. ESCO lists narrower things too: "fortran" is an
  // alias of "Computer programming". A label of two rows, or one that is another row's title, names
  // neither. Alternative: resolve named prereqs through them too. It changes
  // edges, and no sample has judged those.
  const aliasesOf = new Map<string, string[]>();
  {
    const path = "data/esco/skills_en.csv";
    const csv = readCsv(path);
    const iUri = col(csv, "conceptUri", path),
      iName = col(csv, "preferredLabel", path),
      iAlt = col(csv, "altLabels", path);
    const rowOf = new Map(
      pending.flatMap((r) => r.refs.map((x) => [x, r.id])),
    );
    const titles = new Set(pending.map((r) => r.title.toLowerCase()));
    const holders = new Map<string, Set<string>>();
    csv.slice(1).forEach((r, k) => {
      const id = rowOf.get(escoRef(r[iUri], `${path}:${k + 2}`));
      if (id === undefined) return;
      for (const raw of [r[iName], ...r[iAlt].split("\n")]) {
        const label = raw.replace(/\s+/g, " ").trim().toLowerCase();
        if (!label || titles.has(label)) continue;
        if (label.includes("|")) {
          throw new Error(
            `${path}:${
              k + 2
            }: expected a label without "|", which joins the aliases of ${SKILLS_OUT.path}, received "${label}". Pick another joiner in stageFinalize (prereq.ts).`,
          );
        }
        (holders.get(label) ?? holders.set(label, new Set()).get(label)!)
          .add(id);
      }
    });
    for (const [label, ids] of holders) {
      if (ids.size > 1) continue;
      const [id] = ids;
      (aliasesOf.get(id) ?? aliasesOf.set(id, []).get(id)!).push(label);
    }
  }
  const rows: string[][] = [];
  for (const r of pending) {
    const topics = [...new Set([...r.topics, ...r.spineTopics])];
    // NOTE: A row credits each source it holds a ref of, so a merge or a tag
    // ref never adds data without its licence credit. Alternative: carry the
    // merged sources only.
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
      (aliasesOf.get(r.id) ?? []).sort().join("|"),
    ]);
  }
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
  writeTables([[FINAL_REJECTED, finalRejected], [SKILLS_OUT, rows]]);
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
      pending.reduce((n, r) => n + (r.ps ? r.ps.split(",").length : 0), 0)
    } edges`,
  );
}

// The rows that stage finalize keeps whatever their class: the spine.
// NOTE: An ESCO row of class area or other (each skill group, by
// construction) stays a row, so that the spine keeps every ESCO concept and
// its `parent` chain. Nothing needs it: its id becomes a topic of each
// dependent, as for any area skill. Alternative: drop it as any area skill.
// Then the children of 640 groups and of each area skill lose their parent.
// NOTE: An O*NET element row stays too, as the ESCO rows do: it is a topic of
// the ESCO rows that stage onet links to it, a second hierarchy beside
// `parent`. Alternative: let it drop as any area skill. Its topic then names
// no row.
export const spineRow = (s: { tags: string; refs: string[] }) =>
  spineKind({ tags: s.tags.split(","), refs: s.refs }) !== "" ||
  onetElement(s.tags);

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

// NOTE: The prompt shows the grade of the dependent and of each candidate, and
// one sentence says that a later grade is no match. Claude then sees that "Add
// and subtract within 20 mentally (grade 2)" is not "Adding small whole
// numbers" for a grade K dependent. Alternative: leave it to gradeGap in stage
// postproc, which drops each named edge of a later grade. A name that Claude
// snaps to a later skill then loses its edge, not gains an earlier match.
const SNAP_PROMPT =
  `You match a skill name to a list of skills. Answer the number of the candidate that names the same skill: the same concept at the same scope. A broader, narrower, or merely related skill is not a match. A candidate of a later grade than the skill's dependent is not a match: a prerequisite comes before its dependent. Answer "none" when no candidate matches.`;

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
