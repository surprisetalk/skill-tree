#!/usr/bin/env -S deno run --allow-all
// Usage: deno run -A pipeline.ts [stage]. With no stage, runs every stage in
// the order of `stages` below. `report` prints what stage status stored.

import {
  fitSeeds,
  gradeTop,
  stageCertatlas,
  stageDedupe,
  stageDifficulty,
  stageDownward,
  stageEmbed,
  stageLightcast,
  stageOnet,
  stageTag,
} from "./graph.ts";
import {
  ancestorsOf,
  BUILD,
  CACHE_PATH,
  CERTATLAS,
  CERTATLAS_LINKS,
  CERTATLAS_MAP,
  col,
  CROSSWALK,
  DEDUPE_REJECTED,
  DIFFICULTY,
  DOWNWARD_LINKS,
  DOWNWARD_MAP,
  easier,
  EDGES,
  EMBED_DIM,
  embeddingFallback,
  escoRef,
  type ExpertPair,
  expertScores,
  FINAL_REJECTED,
  isJunkTopic,
  LC_EXTRACT,
  LC_IDS,
  lcClashes,
  lcNode,
  LIGHTCAST_LINKS,
  LIGHTCAST_MAP,
  LIST_REJECTED,
  listDefects,
  loadAliasesCollapsed,
  loadRawEmbeddings,
  need,
  ONET_LINKS,
  ONET_MAP,
  onetTechRef,
  PREREQ_SAMPLE,
  PREREQS,
  readCertAtlas,
  readCertAtlasLinks,
  readCrosswalk,
  readCsv,
  readDifficulty,
  readDownwardLinks,
  readJson,
  readJunyi,
  readLearningCommons,
  readLectureBank,
  readOnetLinks,
  readSeeds,
  readTable,
  readText,
  readTsv,
  REFUSED,
  rerun,
  resolveConcept,
  schoolRow,
  SEEDS,
  SKILL_LIST,
  skillIndex,
  SKILLS_OUT,
  slugify,
  spineKind,
  STAGE_OF,
  TAGGED_DEDUPED,
  TAGGED_RAW,
  tagGrades,
  TESTABLE,
  topicClassIds,
  topoOrder,
  withRawEmbeddingsMemo,
  writeAtomic,
  writeTable,
} from "./lib.ts";
import {
  ESCO_BROADER,
  escoBroader,
  langTokenOf,
  spineRow,
  stageFinalize,
  stagePostproc,
  stagePrereq,
  stageSnap,
  SUBJECT_MIN,
  subjectAreaEdge,
} from "./prereq.ts";
import {
  stageEnrich,
  stageList,
  stageSeedEdges,
  stageTrees,
} from "./sources.ts";

// ---------- status ----------

// snitch convention: 1.0 at the passing threshold, 0.0 at total failure.
function grade(value: number, pass: number, fail: number): number {
  const score = (value - fail) / (pass - fail);
  if (pass === fail || !Number.isFinite(score)) {
    throw new Error(
      `expected a finite measurement between distinct bounds, received value ${value}, pass ${pass}, fail ${fail}. A count the condition divides by is 0: a build file it reads is empty. Rerun the full build: deno run -A pipeline.ts`,
    );
  }
  return Math.max(0, score);
}

type StatusSkill = {
  id: string;
  title: string;
  band: number;
  prereqs: string[];
  occupations: string[];
  topics: string[];
  grade_start: number | null;
  grade_end: number | null;
  parent: string;
  refs: string[];
};

function readSkillsTsv(): StatusSkill[] {
  return readTable(SKILLS_OUT).map((r) => ({
    id: r.id,
    title: r.title,
    band: r.difficulty,
    prereqs: r.prereqs,
    occupations: r.occupations,
    topics: r.topics,
    grade_start: r.grade_start,
    grade_end: r.grade_end,
    parent: r.parent,
    refs: r.refs,
  }));
}

// The named columns of each data row of a TSV file.
function readTsvCols(path: string, names: string[]): string[][] {
  const rows = readTsv(path);
  const idx = names.map((c) => col(rows, c, path));
  return rows.slice(1).map((r) => idx.map((i) => r[i]));
}

// The named columns of each data row of a CSV file.
function readCsvCols(path: string, names: string[]): string[][] {
  const rows = readCsv(path);
  const idx = names.map((c) => col(rows, c, path));
  return rows.slice(1).map((r) => idx.map((i) => r[i]));
}

// Spearman's rank correlation; tied values share their mean rank.
function spearman(xs: number[], ys: number[]): number {
  const ranks = (v: number[]) => {
    const order = v.map((_, i) => i).sort((a, b) => v[a] - v[b]);
    const out = new Array<number>(v.length);
    for (let i = 0; i < order.length;) {
      let j = i;
      while (j + 1 < order.length && v[order[j + 1]] === v[order[i]]) j++;
      for (let k = i; k <= j; k++) out[order[k]] = (i + j) / 2;
      i = j + 1;
    }
    return out;
  };
  const rx = ranks(xs), ry = ranks(ys);
  const mean = (r: number[]) => r.reduce((a, b) => a + b, 0) / r.length;
  const mx = mean(rx), my = mean(ry);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < rx.length; i++) {
    sxy += (rx[i] - mx) * (ry[i] - my);
    sxx += (rx[i] - mx) ** 2;
    syy += (ry[i] - my) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
}

const GOLD = "data/_gold_edges.tsv";
// Hand labels of the Lightcast mapping: the user fills it, with
// data/_gold_lightcast_sample.tsv as the list of skills and candidates.
const GOLD_LIGHTCAST = "data/_gold_lightcast.tsv";
// NOTE: The Lightcast gold condition grades from 100 labelled rows: at a true
// agreement of 85%, the 95% interval of 100 rows spans about ±7 points, so the
// grade tells a passing judge from a failing one. Under 100 it scores 0.
// Alternative: grade any count. Then a handful of rows passes or fails the
// build by chance.
const GOLD_LIGHTCAST_MIN = 100;
const JOB_ZONES = "data/onet/Job Zones.txt";
const ONET_OCCUPATIONS = "data/onet/Occupation Data.txt";
const ESCO_OCCUPATIONS = "data/esco/occupations_en.csv";
const ESCO_SKILLS = "data/esco/skills_en.csv";
const ESCO_OCC_SKILLS = "data/esco/occupationSkillRelations_en.csv";
// O*NET's rated elements: importance (scale IM) per occupation.
const ONET_RATED = [
  "data/onet/Skills.txt",
  "data/onet/Knowledge.txt",
  "data/onet/Abilities.txt",
];
const ONET_DWAS = "data/onet/DWA Reference.txt";
const ONET_TASKS = "data/onet/Task Statements.txt";
const ONET_TOOLS = "data/onet/Tools Used.txt";
const ONET_TECH = "data/onet/Technology Skills.txt";
const LIGHTCAST = "data/lightcast/skills.json";
const ESCO_GROUPS = "data/esco/skillGroups_en.csv";
// The share of all (crosswalk pair, essential ESCO skill) pairs that the
// crosswalk condition must grade.
const CROSSWALK_FLOOR = 0.5;
const DIGCOMP = "data/digcomp/digcomp3.jsonld";
// The ref prefixes of the standards.
const STANDARDS = [
  "csp",
  "learningcommons",
  "opensalt",
  "oak",
  "bncc",
  "skillsengland",
];

const ANOMALOUS_HUB_RE =
  /retell-stories-related-to.*-day|^sced-|language-immersion-prior|understand-object-naming-and-naming-conventions|^(leadership|assisted-reading|corrective-reading|study-hall)$/;

// REVIEW: Floors from the first full Claude build: 258 positives, precision
// 6/12, recall 10/258 (0.039). Each floor tightens a placeholder and never
// loosens one. Recall keeps its 0.05 placeholder and fails, and the TODO at
// candidateShare tracks the fix. Alternative: set recall to 0.03 so status passes. Then the floor
// grades this build, not the goal. The positive count stays at 3, the
// fixture's count. Alternative: 200, which catches a resolver regression on
// the real build. It needs a fixture build with 200 positive pairs.
const EXPERT_PRECISION_FLOOR = 0.25;
const EXPERT_RECALL_FLOOR = 0.05;
const EXPERT_MIN_POSITIVES = 3;

const listTable = () => readTable(SKILL_LIST);
const readTagged = () => readTable(TAGGED_DEDUPED);

// NOTE: Stage status grades the build at the end of each build (chain.sh) and
// stores its report here. `deno task status` (printStatus) prints the report
// in under 1 s, and fails FRESH when a graded file changed since. Alternative:
// grade on each status run. It takes 20 to 60 s and 6 GB of memory every hour,
// for a build that changes only when a stage runs.
const STATUS = `${BUILD}/status.json`;
const FRESH =
  "build/status.json grades the build, expert data, and grading code on disk now.";

type Fingerprint = Record<string, [mtimeMs: number, size: number]>;

// Each file that stage status reads, and the code that grades it. A missing
// file has no entry, so a file that appears later is a change too.
// NOTE: Compare mtime and size. Alternative: a hash of each file. It catches a
// same-size edit in the same millisecond, but reads 2 GB of build files and
// breaks the 1 s limit.
function statusInputs(): Fingerprint {
  const out: Fingerprint = {};
  const add = (path: string) => {
    try {
      const s = Deno.statSync(path);
      out[path] = [s.mtime!.getTime(), s.size];
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  };
  // The data folders are a few levels deep, and a symlink is not followed.
  const walk = (dir: string) => {
    let entries: Deno.DirEntry[];
    try {
      entries = [...Deno.readDirSync(dir)];
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      return;
    }
    for (const e of entries) {
      if (e.name === ".DS_Store") continue;
      if (e.isDirectory) walk(`${dir}/${e.name}`);
      else add(`${dir}/${e.name}`);
    }
  };
  // The embedding cache and the batch ids are keyed caches: a new entry
  // changes no grade.
  for (const e of Deno.readDirSync(BUILD)) {
    const path = `${BUILD}/${e.name}`;
    if (
      // Finder writes .DS_Store when someone opens the folder. No stage reads it.
      e.isFile && e.name !== ".DS_Store" && !path.startsWith(STATUS) &&
      path !== CACHE_PATH && path !== PREREQ_SAMPLE.path &&
      !path.endsWith(".batches")
    ) add(path);
  }
  add(SKILLS_OUT.path);
  add("data/_sanity.tsv");
  add(GOLD_LIGHTCAST);
  for (
    const f of [
      GOLD,
      CROSSWALK,
      JOB_ZONES,
      ONET_OCCUPATIONS,
      ESCO_OCCUPATIONS,
      ESCO_SKILLS,
      ESCO_OCC_SKILLS,
      ESCO_BROADER,
      ...ONET_RATED,
      ONET_DWAS,
      LIGHTCAST,
      CERTATLAS,
      LC_EXTRACT,
    ]
  ) add(f);
  walk("data/lecturebank/LB-Paper");
  walk("data/junyi");
  for (
    const f of ["pipeline.ts", "lib.ts", "graph.ts", "prereq.ts", "worker.ts"]
  ) {
    add(new URL(f, import.meta.url).pathname);
  }
  return out;
}

type StoredStatus = {
  graded_at: string;
  inputs: Fingerprint;
  conditions: Record<string, { "0": number }>;
};

function decodeStatus(text: string): StoredStatus {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (
    isRecord(v) && typeof v.graded_at === "string" && isRecord(v.inputs) &&
    Object.values(v.inputs).every((f) =>
      Array.isArray(f) && f.length === 2 && f.every(Number.isFinite)
    ) &&
    isRecord(v.conditions) &&
    Object.values(v.conditions).every((c) =>
      isRecord(c) && typeof c["0"] === "number"
    )
  ) return v as StoredStatus;
  throw new Error(
    `${STATUS}: expected { graded_at, inputs, conditions } as stage status writes it, received ${
      text.slice(0, 200)
    }. Fix: sh chain.sh status`,
  );
}

// `deno task status`: the stored report, plus FRESH.
function printStatus() {
  let stored: StoredStatus | undefined;
  try {
    stored = decodeStatus(readText(STATUS));
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  let fresh = 0;
  if (!stored) {
    console.error(
      `${STATUS}: expected the report of stage status, received no file. Fix: sh chain.sh status`,
    );
  } else {
    const now = statusInputs();
    const changed = [
      ...new Set([...Object.keys(now), ...Object.keys(stored.inputs)]),
    ].filter((p) => String(now[p]) !== String(stored.inputs[p]));
    if (changed.length) {
      console.error(
        `${STATUS}: expected the files that stage status graded at ${stored.graded_at}, received ${changed.length} changed since: ${
          changed.slice(0, 5).join(", ")
        }. Fix: sh chain.sh status`,
      );
    } else fresh = 1;
  }
  const report = { ...stored?.conditions, [FRESH]: { "0": fresh } };
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report).some((r) => !(r["0"] >= 1))) Deno.exit(1);
}

async function stageStatus() {
  // Before the first read, so that a stage that writes during the grading
  // makes the report stale.
  const gradedAt = new Date();
  const inputs = statusInputs();
  // NOTE: A build file older than a table that an earlier stage wrote since
  // is stale, and stale counts as missing: each condition that reads it
  // scores 0 and names the stage to rebuild from, as for a missing file (need,
  // lib.ts). So a build that stops before finalize, as a SKIP_LLM build does
  // until the paid stage prereq runs, still grades the spine evals.
  // Alternative: grade the stale file. Then a prereq condition grades the rows
  // of an older spine.
  // The newest of `inputs` names the stage to rebuild from: the stages after
  // it never ran.
  const current = (path: string, inputs: string[]) => {
    const mtime = (p: string) => Deno.statSync(need(p)).mtime!.getTime();
    const newest = inputs.reduce((a, b) => mtime(b) > mtime(a) ? b : a);
    const dt = mtime(newest) - mtime(path);
    if (dt > 0) {
      throw new Deno.errors.NotFound(
        `${path}: expected a file newer than ${newest}, received one ${
          (dt / 60_000).toFixed(1)
        } min older: stage ${
          STAGE_OF[newest]
        } ran after it. Rebuild from that stage: sh chain.sh ${
          STAGE_OF[newest]
        }`,
      );
    }
  };
  // The spine as stage dedupe leaves it. The spine evals read it, not
  // skills.tsv: stage finalize carries `parent` and the spine topics
  // unchanged (TAGGED_DEDUPED, lib.ts), and needs the paid stage prereq.
  let spineCached:
    | { id: string; parent: string; topics: string[]; refs: string[] }[]
    | undefined;
  const spine = () =>
    spineCached ??= (() => {
      current(TAGGED_DEDUPED.path, [
        SKILL_LIST.path,
        LIST_REJECTED.path,
        ONET_LINKS.path,
        LIGHTCAST_LINKS.path,
        CERTATLAS_LINKS.path,
      ]);
      return tagged().map((r) => ({
        id: r.id,
        parent: r.parent,
        topics: r.spine_topics,
        refs: r.refs,
      }));
    })();
  const spineById = () => new Map(spine().map((s) => [s.id, s]));
  let lcCached: ReturnType<typeof readLearningCommons> | undefined;
  const lcGraph = () => lcCached ??= readLearningCommons();
  let cached: StatusSkill[] | undefined;
  const skills = () =>
    cached ??= (() => {
      current(SKILLS_OUT.path, [
        SKILL_LIST.path,
        ONET_LINKS.path,
        LIGHTCAST_LINKS.path,
        CERTATLAS_LINKS.path,
        TAGGED_DEDUPED.path,
      ]);
      return readSkillsTsv();
    })();
  const byId = () => new Map(skills().map((s) => [s.id, s]));
  const edgeCount = () => skills().reduce((n, s) => n + s.prereqs.length, 0);
  const usedAsPrereq = () => new Set(skills().flatMap((s) => s.prereqs));
  let seedsCached: ReturnType<typeof readSeeds> | undefined;
  const seeds = () => seedsCached ??= readSeeds();
  let orderCached: string[] | undefined;
  const order = () => orderCached ??= topoOrder(skills());
  let listCached: ReturnType<typeof listTable> | undefined;
  const listRows = () => listCached ??= listTable();
  let aboveFn: ((id: string) => Set<string>) | undefined;
  const above = () =>
    aboveFn ??= ancestorsOf(new Map(skills().map((s) => [s.id, s.prereqs])));
  // The topics stage postproc filtered by, not the ones finalize adds.
  let areaEdgeFn: ((dep: string, pre: string) => boolean) | undefined;
  let taggedCached: ReturnType<typeof readTagged> | undefined;
  const tagged = () => taggedCached ??= readTagged();
  const areaEdge = () =>
    areaEdgeFn ??= subjectAreaEdge(
      tagged().map((r) => ({
        id: r.id,
        topics: r.topics.split(",").filter(Boolean),
      })),
    );
  // Stage downward's links, when they are newer than the rows they name.
  let downwardCached: ReturnType<typeof readDownward> | undefined;
  const readDownward = () => {
    current(DOWNWARD_LINKS.path, [TAGGED_DEDUPED.path]);
    return readTable(DOWNWARD_LINKS);
  };
  const downward = () => downwardCached ??= readDownward();
  // Skills of class "area" or "other": stage finalize turns them into topics.
  let topicIdsCached: Set<string> | undefined;
  const topicIds = () => topicIdsCached ??= topicClassIds(tagged());
  // The refs that stage list and stage dedupe rejected with a reason. Stage
  // finalize moves the refs of each row it drops to its own rejections
  // (FINAL_REJECTED), so a ref on a spine row lands either way.
  let rejectedCached: string[] | undefined;
  const rejected = () =>
    rejectedCached ??= [
      ...readTable(LIST_REJECTED).map((r) => r.ref),
      ...readTable(DEDUPE_REJECTED).map((r) => r.ref),
    ];
  // The refs on the rows and rejections of stage list, and their count by
  // source.
  let listedCached:
    | { refs: Set<string>; bySource: Map<string, number> }
    | undefined;
  const listed = () =>
    listedCached ??= (() => {
      const refs = new Set<string>();
      for (const r of listRows()) for (const x of r.refs) refs.add(x);
      for (const r of readTable(LIST_REJECTED)) refs.add(r.ref);
      const bySource = new Map<string, number>();
      for (const r of refs) {
        const src = r.slice(0, r.indexOf(":"));
        bySource.set(src, (bySource.get(src) ?? 0) + 1);
      }
      return { refs, bySource };
    })();
  // The refs that stage list read, by source.
  let readRefsCached: Record<string, number> | undefined;
  const readRefs = () =>
    readRefsCached ??= (() => {
      const path = `${BUILD}/1_stats.json`;
      const v = (readJson(need(path)) as Record<string, unknown>).read_refs;
      if (
        typeof v !== "object" || v === null ||
        Object.values(v).some((n) => !Number.isInteger(n) || n < 0)
      ) {
        throw new Error(
          `${path}: expected "read_refs" as an object of counts by source, received ${
            JSON.stringify(v)
          }. ${rerun(SKILL_LIST.path)}`,
        );
      }
      return v as Record<string, number>;
    })();
  let landedCached: Set<string> | undefined;
  const landed = () =>
    landedCached ??= new Set([
      ...spine().flatMap((s) => s.refs),
      ...rejected(),
    ]);
  // The refs that stage certatlas puts on rows as tags, and their targets: a
  // Cert Atlas objective, or a Lightcast certification that names one exam.
  let certTagsCached: Map<string, string[]> | undefined;
  const certTags = () => certTagsCached ??= readCertAtlasLinks().tags;
  let objectivesCached: string[] | undefined;
  const objectiveRefs = () =>
    objectivesCached ??= readCertAtlas().flatMap((e) =>
      e.objectives.map((o) => o.ref)
    );
  // The row of each ESCO concept.
  let escoRowCached: Map<string, string> | undefined;
  const escoRow = () =>
    escoRowCached ??= new Map(
      spine().flatMap((s) =>
        s.refs.filter((r) => r.startsWith("esco:")).map((r) => [r, s.id])
      ),
    );
  const stat = (key: string, file = "4_stats.json"): number => {
    const path = `${BUILD}/${file}`;
    const v = (readJson(need(path)) as Record<string, unknown>)[key];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(
        `${path}: expected "${key}" as a number, received ${
          JSON.stringify(v)
        }. ${rerun(path)}`,
      );
    }
    return v;
  };

  // The skill id of each name in an outside pair list, as stage seed-edges
  // resolves a label: exact, then by embedding. A name with no match is absent.
  let indexCached: ReturnType<typeof skillIndex> | undefined;
  const index = () =>
    indexCached ??= (() => {
      // skills.tsv has no tags; stage finalize keeps only ids of tagged.
      const tagsOf = new Map(tagged().map((r) => [r.id, r.tags]));
      return skillIndex(
        skills().map((s) => {
          const tags = tagsOf.get(s.id);
          if (tags === undefined) {
            throw new Error(
              `${SKILLS_OUT.path}: expected each id among the rows of ${TAGGED_DEDUPED.path}, received "${s.id}". ${
                rerun(SKILLS_OUT.path)
              }`,
            );
          }
          return { ...s, tags };
        }),
        loadAliasesCollapsed(),
      );
    })();
  const resolveLabels = async (pairs: { pre: string; dep: string }[]) => {
    const labels = [...new Set(pairs.flatMap((p) => [p.pre, p.dep]))];
    const idx = index();
    const ids = new Map<string, string>();
    for (const l of labels) {
      const id = resolveConcept(l, idx);
      if (id) ids.set(l, id);
    }
    const misses = labels.filter((l) => !ids.has(l));
    if (misses.length) {
      const fb = await embeddingFallback(misses, skills(), "status");
      for (const [l, id] of fb.matched) ids.set(l, id);
    }
    return ids;
  };

  // Expert pairs, as skill ids. A pair whose topic matches no skill drops out.
  const experts = new Map<string, Promise<ReturnType<typeof expertScores>>>();
  const expertOf = (
    source: string,
    read: () => { pairs: ExpertPair[]; unnamed: number },
  ) => {
    const cached = experts.get(source);
    if (cached) return cached;
    const p = (async () => {
      const { pairs, unnamed } = read();
      const ids = await resolveLabels(pairs);
      const matched = pairs.flatMap((p) => {
        const pre = ids.get(p.pre), dep = ids.get(p.dep);
        return pre && dep ? [{ pre, dep, positive: p.positive }] : [];
      });
      const r = expertScores(
        new Map(skills().map((s) => [s.id, s.prereqs])),
        matched,
      );
      console.error(
        `${source} pairs: ${matched.length}/${pairs.length} annotated pairs resolve, ${unnamed} more name no topic; ${r.positives} positive, ${r.predicted} predicted edges, ${r.hits} hits, ${r.recovered} recovered`,
      );
      if (!r.positives || !r.predicted) {
        throw new Error(
          `${source}: expected at least 1 positive pair and 1 predicted edge among resolved topics, received ${r.positives} positive and ${r.predicted} predicted. Too few topics resolve to skills.tsv: rerun the full build, or check the topic names.`,
        );
      }
      return r;
    })();
    experts.set(source, p);
    return p;
  };
  const expertSources = [
    ["Expert", () => expertOf("data/lecturebank", readLectureBank)],
    ["Junyi crowd", () => expertOf("data/junyi", readJunyi)],
  ] as const;

  // Whether skills.tsv puts `pre` among the transitive prereqs of `dep`.
  const reaches = (pre: string, dep: string) => above()(dep).has(pre);

  // Hand gold: data/_gold_edges.tsv, prereq and skill as plain names.
  const goldPairs = () => {
    const rows = readTsv(GOLD);
    const [iPre, iDep, iLabel] = ["prereq", "skill", "label"].map((c) =>
      col(rows, c, GOLD)
    );
    return rows.slice(1).map((r, k) => {
      if (r[iLabel] !== "0" && r[iLabel] !== "1") {
        throw new Error(
          `${GOLD}:${
            k + 2
          }: expected label 1 (a prereq) or 0 (no prereq), received "${
            r[iLabel]
          }". Fix the row.`,
        );
      }
      return { pre: r[iPre], dep: r[iDep], positive: r[iLabel] === "1" };
    });
  };
  let goldCached:
    | Promise<{ pos: number; posHits: number; neg: number; negHits: number }>
    | undefined;
  const gold = () =>
    goldCached ??= (async () => {
      const pairs = goldPairs();
      const ids = await resolveLabels(pairs);
      const unresolved = [...new Set(pairs.flatMap((p) => [p.pre, p.dep]))]
        .filter((l) => !ids.has(l));
      let pos = 0, posHits = 0, neg = 0, negHits = 0;
      for (const p of pairs) {
        const pre = ids.get(p.pre), dep = ids.get(p.dep);
        // NOTE: A positive whose name matches no skill counts as a miss: the
        // graph lacks the skill. A negative with no match leaves the count: a
        // missing skill makes no false edge.
        if (p.positive) {
          pos++;
          if (pre && dep && pre !== dep && reaches(pre, dep)) posHits++;
        } else if (pre && dep && pre !== dep) {
          neg++;
          if (reaches(pre, dep)) negHits++;
        }
      }
      console.error(
        `${GOLD}: ${pairs.length} pairs, ${unresolved.length} names match no skill${
          unresolved.length ? ` (${unresolved.slice(0, 5).join(", ")})` : ""
        }; ${posHits}/${pos} positives and ${negHits}/${neg} resolved negatives are prereq paths`,
      );
      return { pos, posHits, neg, negHits };
    })();

  // Held-out seed pairs (heldOut, lib.ts), with dedupe aliases applied. A pair
  // with an end of class area or other leaves the count, as in the seed
  // survival condition: stage finalize turns that end into a topic.
  let heldCached: { pre: string; dep: string }[] | undefined;
  const held = () =>
    heldCached ??= (() => {
      const alias = loadAliasesCollapsed();
      const rows = readTable(SEEDS).filter((r) => r.holdout);
      const out = rows.map((r) => ({
        pre: alias.get(r.src_id) ?? r.src_id,
        dep: alias.get(r.dst_id) ?? r.dst_id,
      })).filter((p) =>
        p.pre !== p.dep && !topicIds().has(p.pre) && !topicIds().has(p.dep)
      );
      if (!out.length) {
        throw new Error(
          `${SEEDS.path}: expected held-out pairs (holdout 1) between two skills that are not of class area or other, received ${rows.length} held-out rows and none counted. Check heldOut (lib.ts), then rerun: deno run -A pipeline.ts seed-edges, and every later stage.`,
        );
      }
      return out;
    })();

  let crosswalkCached: Map<string, string[]> | undefined;
  const crosswalk = () => crosswalkCached ??= readCrosswalk();

  // Every 45th skill with an occupation at band 11 or above, so that
  // `above()` stays inside the 30 s limit.
  let occCached: StatusSkill[] | undefined;
  const occ = () =>
    occCached ??= skills().filter((s) => s.occupations.length && s.band >= 11)
      .filter((_, i) => i % 45 === 0);

  const conditions: [string, () => number | Promise<number>][] = [
    ["The prereq graph is a DAG, and every prereq names another skill.", () => {
      const ss = skills();
      const ids = new Set(ss.map((s) => s.id));
      const ordered = new Set(order());
      let bad = 0;
      for (const s of ss) {
        for (const p of s.prereqs) {
          if (p === s.id || !ids.has(p) || !ordered.has(s.id)) bad++;
        }
      }
      return grade(bad / edgeCount(), 0, 1);
    }],
    // NOTE: A spine row of class area or other does not count: stage
    // finalize keeps every ESCO concept, skill groups and area skills
    // included, and every O*NET element as a hierarchy row (spineRow,
    // prereq.ts), and this reads the same predicate. Alternative: count every
    // row. It fails each build on the spine by design.
    [
      "No skills.tsv row outside the ESCO spine is a skill of class area or other.",
      () => {
        const rows = new Map(tagged().map((r) => [r.id, r]));
        const rest = skills().filter((s) => {
          const r = rows.get(s.id);
          if (!r) {
            throw new Error(
              `${SKILLS_OUT.path}: expected skill "${s.id}" in ${TAGGED_DEDUPED.path}, received none. ${
                rerun(SKILLS_OUT.path)
              }`,
            );
          }
          return !spineRow(r);
        });
        return grade(
          rest.filter((s) => topicIds().has(s.id)).length / rest.length,
          0,
          1,
        );
      },
    ],
    ["At most 5 skills share an embedding.", () => {
      const { ids, emb } = loadRawEmbeddings();
      const groups = new Map<string, number>();
      for (let i = 0; i < ids.length; i++) {
        const k = [0, 1, 2].map((j) => emb[i * EMBED_DIM + j].toFixed(4))
          .join("_");
        groups.set(k, (groups.get(k) ?? 0) + 1);
      }
      // A spread of 390k counts overflows the call stack.
      let most = 0;
      for (const n of groups.values()) most = Math.max(most, n);
      return grade(most, 5, Math.max(ids.length, 6));
    }],
    // REVIEW: One check, the rule stage prereq's purge applies: every row
    // names skills of this build, and every pick sits below its skill. It
    // fails when difficulty reruns after prereq. Alternative: keep "Under 8% of
    // LLM prereq picks sit above their skill's difficulty". The purge re-asks
    // those picks, and candidates are all easier, so it could not fail.
    [
      "Every 5_prereqs.tsv row names skills of the current difficulty stage, each pick easier than its skill.",
      () => {
        const d = readDifficulty();
        const rows = readTable(PREREQS);
        const stale = rows.filter((r) =>
          !d.has(r.skill) ||
          r.picks.some((p) => !easier(d.get(p), d.get(r.skill)))
        );
        return grade(stale.length / rows.length, 0, 1);
      },
    ],
    // A wrong edge lifts every skill above it. Stage finalize caps the lift
    // (LIFT_CAP) and drops each edge it cannot order, so many drops mean noisy
    // edges.
    ["Under 10% of postproc edges drop in the chain lift.", () => {
      const m = byId();
      const all = readTable(EDGES);
      const edges = all.filter((e) =>
        !topicIds().has(e.skill_id) && !topicIds().has(e.prereq_id)
      );
      if (all.length && !edges.length) {
        throw new Error(
          `expected postproc edges outside skills of class area or other, received none: ${TESTABLE.path} puts an end of each of the ${all.length} edges in ${EDGES.path} in class area or other. ${
            rerun(TESTABLE.path)
          }`,
        );
      }
      const gone = edges.filter((e) =>
        !m.get(e.skill_id)?.prereqs.includes(e.prereq_id)
      );
      return grade(gone.length / edges.length, 0.10, 1);
    }],
    ["Under 10% of seed edges put the prereq in a higher band.", () => {
      const m = byId();
      const both = seeds().filter((e) => m.has(e.pre) && m.has(e.dep));
      const bad = both.filter((e) => m.get(e.pre)!.band > m.get(e.dep)!.band);
      return grade(bad.length / both.length, 0.10, 1);
    }],
    // A transitively reduced DAG drops a seed edge that a path implies: the
    // path keeps the seed's order, so the seed counts as kept.
    // Stage postproc drops a subject area's edges on purpose, seeds included,
    // and stage finalize each edge through a skill of class area or other.
    ["At least 80% of seed edges survive into skills.tsv.", () => {
      const graded = seeds().filter((e) => !areaEdge()(e.dep, e.pre));
      const all = graded.filter((e) =>
        !topicIds().has(e.dep) && !topicIds().has(e.pre)
      );
      if (graded.length && !all.length) {
        throw new Error(
          `expected seed edges outside skills of class area or other, received none: ${TESTABLE.path} puts an end of each of the ${graded.length} seed edges in ${SEEDS.path} in class area or other. ${
            rerun(TESTABLE.path)
          }`,
        );
      }
      const kept = all.filter((e) => above()(e.dep).has(e.pre));
      return grade(kept.length / all.length, 0.8, 0);
    }],
    [
      "At least 95% of skills sit at or above every transitive prereq's band.",
      () => {
        const m = byId();
        const maxAbove = new Map<string, number>();
        let withPrereqs = 0, clean = 0;
        for (const id of order()) {
          const s = m.get(id)!;
          let top = -Infinity;
          for (const p of s.prereqs) {
            const ps = m.get(p);
            // The DAG condition grades a dangling prereq.
            if (!ps || p === id) continue;
            top = Math.max(top, ps.band, maxAbove.get(p) ?? -Infinity);
          }
          maxAbove.set(id, top);
          if (!s.prereqs.length) continue;
          withPrereqs++;
          if (top <= s.band) clean++;
        }
        return grade(clean / withPrereqs, 0.95, 0);
      },
    ],
    ["Under 20% of skills have no prereqs and no dependents.", () => {
      const used = usedAsPrereq();
      const alone = skills().filter((s) =>
        !s.prereqs.length && !used.has(s.id)
      );
      return grade(alone.length / skills().length, 0.2, 1);
    }],
    ["Under 20% of skills are roots.", () => {
      const used = usedAsPrereq();
      const roots = skills().filter((s) => !s.prereqs.length && used.has(s.id));
      return grade(roots.length / skills().length, 0.2, 1);
    }],
    [
      "Difficulty agrees with grade anchors: Kendall τ above 0.5.",
      () => grade(stat("kendall_tau_vs_anchor"), 0.5, 0),
    ],
    [
      "Under 5% of grade-anchored skills miss their band by more than 5.",
      () =>
        grade(
          stat("grade_band_inversions") / stat("grade_anchored_skills"),
          0.05,
          1,
        ),
    ],
    // REVIEW: Two anchors in one band count as a tie (seed_anchor_ties), not a
    // conflict. Alternative: count ties too. Then a grade-3 standard that
    // builds towards another grade-3 standard fails the condition, and only
    // half-grade bands could pass it.
    // TODO: You: Seed pairs fit the grade anchors: under 1% conflict. Fact (8
    // Dec): 258 of 7,135 (3.6%) conflict. Leaving out each pair with an area
    // or other skill leaves 129 of 4,729 (2.7%). Of those 129, a wrong anchor
    // causes 81: the lowest merged grade tag sets the band, so a true pair
    // whose grade ranges overlap fails by one band (learningcommons 41). A
    // broad skill before its own sub-skill causes 27 (foundation 22), a
    // reversed source pair 13, courses 3. Every anchor rule tried (median,
    // mode, drop a lone low tag, a free band between lowest and highest
    // grade) raises the count to 167–342. Counting a failed pair as a tie
    // when the dependent's highest grade band reaches the prereq's anchor
    // leaves 54 (1.14%). Scripts: build files only, replay of graph.ts
    // stageDifficulty greedy pass.
    //   1. Fix the 13 reversed source pairs (opensalt_grade 11).
    // NOTE: Stage status runs the greedy pass of stage difficulty again,
    // without the pairs that have a skill of class area or other: stage
    // finalize turns such a skill into a topic, so the pair never reaches
    // skills.tsv. Stage prereq writes the classes after stage difficulty, so
    // stage difficulty cannot leave them out. Alternative: stage difficulty
    // writes each failed pair, and status drops the area/other ones. It reads
    // 57 of 4,729, not 54, because the left-out pairs still took bands in the
    // pass and pushed other pairs out.
    // TODO: You: the seed count left out area/other pairs and counts overlap pairs as ties since 8 Dec (your choice): it now passes pairs it failed before.
    [
      "Under 1% of seed pairs fail to fit bands 1–20 around the anchors.",
      () => {
        const diff = readTable(DIFFICULTY);
        const idx = new Map(diff.map((r, i) => [r.id, i]));
        const tags = new Map(
          tagged().map((r) => [r.id, r.tags]),
        );
        const fixed = diff.map((r) => r.anchored ? r.difficulty : 0);
        const top = diff.map((r, i) => {
          if (!fixed[i]) return 0;
          const t = tags.get(r.id);
          if (t === undefined) {
            throw new Error(
              `${DIFFICULTY.path}: expected each skill id in ${TAGGED_DEDUPED.path}, received "${r.id}". ${
                rerun(DIFFICULTY.path)
              }`,
            );
          }
          return gradeTop(t) ?? fixed[i];
        });
        // Aliases map some seed pairs to one pair of skills: count it once.
        // An expert source outranks a course catalog, as in fitSeeds.
        const byKey = new Map<
          string,
          { si: number; di: number; course: boolean; counted: boolean }
        >();
        for (const { pre, dep, source } of seeds()) {
          const si = idx.get(pre), di = idx.get(dep);
          if (si === undefined || di === undefined) {
            throw new Error(
              `${SEEDS.path}: expected both ids of seed pair ${pre} > ${dep} in ${DIFFICULTY.path}, received no row for ${
                si === undefined ? pre : dep
              }. ${rerun(DIFFICULTY.path)}`,
            );
          }
          const key = `${si}>${di}`;
          const old = byKey.get(key);
          const course = source === "courses";
          if (old) old.course &&= course;
          else {
            byKey.set(key, {
              si,
              di,
              course,
              counted: !topicIds().has(pre) && !topicIds().has(dep),
            });
          }
        }
        const pairs = [...byKey.values()];
        const counted = pairs.filter((p) => p.counted).length;
        if (!counted) {
          throw new Error(
            `${SEEDS.path}: expected seed pairs between two skills that are not of class area or other, received ${pairs.length} unique pairs and none counted: ${
              pairs.length
                ? "every pair touches an area or other skill"
                : "the file holds no seed pairs"
            }. Check stage seed-edges and the classes of stage prereq (${TESTABLE.path}), then rerun: deno run -A pipeline.ts`,
          );
        }
        const fit = fitSeeds(fixed, top, pairs);
        return grade(fit.conflicts.length / counted, 0.01, 1);
      },
    ],
    [
      "Under 1% of seed pairs sit inside a cycle.",
      () => grade(stat("seed_cycle_pairs") / stat("seed_pairs"), 0.01, 1),
    ],
    ["Under 0.1% of source titles drop for an empty key or slug.", () =>
      grade(
        (stat("empty_key_drops", "1_stats.json") +
          stat("empty_slug_drops", "1_stats.json")) /
          stat("raw_rows", "1_stats.json"),
        0.001,
        0.01,
      )],
    // REVIEW: This check is narrower now. It leaves out rows from frameworks
    // that grade no item (SCED, Praxis, nursing: about 2,200 of 11,594 rows),
    // so it reads 99% where every OpenSALT row reads about 80%. isChildOf
    // inheritance added only a few hundred grades. Alternative: keep every
    // row. Then it stays red until those rows get grades their source does
    // not give.
    [
      "At least 95% of OpenSALT skills from graded frameworks carry a grade tag.",
      () => {
        const rows = listRows().filter((r) =>
          r.sources.split(",").includes("opensalt") &&
          (/(^|,)grade:/.test(r.tags) ||
            !/(^|,)opensalt:ungraded-framework(,|$)/.test(r.tags))
        );
        const tagged = rows.filter((r) => /(^|,)grade:/.test(r.tags));
        return grade(tagged.length / rows.length, 0.95, 0);
      },
    ],
    [
      "No anomalous hub (holiday retells, SCED catalog) has over 200 dependents.",
      () => {
        const indeg = new Map<string, number>();
        for (const s of skills()) {
          for (const p of s.prereqs) indeg.set(p, (indeg.get(p) ?? 0) + 1);
        }
        const worst = Math.max(
          0,
          ...[...indeg].filter(([id]) => ANOMALOUS_HUB_RE.test(id)).map((
            [, n],
          ) => n),
        );
        return grade(worst, 200, Math.max(skills().length, 201));
      },
    ],
    ["No language skill has another language as a prereq.", () => {
      let bad = 0;
      for (const s of skills()) {
        const ls = langTokenOf(s.id);
        if (!ls) continue;
        for (const p of s.prereqs) {
          const lp = langTokenOf(p);
          if (lp && lp !== ls) bad++;
        }
      }
      return grade(bad / edgeCount(), 0, 1);
    }],
    // TODO: Every skill id stays under the 80-character slug cap. Fact (28
    // Nov): 8 ids carry a hex suffix, all Skills England statements
    // (`apply-the-principles-of-ome-to-achieve-the-required-explosive-effect-
    // for-b09639`). A rerun of enrich asked 12 summaries again and rejected 8.
    // Fact (8 Dec): one hex id remains,
    // `use-products-techniques-methods-and-equipment-for-spraying-complex-
    // shapes-ba1b14`. Its summary prompt ends with stop_reason "refusal" and
    // no text on two runs; the API, not isSummary, rejects it.
    //   1. Send each prompt that ends in "refusal" again to the next larger
    //      model, in resumableClaude (lib.ts). Rerun enrich (1 prompt), then
    //      rebuild from stage list.
    [
      "No skill has a hex-overflow id, a junk topic, or a hex-overflow occupation.",
      () => {
        const hex = /-[a-f0-9]{6}$/;
        // "stonemason-stone-facade" ends in six hex letters. A suffix with no
        // digit counts only on a long slug: slugify cuts near 80, and the
        // shortest hashed occupation of 28 Nov has 69 characters. A shorter
        // slug with a hash of six letters passes unseen.
        // NOTE: A topic that is a skill id, a row's or one of class area or
        // other, skips isJunkTopic: the regex targets tag slugs, and slugify
        // already checked skill ids. ESCO broader concepts reach topics this
        // way ("maintaining-operational-records"). Alternative: drop such
        // topics in finalize. It deletes real skills ("accounting-records")
        // and ESCO hierarchy pairs to keep this condition green.
        const hashed = (o: string) =>
          hex.test(o) && (/\d/.test(o.slice(-6)) || o.length >= 69);
        const rowIds = new Set(skills().map((s) => s.id));
        const junk = skills().filter((s) =>
          (s.id.length >= 70 && hex.test(s.id)) ||
          s.topics.some((t) =>
            !topicIds().has(t) && !rowIds.has(t) && isJunkTopic(t)
          ) ||
          s.occupations.some(hashed)
        );
        return grade(junk.length / skills().length, 0, 1);
      },
    ],
    // REVIEW: data/_sanity.tsv holds 23 skills across subjects, each with the
    // grades where a learner first meets it. Claude wrote the ranges from its
    // sense of curricula, after it saw each skill's band, and cited standard
    // codes from memory. Correct any row, then drop this prefix. Do not tune a
    // stage to the list; it is the check, not the target. Alternative: no
    // sanity goal, and judge the band fix by eye on the overview page. When
    // area skills became topics, each area id gave way to a testable skill on
    // the same subject, picked by meaning and not by band.
    // TODO: A skill's band says when a typical learner can first learn it. Decision (you, 11 Nov): no college-level anchors. Decision (you, 20
    // Nov): trust CSP's anchors. Fact (8 Dec): fit 9/23 (goal 80%). No shared
    // cause covers most misses:
    // - 7 misses (deliver-a-speech, spreadsheets, first-aid,
    //   record-transactions, budgeting, manage-personal-finances,
    //   chemical-reactions) sit in band 11 or 12: 30% of anchors carry the
    //   span grade:09.10.11.12, and the lowest-grade rule pins each at grade 9.
    //   Band 11 holds 144k of 411k skills. Rejected: no anchor for a 9–12
    //   span. Offline it fits 11/23 against 10/23, but grade inversions rise
    //   from 2.5% to 4.1%, and PAV moves the pile to bands 12–13.
    // - 4 rows contradicted the skill's own source grade tags, and now admit
    //   them (you, 8 Dec), so fit is 13/23:
    //   reading-comprehension band 2 (CSP grade K), probability band 3 (CSP
    //   1–3), identify-the-food-groups band 3 (tag 1), pythagorean-theorem
    //   band 9 (tag 7).
    // - drawing band 9: topic `mechanical-drawing` gives technical-drawing
    //   anchors (topic `TODO:` in graph.ts stageTag).
    // - grammar band 12: course seed morphology → grammar from a college
    //   linguistics catalog (course-seed `TODO:` in sources.ts).
    // - machine-learning band 12: no anchors above grade 12 (11 Nov).
    //   1. Find a band rule for the 9–12 span that keeps inversions under
    //      3%: for example, the span anchors at its mean grade only when the
    //      skill's topic pool holds no grade 9 anchor.
    // TODO: You: data/_sanity.tsv widened 4 rows to their source grades on 8
    // Dec (your choice): the check now passes bands it failed before.
    ["At least 80% of the sanity skills sit in their expected band.", () => {
      const path = "data/_sanity.tsv";
      const rows = readTsv(path);
      const [iId, iFrom, iTo] = ["id", "grade_from", "grade_to"].map((c) =>
        col(rows, c, path)
      );
      const m = byId();
      // Band = grade + 2: K is band 2, grade 12 band 14.
      const band = (g: string) => (g === "K" ? 0 : Number(g)) + 2;
      const fit = rows.slice(1).filter((r, k) => {
        const s = m.get(r[iId]);
        if (!s) {
          throw new Error(
            `${path}:${k + 2}: expected a skill id in skills.tsv, received "${
              r[iId]
            }". A rename moved it: put its new id in the file.`,
          );
        }
        return band(r[iFrom]) <= s.band && s.band <= band(r[iTo]);
      });
      return grade(fit.length / (rows.length - 1), 0.8, 0);
    }],
    [
      `No subject area (the id of a topic of ${SUBJECT_MIN}+ skills) is a prereq of a skill inside it.`,
      () => {
        const bad = skills().filter((s) =>
          s.prereqs.some((p) => areaEdge()(s.id, p))
        );
        return grade(bad.length / skills().length, 0, 1);
      },
    ],
    [
      "Addition is a transitive prereq of multiplication.",
      () => above()("multiplication").has("addition") ? 1 : 0,
    ],
    [
      "Spot checks pass: known tags present, known false prereqs absent.",
      () => {
        const m = byId();
        const has = (id: string, p: string) => m.get(id)?.prereqs.includes(p);
        const js = m.get(
          "create-a-simple-computer-application-program-using-javascript-and-html",
        );
        const bio = m.get("cell-division");
        const add = m.get("addition"), calc = m.get("calculate-derivatives");
        const checks = [
          !!js &&
          (js.occupations.some((o) => o.includes("software-developer")) ||
            js.topics.some((t) => t.includes("programming"))),
          !!bio && (bio.occupations.some((o) => o.includes("biologist")) ||
            bio.topics.some((t) => t.includes("biology"))),
          !!add && !!calc && add.band <= calc.band,
          !has(
            "describe-consequences-of-following-rules",
            "antisocial-personality-disorder",
          ),
          !has(
            "distinguish-lumber-categories",
            "pack-fragile-items-for-transportation",
          ),
          !has(
            "weigh-products-or-estimate-weight",
            "use-measures-of-dispersion",
          ),
        ];
        return grade(checks.filter((c) => !c).length / checks.length, 0, 1);
      },
    ],
    // The list test sees a sample of CSP sets; this sees every row.
    [
      "No list title has a junk prefix, emphasis, a short code:* tag, or double-encoded UTF-8.",
      () => {
        const rows = listRows();
        const d = listDefects(rows);
        const bad = Object.values(d).reduce((n, b) => n + b.length, 0);
        if (bad) {
          console.error(
            `list defects: ${
              Object.entries(d).filter(([, b]) => b.length).map(([k, b]) =>
                `${k} ${b.length} (${JSON.stringify(b[0]).slice(0, 80)})`
              ).join(", ")
            }`,
          );
        }
        return grade(bad / rows.length, 0, 1);
      },
    ],
    ...expertSources.flatMap(([who, expert]) =>
      [
        [
          `Enough ${who.toLowerCase()} prereq pairs resolve to skills to grade them.`,
          async () =>
            grade((await expert()).positives, EXPERT_MIN_POSITIVES, 0),
        ],
        [
          `${who} prereq edges have precision above the floor.`,
          async () => {
            const r = await expert();
            return grade(r.hits / r.predicted, EXPERT_PRECISION_FLOOR, 0);
          },
        ],
        [
          `${who} prereq pairs have recall above the floor.`,
          async () => {
            const r = await expert();
            return grade(r.recovered / r.positives, EXPERT_RECALL_FLOOR, 0);
          },
        ],
      ] as [string, () => Promise<number>][]
    ),
    // The live condition and the two `TODO:` conditions below share one
    // sample, `occ` (above).
    [
      "At least 95% of occupational skills reach a skill in band 2 or below.",
      () => {
        const m = byId();
        const reach = occ().filter((s) =>
          [...above()(s.id)].some((p) => m.get(p)!.band <= 2)
        );
        return grade(reach.length / occ().length, 0.95, 0);
      },
    ],
    // ---------- ESCO spine evals (readme TODO, step 2) ----------
    // NOTE: The parent links form a forest: no row is its own ancestor, and
    // every parent names a row. Pass at 0 defects: a cycle breaks every
    // ancestor walk, so no share of them is safe.
    ["`parent` forms a forest.", () => {
      const m = spineById();
      const bad = spine().filter((s) => {
        const seen = new Set([s.id]);
        for (let p = s.parent; p; p = m.get(p)!.parent) {
          if (!m.has(p) || seen.has(p)) return true;
          seen.add(p);
        }
        return false;
      });
      if (bad.length) {
        console.error(
          `parent: ${bad.length} rows reach a missing row or a cycle, first ${
            bad[0].id
          }`,
        );
      }
      return grade(bad.length / spine().length, 0, 1);
    }],
    // NOTE: Pass at 0 refs on two rows: a ref on two rows means two rows hold
    // one source item, so a merge failed. A ref on a row and on a rejection
    // counts too. A tag ref of stage certatlas instead sits on the rows of its
    // targets: on at least one, on at most one per target, and a Cert Atlas
    // objective on no rejection besides. A tagged Lightcast certification
    // keeps its rejection of stage list: it is still no row.
    ["Each source ref sits on one row.", () => {
      const tags = certTags();
      const n = new Map<string, number>();
      const onRows = new Map<string, number>();
      for (const r of spine().flatMap((s) => s.refs)) {
        const m = tags.has(r) ? onRows : n;
        m.set(r, (m.get(r) ?? 0) + 1);
      }
      for (const r of rejected()) {
        if (!tags.has(r) || r.startsWith("certatlas:")) {
          n.set(r, (n.get(r) ?? 0) + 1);
        }
      }
      for (const [r, ts] of tags) {
        const k = onRows.get(r) ?? 0;
        // One more than any item ref may hold: a defect.
        n.set(r, k >= 1 && k <= ts.length ? (n.get(r) ?? 0) + 1 : 2);
      }
      const twice = [...n].filter(([, k]) => k > 1);
      if (twice.length) {
        console.error(
          `refs: ${twice.length} refs sit on two rows or rejections, first ${
            twice[0][0]
          }`,
        );
      }
      return grade(twice.length / n.size, 0, 1);
    }],
    // NOTE: Pass at 100%: a rejection with a reason counts as landed, so
    // nothing excuses an item that vanishes. The standards are the items that
    // stage list read: refs of 1_skills.tsv and its rejections. Alternative:
    // read each standard from data/. CSP alone takes most of a minute to
    // gunzip, past the 30 s limit of this stage. So each condition also
    // compares, per source, the refs that stage list read (read_refs,
    // 1_stats.json) with the refs on its rows and rejections: a drop inside
    // stage list shows there.
    ...([
      [
        "ESCO skills",
        ["esco"],
        () =>
          readCsvCols(ESCO_SKILLS, ["conceptUri"]).map(
            ([u], k) => escoRef(u, `${ESCO_SKILLS}:${k + 2}`),
          ),
      ],
      [
        "ESCO skill groups",
        ["esco"],
        () =>
          readCsvCols(ESCO_GROUPS, ["conceptUri"]).map(
            ([u], k) => escoRef(u, `${ESCO_GROUPS}:${k + 2}`),
          ),
      ],
      ["O*NET tasks, tools, and technologies", ["onet"], () => [
        ...readTsvCols(ONET_TASKS, ["Task ID"]).map(([t]) => `onet:${t}`),
        ...readTsvCols(ONET_TOOLS, ["Commodity Code"]).map(([c]) =>
          `onet:tool/${c}`
        ),
        ...readTsvCols(ONET_TECH, ["Example"]).flatMap(([e]) =>
          e.trim() ? [onetTechRef(e.trim().toLowerCase())] : []
        ),
      ]],
      ["DigComp outcomes", ["digcomp"], () => {
        const j = readJson(DIGCOMP) as { "@graph"?: Record<string, unknown>[] };
        if (!Array.isArray(j?.["@graph"])) {
          throw new Error(
            `${DIGCOMP}: expected a JSON-LD object with an @graph array, received keys ${
              JSON.stringify(Object.keys(j ?? {}))
            }. Re-download it: deno run -A data/download.ts`,
          );
        }
        return j["@graph"].filter((n) => n["@type"] === "LearningOutcome")
          .map((n) => `digcomp:${n["@id"]}`);
      }],
      ["O*NET elements and DWAs", ["onet"], () => [
        ...new Set(
          ONET_RATED.flatMap((f) =>
            readTsvCols(f, ["Element ID"]).map(([e]) => `onet:${e}`)
          ),
        ),
        ...readTsvCols(ONET_DWAS, ["DWA ID"]).map(([d]) => `onet:${d}`),
      ]],
      ["Lightcast skills", ["lightcast"], () => {
        const j = readJson(LIGHTCAST) as { data?: { id?: unknown }[] };
        if (!Array.isArray(j?.data)) {
          throw new Error(
            `${LIGHTCAST}: expected {"data": [skill, …]}, received keys ${
              JSON.stringify(Object.keys(j ?? {}))
            }. Re-download it: deno run -A data/download.ts`,
          );
        }
        return j.data.map((x) => `lightcast:${x.id}`);
      }],
      // Stage list reads no Cert Atlas file: stage certatlas tags rows.
      ["Cert Atlas objectives", [], objectiveRefs],
      [
        "standards (CSP, Learning Commons, OpenSALT, Oak, BNCC, Skills England)",
        STANDARDS,
        () =>
          [...listed().refs].filter((r) =>
            STANDARDS.includes(r.slice(0, r.indexOf(":")))
          ),
      ],
    ] as [string, string[], () => string[]][]).map((
      [what, sources, universe],
    ): [string, () => number] => [
      `Every one of the ${what} lands on a row or on a rejection with a reason.`,
      () => {
        const all = new Set(universe());
        const lost = [...all].filter((r) => !landed().has(r));
        if (lost.length) {
          console.error(
            `${what}: ${lost.length} of ${all.size} land nowhere, first ${
              lost.slice(0, 3).join(", ")
            }`,
          );
        }
        let read = 0, kept = 0;
        for (const src of sources) {
          const r = readRefs()[src];
          if (r === undefined) {
            throw new Error(
              `${BUILD}/1_stats.json: expected read_refs.${src}, the count of ${src} refs that stage list read, received none. ${
                rerun(SKILL_LIST.path)
              }`,
            );
          }
          const k = listed().bySource.get(src) ?? 0;
          if (k > r) {
            throw new Error(
              `${SKILL_LIST.path}: expected at most the ${r} ${src} refs that stage list read (read_refs, 1_stats.json) on its rows and rejections, received ${k}. The files come from two runs: ${
                rerun(SKILL_LIST.path)
              }`,
            );
          }
          read += r;
          kept += k;
        }
        if (kept < read) {
          console.error(
            `${what}: stage list read ${read} refs (read_refs, 1_stats.json), and its rows and rejections hold ${kept}`,
          );
        }
        return Math.min(
          grade(1 - lost.length / all.size, 1, 0),
          read ? grade(kept / read, 1, 0) : 1,
        );
      },
    ]),
    // NOTE: Pass at 100%: stage finalize keeps a row, or moves its refs to its
    // rejections with a reason, so a ref that lands on neither is lost.
    [
      "Every ref on a 3b_tagged_deduped.tsv row lands on a skills.tsv row or a rejection of stage finalize.",
      () => {
        const out = new Set([
          ...skills().flatMap((s) => s.refs),
          ...readTable(FINAL_REJECTED).map((r) => r.ref),
        ]);
        const all = new Set(tagged().flatMap((r) => r.refs));
        const lost = [...all].filter((r) => !out.has(r));
        if (lost.length) {
          console.error(
            `finalize: ${lost.length} of ${all.size} refs of ${TAGGED_DEDUPED.path} land nowhere, first ${
              lost.slice(0, 3).join(", ")
            }`,
          );
        }
        return grade(1 - lost.length / all.size, 1, 0);
      },
    ],
    // NOTE: Pass at 100%: the spine takes `parent` from this very hierarchy,
    // so a lost pair is a bug, not noise. A concept with two broader concepts
    // keeps only one as its parent; its other pair holds when that concept is
    // an ancestor through `parent`, or a topic of the row (escoParents,
    // prereq.ts).
    ["Each ESCO broader pair stays an ancestor pair or a topic.", () => {
      const m = spineById();
      let pairs = 0, kept = 0;
      for (const [c, bs] of escoBroader()) {
        for (const b of bs) {
          pairs++;
          const rc = escoRow().get(c), rb = escoRow().get(b.ref);
          if (!rc || !rb) continue;
          if (m.get(rc)!.topics.includes(rb)) {
            kept++;
            continue;
          }
          for (let p = m.get(rc)!.parent, k = 0; p && k < 100; k++) {
            if (p === rb) {
              kept++;
              break;
            }
            p = m.get(p)?.parent ?? "";
          }
        }
      }
      console.error(
        `ESCO broader: ${kept}/${pairs} pairs are ancestor pairs or topics`,
      );
      return grade(kept / pairs, 1, 0);
    }],
    // NOTE: Pass at 80% of (crosswalk pair, essential ESCO skill): an O*NET
    // element topic of the skill's row rates importance 3 or more. Not 100%: a
    // broadMatch pair joins a wider O*NET occupation, and ESCO and O*NET rate
    // different labour markets. Stage onet picks the topics from the O*NET
    // occupations whose DWAs, tasks, tools, and technologies map onto the
    // skill, and never reads the crosswalk's ratings, so this grades the
    // mapping. Only a skill with an element topic counts.
    // NOTE: Score 0 when under CROSSWALK_FLOOR of all (crosswalk pair,
    // essential ESCO skill) pairs grade: a few graded pairs say nothing of the
    // mapping. Alternative: no floor. Then a build whose element topics cover
    // a handful of skills passes on them alone.
    [
      "An O*NET element topic of each essential ESCO skill rates importance 3+ for 80% of crosswalk occupation pairs.",
      () => {
        const im = new Map<string, number>();
        for (const f of ONET_RATED) {
          for (
            const [code, el, scale, v] of readTsvCols(f, [
              "O*NET-SOC Code",
              "Element ID",
              "Scale ID",
              "Data Value",
            ])
          ) if (scale === "IM") im.set(`${code}\t${el}`, Number(v));
        }
        const rated = new Set([...im.keys()].map((k) => k.split("\t")[1]));
        const m = spineById();
        // The rated O*NET elements of each row.
        const elementsOf = (id: string) =>
          (m.get(id)?.refs ?? []).flatMap((r) =>
            r.startsWith("onet:") && rated.has(r.slice(5)) ? [r.slice(5)] : []
          );
        const essential = new Map<string, string[]>();
        for (
          const [occ, rel, skill] of readCsvCols(ESCO_OCC_SKILLS, [
            "occupationUri",
            "relationType",
            "skillUri",
          ])
        ) {
          if (rel !== "essential") continue;
          (essential.get(occ) ?? essential.set(occ, []).get(occ)!).push(skill);
        }
        let n = 0, hits = 0, total = 0;
        for (const [occ, codes] of crosswalk()) {
          for (const skill of essential.get(occ) ?? []) {
            const row = escoRow().get(escoRef(skill, ESCO_OCC_SKILLS));
            const els = (row ? m.get(row)!.topics : []).flatMap(elementsOf);
            for (const code of codes) {
              total++;
              const vs = els.flatMap((e) => im.get(`${code}\t${e}`) ?? []);
              if (!vs.length) continue;
              n++;
              if (Math.max(...vs) >= 3) hits++;
            }
          }
        }
        console.error(
          `crosswalk: ${crosswalk().size} ESCO URIs; ${hits}/${n} (pair, essential skill) with a rated O*NET element topic rate 3+`,
        );
        if (n < CROSSWALK_FLOOR * total) {
          console.error(
            `crosswalk: ${n} of ${total} (crosswalk pair, essential ESCO skill) grade, under the floor of ${
              CROSSWALK_FLOOR * 100
            }%: too few essential skills have a rated O*NET element topic. Check stage onet's element topics.`,
          );
          return 0;
        }
        return grade(hits / n, 0.8, 0);
      },
    ],
    // NOTE: Pass at 90% of O*NET DWAs on an ESCO row (same) or on a row whose
    // parent is an ESCO row (child), fail at 50%. ESCO's skills pillar spans
    // the work of every occupation, and "child" takes any narrower activity,
    // so a DWA with no ESCO place points at a retrieval miss or a wrong
    // judge. The 10% leaves room for US work that ESCO leaves out.
    // Alternative: 100%, as for coverage. Then one DWA outside ESCO's scope
    // fails the build.
    [
      "At least 90% of O*NET DWAs map onto an ESCO concept (same or child).",
      () => {
        const m = spineById();
        const esco = (id: string) =>
          m.get(id)?.refs.some((r) => r.startsWith("esco:")) ?? false;
        const rowOf = new Map(
          spine().flatMap((s) => s.refs.map((r) => [r, s] as const)),
        );
        const dwas = readTsvCols(ONET_DWAS, ["DWA ID"]).map(([d]) =>
          `onet:${d}`
        );
        const mapped = dwas.filter((d) => {
          const s = rowOf.get(d);
          return s !== undefined && (esco(s.id) || esco(s.parent));
        });
        console.error(`DWAs: ${mapped.length}/${dwas.length} map onto ESCO`);
        return grade(mapped.length / dwas.length, 0.9, 0.5);
      },
    ],
    // NOTE: Pass at 95% of the Lightcast refs on the spine on an ESCO row
    // (same) or on a row with a parent (child, or same as an O*NET row that
    // stage onet put under ESCO), fail at 50%. Stage lightcast offers ESCO
    // skill groups and ISCED-F fields in every prompt, and some group holds any
    // skill, so a skill with no place points at a retrieval miss, a wrong
    // judge, or a name that is no skill. The 5% leaves room for those names.
    // Alternative: 90%, as for DWAs. Their prompts offer no groups. A ref
    // that Claude refused drops with its row (DEDUPE_REJECTED) and counts as
    // not mapped.
    [
      "At least 95% of Lightcast skills map onto the spine (same or child).",
      () => {
        let n =
          readTable(DEDUPE_REJECTED).filter((r) =>
            r.reason === "claude-refused" && r.ref.startsWith("lightcast:")
          ).length;
        let mapped = 0;
        // A tagged certification (stage certatlas) is no Lightcast skill.
        const tags = certTags();
        for (const s of spine()) {
          const k = s.refs.filter((r) =>
            r.startsWith("lightcast:") && !tags.has(r)
          ).length;
          n += k;
          if (s.parent || s.refs.some((r) => r.startsWith("esco:"))) {
            mapped += k;
          }
        }
        console.error(`Lightcast: ${mapped}/${n} refs map onto the spine`);
        return grade(mapped / n, 0.95, 0.5);
      },
    ],
    // NOTE: Pass at 90% of Cert Atlas objectives on at least one row, fail
    // at 50%, as for DWAs: the ESCO skills and the O*NET and Lightcast rows
    // under them span the work of every occupation, so an objective that tags
    // nothing points at a retrieval miss or a strict judge. The 10% leaves
    // room for objectives that test no skill (exam logistics, "Overview") and
    // for the copies with no Latin letter. A rejected objective counts as not
    // tagged. Alternative: 100%, as for coverage. Coverage already counts
    // each rejection as landed; this condition grades the judge.
    [
      "At least 90% of Cert Atlas objectives tag a row.",
      () => {
        const on = new Set(
          spine().flatMap((s) =>
            s.refs.filter((r) => r.startsWith("certatlas:"))
          ),
        );
        const all = objectiveRefs();
        const tagged = all.filter((r) => on.has(r)).length;
        console.error(
          `Cert Atlas: ${tagged}/${all.length} objectives tag a row`,
        );
        return grade(tagged / all.length, 0.9, 0.5);
      },
    ],
    // NOTE: Pass when 80% of the tagged Cert Atlas objectives sit under the
    // home branch of their exam, fail at 50%. A branch is the ancestor one
    // level below an ESCO root (skills, knowledge, transversal, language):
    // "working with computers", or ISCED-F field "information and
    // communication technologies". An exam's home branch under each root is
    // the branch that most of its objectives reach there, so CompTIA A+ may
    // sit under one skills branch and one knowledge branch, and an objective
    // that lands under cooking fails. An objective passes when one of its
    // rows sits under the home branch of that row's root. One parent walk per
    // tagged row keeps it cheap. Alternative: one home branch per exam. An
    // exam then fails for testing both the skill and the knowledge side of
    // one subject. Alternative: the root alone. Four roots tell nothing apart.
    [
      "At least 80% of tagged Cert Atlas objectives sit under the home ESCO branch of their exam.",
      () => {
        const m = spineById();
        // The root and the branch of a row: its two topmost ancestors.
        const place = (id: string) => {
          const chain = [id];
          for (let p = m.get(id)?.parent ?? ""; p; p = m.get(p)?.parent ?? "") {
            chain.push(p);
            if (chain.length > 100) {
              throw new Error(
                `${TAGGED_DEDUPED.path}: expected a parent chain under 100 rows from ${id}, received a longer one. A cycle: ${
                  rerun(TAGGED_DEDUPED.path)
                }`,
              );
            }
          }
          const root = chain[chain.length - 1];
          return { root, branch: chain[chain.length - 2] ?? root };
        };
        const rowsOf = new Map<string, string[]>();
        for (const s of spine()) {
          for (const r of s.refs) {
            if (r.startsWith("certatlas:")) {
              (rowsOf.get(r) ?? rowsOf.set(r, []).get(r)!).push(s.id);
            }
          }
        }
        const examOf = (ref: string) => ref.slice(10, ref.lastIndexOf("/"));
        const placesOf = new Map(
          [...rowsOf].map(([r, ids]) => [r, ids.map(place)]),
        );
        // Exam and root → branch → objectives that reach it.
        const votes = new Map<string, Map<string, number>>();
        for (const [r, ps] of placesOf) {
          const seen = new Set<string>();
          for (const { root, branch } of ps) {
            const k = `${examOf(r)}\t${root}`;
            if (seen.has(`${k}\t${branch}`)) continue;
            seen.add(`${k}\t${branch}`);
            const v = votes.get(k) ?? votes.set(k, new Map()).get(k)!;
            v.set(branch, (v.get(branch) ?? 0) + 1);
          }
        }
        const home = new Map(
          [...votes].map(([k, v]) => [
            k,
            [...v].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0],
          ]),
        );
        let ok = 0;
        for (const [r, ps] of placesOf) {
          if (
            ps.some(({ root, branch }) =>
              home.get(`${examOf(r)}\t${root}`) === branch
            )
          ) ok++;
        }
        console.error(
          `Cert Atlas: ${ok}/${placesOf.size} tagged objectives sit under the home branch of their exam`,
        );
        // No tagged objective: stage certatlas has not run paid.
        return placesOf.size ? grade(ok / placesOf.size, 0.8, 0.5) : 0;
      },
    ],
    // NOTE: Pass when Claude refused under 0.1% of the prompts of each judge
    // (stages onet, lightcast, certatlas, and downward), fail at 1%. A refusal names a skill that
    // no build maps: its row drops in stage dedupe, and no rerun asks again
    // (JUDGE_REFUSAL_ASKS). Lightcast refused 1 of 28,865 (8 Dec).
    // Alternative: 0 refusals. Then one prompt that Claude will never answer
    // fails the build for good.
    [
      "Claude refused under 0.1% of judge prompts.",
      () =>
        Math.min(
          ...([
            [ONET_MAP, () => readTable(ONET_MAP)],
            [LIGHTCAST_MAP, () => readTable(LIGHTCAST_MAP)],
            [CERTATLAS_MAP, () => readTable(CERTATLAS_MAP)],
            [DOWNWARD_MAP, () => readTable(DOWNWARD_MAP)],
          ] as const).map(([map, read]) => {
            // A judge not yet paid has no cache: the condition scores 0.
            need(map.path);
            const answers: { label: string }[] = read().map((r) => r.answer);
            const refused = answers.filter((a) => a.label === REFUSED).length;
            if (refused) {
              console.error(
                `${map.path}: Claude refused ${refused} of ${answers.length} prompts of stage ${
                  STAGE_OF[map.path]
                }`,
              );
            }
            return grade(refused / answers.length, 0.001, 0.01);
          }),
        ),
    ],
    // NOTE: Pass at 85% agreement on relation and ESCO target, an estimate of
    // how often a second labeller would agree with the first: ESCO's
    // near-twins ("use spreadsheets software", "spreadsheet software") and the
    // line between "same" and "child" leave room for two right answers.
    // Alternative: 95%. Then the bar asks more of the judge than of a second
    // labeller. A link to an O*NET row
    // counts as "child" of that row's ESCO concept: the labeller sees ESCO
    // only.
    [
      `At least 85% of the hand-labelled Lightcast mappings (${GOLD_LIGHTCAST}) agree with the build on relation and ESCO target.`,
      () => {
        const seen = new Set<string>();
        const gold = readTsvCols(GOLD_LIGHTCAST, [
          "lightcast_id",
          "esco_uri_or_none",
          "relation",
        ]).map(([id, uri, rel], k) => {
          const where = `${GOLD_LIGHTCAST}:${k + 2}`;
          const ok = /^\w+$/.test(id) && !seen.has(id) &&
            (rel === "none"
              ? uri === "none"
              : (rel === "same" || rel === "child") && uri !== "none");
          if (!ok) {
            throw new Error(
              `${where}: expected a Lightcast id once, then "none" and relation "none", or an ESCO URI and relation "same" or "child", received ${
                JSON.stringify([id, uri, rel])
              }. Fix the row.`,
            );
          }
          seen.add(id);
          return {
            ref: `lightcast:${id}`,
            want: rel === "none" ? "none" : `${rel} ${escoRef(uri, where)}`,
          };
        });
        if (gold.length < GOLD_LIGHTCAST_MIN) {
          console.error(
            gold.length
              ? `${GOLD_LIGHTCAST}: ${gold.length} labelled rows, under the ${GOLD_LIGHTCAST_MIN} it needs to grade`
              : `${GOLD_LIGHTCAST}: no labelled rows yet`,
          );
          return 0;
        }
        current(LIGHTCAST_LINKS.path, [SKILL_LIST.path, ONET_LINKS.path]);
        const links = new Map(
          readTable(LIGHTCAST_LINKS).map((r) => [r.ref, r.answer]),
        );
        const onet = readOnetLinks().of;
        // The build's answer as ESCO relation and target, or undefined for a
        // ref that stage list rejected.
        const got = (ref: string) => {
          const a = links.get(ref);
          if (!a) return undefined;
          if (!("target" in a)) return a.label;
          if (!a.target.startsWith("onet:")) return `${a.label} ${a.target}`;
          const o = onet.get(a.target);
          if (o?.link !== "child") {
            throw new Error(
              `${LIGHTCAST_LINKS.path}: expected the O*NET target of ${ref} (${a.label} ${a.target}) to have a "child" link in ${ONET_LINKS.path}, received ${
                o?.link ?? "none"
              }. ${rerun(LIGHTCAST_LINKS.path)}`,
            );
          }
          return `child ${o.target}`;
        };
        const off = gold.filter((g) => got(g.ref) !== g.want);
        if (off.length) {
          console.error(
            `${GOLD_LIGHTCAST}: ${off.length} of ${gold.length} disagree, first ${
              off.slice(0, 3).map((g) =>
                `${g.ref} want ${g.want}, got ${got(g.ref) ?? "no link"}`
              ).join("; ")
            }`,
          );
        }
        return grade(1 - off.length / gold.length, 0.85, 0);
      },
    ],
    // NOTE: Pass at Spearman ρ 0.3, a medium effect. Job zone measures the
    // preparation an occupation needs, not each skill's: a surgeon's skills
    // include "communicate with patients". So the link is real but loose, and
    // a strong ρ would be suspect. A skill's zone is the mean over its
    // occupations; an occupation's zone is the mean over its O*NET codes, its
    // own code or the crosswalk's.
    ["Difficulty rises with O*NET job zone: Spearman ρ above 0.3.", () => {
      const zone = new Map(
        readTsvCols(JOB_ZONES, ["O*NET-SOC Code", "Job Zone"]).map((
          [c, z],
          k,
        ) => {
          if (!/^[1-5]$/.test(z)) {
            throw new Error(
              `${JOB_ZONES}:${
                k + 2
              }: expected a job zone from 1 to 5, received "${z}". Re-download O*NET: deno run -A data/download.ts`,
            );
          }
          return [c, Number(z)];
        }),
      );
      const codes = new Map<string, string[]>();
      const add = (slug: string, cs: string[]) =>
        (codes.get(slug) ?? codes.set(slug, []).get(slug)!).push(...cs);
      for (
        const [c, title] of readTsvCols(ONET_OCCUPATIONS, [
          "O*NET-SOC Code",
          "Title",
        ])
      ) add(slugify(title), [c]);
      {
        const rows = readCsv(ESCO_OCCUPATIONS);
        const [iUri, iLabel] = ["conceptUri", "preferredLabel"].map((c) =>
          col(rows, c, ESCO_OCCUPATIONS)
        );
        for (const r of rows.slice(1)) {
          add(slugify(r[iLabel]), crosswalk().get(r[iUri]) ?? []);
        }
      }
      const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
      const bands: number[] = [], zones: number[] = [];
      for (const s of skills()) {
        const occZones = s.occupations.flatMap((o) => {
          const zs = (codes.get(o) ?? []).flatMap((c) => zone.get(c) ?? []);
          return zs.length ? [mean(zs)] : [];
        });
        if (!occZones.length) continue;
        bands.push(s.band);
        zones.push(mean(occZones));
      }
      const rho = spearman(bands, zones);
      console.error(
        `job zone: ${bands.length} skills have a zoned occupation; Spearman ρ ${
          rho.toFixed(3)
        }`,
      );
      return grade(rho, 0.3, 0);
    }],
    // NOTE: Pass at 50%: the build never saw a held-out pair, so recovering
    // one is evidence; under half means the graph misses most true prereqs.
    // The seed survival condition asks 80% of the pairs it did see.
    [
      "At least 50% of held-out seed pairs are prereq paths in skills.tsv.",
      () => {
        const hits = held().filter((p) => reaches(p.pre, p.dep));
        return grade(hits.length / held().length, 0.5, 0);
      },
    ],
    // NOTE: Pass under 2%: a backwards path asserts the opposite of an expert
    // label. 2%, not 0: the sources contradict themselves at about that rate
    // (stage seed-edges drops pairs a source names both ways).
    ["Under 2% of held-out seed pairs run backwards in skills.tsv.", () => {
      const back = held().filter((p) => reaches(p.dep, p.pre));
      return grade(back.length / held().length, 0.02, 1);
    }],
    // NOTE: Pass at 0: a prereq taught in a later grade than its skill is an
    // error in the edge or in a grade tag. Edges with an ungraded end leave
    // the count.
    [
      "No prereq edge starts in a later grade than its skill (grade_start).",
      () => {
        const m = byId();
        let n = 0, bad = 0;
        for (const s of skills()) {
          if (s.grade_start === null) continue;
          for (const p of s.prereqs) {
            const g = m.get(p)?.grade_start;
            if (g === undefined || g === null) continue;
            n++;
            if (g > s.grade_start) bad++;
          }
        }
        return grade(bad / n, 0, 1);
      },
    ],
    // NOTE: Pass at 95%: an alignment says two states' standards teach one
    // thing, so they belong on one row, or on a parent and its child. 5%
    // covers alignments between standards of different grain. It grades the
    // spine of stage dedupe (TAGGED_DEDUPED): stage finalize carries each row
    // and parent into skills.tsv, so a build that stops before finalize still
    // grades the merges.
    [
      "At least 95% of Learning Commons standard alignments land on one row, or on a parent and its child.",
      () => {
        const alias = loadAliasesCollapsed();
        const node = new Map(
          readTable(LC_IDS).map((r) => [
            r.node_id,
            alias.get(r.skill_id) ?? r.skill_id,
          ]),
        );
        const m = spineById();
        const pairs = lcGraph().edges.filter((e) =>
          e.rel === "hasStandardAlignment"
        );
        const one = pairs.filter((e) => {
          const a = node.get(e.from), b = node.get(e.to);
          const ra = a ? m.get(a) : undefined, rb = b ? m.get(b) : undefined;
          return !!ra && !!rb &&
            (a === b || ra.parent === b || rb.parent === a);
        });
        console.error(
          `Learning Commons: ${one.length}/${pairs.length} alignments on one row or a parent and child`,
        );
        return grade(one.length / pairs.length, 0.95, 0);
      },
    ],
    // NOTE: Pass at 0: the rows that stage dedupe merges start at most 2
    // grades apart (GRADE_SPAN, stageDedupe). A wider group is a progression
    // fused into one skill, and the merged row anchors at the lowest grade.
    // A row's start is the lowest grade:* tag of its row in 3_tagged.tsv.
    ["No merged row joins rows that start more than 2 grades apart.", () => {
      // A stale spine scores 0 (current, above).
      spine();
      const start = new Map(
        readTable(TAGGED_RAW).map((
          r,
        ) => [r.id, Math.min(...tagGrades(r.tags))]),
      );
      const members = new Map<string, number[]>();
      for (const [d, c] of loadAliasesCollapsed()) {
        const g = members.get(c) ?? [start.get(c)!];
        g.push(start.get(d)!);
        members.set(c, g);
      }
      const wide = [...members].filter(([, g]) => {
        const f = g.filter(Number.isFinite);
        return f.length > 1 && Math.max(...f) - Math.min(...f) > 2;
      });
      if (wide.length) {
        console.error(
          `grade span: ${wide.length} of ${members.size} merged rows join rows that start more than 2 grades apart, first ${
            wide.slice(0, 3).map(([c, g]) => `${c} (${g.join(",")})`).join(
              "; ",
            )
          }`,
        );
      }
      // A build with no merged row has none too wide.
      return grade(wide.length / Math.max(1, members.size), 0, 1);
    }],
    // NOTE: Pass at 0: two Learning Commons standards of one framework with
    // two codes and two statements (lcClashes, lib.ts) are two skills, as
    // CCSS 3.OA.A.1 and 3.OA.A.2 are. The rows that hold two or more nodes are
    // the denominator. Learning Commons only: CSP and OpenSALT refs carry no
    // per-ref code on a row.
    [
      "No row holds two Learning Commons standards of one framework with two codes and two statements.",
      () => {
        const item = new Map(lcGraph().items.map((it) => [it.id, it]));
        const held = spine().map((s) => ({
          id: s.id,
          nodes: s.refs.flatMap((x) => {
            const it = x.startsWith("learningcommons:") &&
              item.get(x.slice("learningcommons:".length));
            return it ? [lcNode(it)] : [];
          }),
        })).filter((s) => s.nodes.length > 1);
        const bad = held.filter((s) => lcClashes(s.nodes, s.nodes));
        if (bad.length) {
          console.error(
            `frameworks: ${bad.length} of ${held.length} rows with two or more Learning Commons standards hold two of one framework, first ${
              bad.slice(0, 3).map((s) => s.id).join(", ")
            }`,
          );
        }
        return grade(bad.length / Math.max(1, held.length), 0, 1);
      },
    ],
    // NOTE: Pass at 80% of ESCO skill and knowledge rows with a downward link
    // (stage downward), fail at 0. Most work rests on a school standard: a
    // dosage on fractions, a report on writing. Some skills rest on none
    // ("tolerate stress", "lift heavy loads"), and a skill can reach school
    // through another skill's link once stage prereq orders the skills, so
    // the bar sits under the 95% of the K–12 reach condition. A refused
    // prompt counts as no link. Alternative: 95%, as for reach. Then the
    // judge must link skills that need no school standard.
    [
      "At least 80% of ESCO skills link to a school standard they build on.",
      () => {
        const links = downward();
        const occ = tagged().filter((r) =>
          spineKind({ tags: r.tags.split(","), refs: r.refs }) === "esco"
        );
        const own = new Map(links.map((l) => [l.id, l]));
        const linked = occ.filter((r) => {
          const l = own.get(r.id);
          if (!l) {
            throw new Deno.errors.NotFound(
              `${DOWNWARD_LINKS.path}: expected a row for each ESCO skill and knowledge row of ${TAGGED_DEDUPED.path}, received none for ${r.id}. ${
                rerun(DOWNWARD_LINKS.path)
              }`,
            );
          }
          return l.standards.length > 0;
        }).length;
        console.error(
          `downward: ${linked}/${occ.length} ESCO rows link to a school standard`,
        );
        return grade(linked / occ.length, 0.8, 0);
      },
    ],
    // NOTE: Pass when 80% of the linked rows whose O*NET elements bridge to an
    // academic subject (math, ELA, science, social studies) pick at least one
    // standard in such a subject, fail at 0. The bridged subject's standards
    // lead each prompt, so a low share means the judge prefers the rest of the
    // pool: the bridge or the retrieval is off. A soft-skill element bridges
    // to no subject (Persuasion, Coordination), so its rows stay out of the
    // denominator. Stage downward stores the verdict of each row (`subject`),
    // so the condition reads no source data. Alternative: grade every pick. A
    // pharmacist's skill may rightly pick reading after fractions.
    [
      "At least 80% of linked ESCO skills with an academic bridge pick a standard in its subjects.",
      () => {
        const ls = downward();
        const inside = ls.filter((l) => l.subject === "in").length;
        const n = inside + ls.filter((l) => l.subject === "out").length;
        console.error(
          `downward: ${inside}/${n} linked rows with an academic bridge pick in its subjects`,
        );
        if (!n) {
          console.error(
            `downward: no linked row has an academic bridge. Check the bridge in the log of stage downward.`,
          );
          return 0;
        }
        return grade(inside / n, 0.8, 0);
      },
    ],
    // NOTE: Pass at 80% of the hand-gold positives from a school standard
    // (schoolRow) to an ESCO skill or a row under one, fail at 0. A pair
    // counts when the skill links to the standard (readDownwardLinks), or to
    // one whose seed chain (training seeds) holds it: stage downward asks for
    // the foundations among its candidates, and the seeds carry the rest. Each pair
    // is a clear case ("fractions" before "dosage calculation"). Names
    // resolve against 3b_tagged_deduped.tsv, so a build that stops before
    // finalize grades it. Alternative: paths in skills.tsv. The hand-gold
    // condition above grades those, after stage prereq.
    [
      `At least 80% of hand-gold pairs (${GOLD}) from a school standard to an ESCO skill follow a downward link, then the standard's seed chain.`,
      async () => {
        const rows = tagged();
        downward();
        const linksOf = readDownwardLinks(rows);
        const m = new Map(rows.map((r) => [r.id, r]));
        const underEsco = (id: string) => {
          for (
            let at = id, n = 0;
            at && n < 100;
            at = m.get(at)?.parent ?? "", n++
          ) {
            const r = m.get(at)!;
            if (
              spineKind({ tags: r.tags.split(","), refs: r.refs }) === "esco"
            ) {
              return true;
            }
          }
          return false;
        };
        const pairs = goldPairs().filter((p) => p.positive);
        const idx = skillIndex(rows, loadAliasesCollapsed());
        const ids = new Map<string, string>();
        const misses: string[] = [];
        for (const l of new Set(pairs.flatMap((p) => [p.pre, p.dep]))) {
          const id = resolveConcept(l, idx);
          if (id) ids.set(l, id);
          else misses.push(l);
        }
        if (misses.length) {
          const fb = await embeddingFallback(misses, rows, "status");
          for (const [l, id] of fb.matched) ids.set(l, id);
        }
        const seedAbove = ancestorsOf(
          readSeeds().reduce((g, s) => {
            (g.get(s.dep) ?? g.set(s.dep, []).get(s.dep)!).push(s.pre);
            return g;
          }, new Map<string, string[]>()),
        );
        let n = 0, hits = 0;
        for (const p of pairs) {
          const pre = ids.get(p.pre), dep = ids.get(p.dep);
          if (!pre || !dep) continue;
          const [rp, rd] = [m.get(pre)!, m.get(dep)!];
          if (!schoolRow(rp) || schoolRow(rd) || !underEsco(dep)) continue;
          n++;
          const ls = linksOf.get(dep) ?? [];
          if (ls.some((s) => s === pre || seedAbove(s).has(pre))) hits++;
        }
        console.error(
          `downward: ${hits}/${n} hand-gold pairs from a school standard to an ESCO skill follow a link and a seed chain`,
        );
        if (!n) {
          throw new Error(
            `${GOLD}: expected at least one positive pair from a school standard (a K–12 grade tag, no ESCO concept) to an ESCO skill or a row under one, received none among ${pairs.length} positives. Add such pairs, or check the names against ${TAGGED_DEDUPED.path}.`,
          );
        }
        return grade(hits / n, 0.8, 0);
      },
    ],
    // NOTE: Pass at 95%: every job rests on school skills, but a few
    // occupational skills (lift heavy loads, tolerate stress) have no K–12
    // standard below them. Same sample as the band 2 condition above.
    ["At least 95% of occupational skills reach a K–12 skill.", () => {
      const m = byId();
      const k12 = (id: string) => {
        const s = m.get(id)!;
        return s.grade_start !== null && s.grade_start <= 12 &&
          s.grade_end !== null && s.grade_end >= 0;
      };
      const reach = occ().filter((s) => [...above()(s.id)].some(k12));
      return grade(reach.length / occ().length, 0.95, 0);
    }],
    // NOTE: Pass at 90% of positives and under 10% of negatives: each gold
    // pair is a clear case a teacher or tradesperson would agree on, so a
    // sound graph gets nearly all. 10% covers a name that resolves to a
    // near-synonym row.
    [
      `At least 90% of hand-gold prereq pairs (${GOLD}) are prereq paths in skills.tsv.`,
      async () => {
        const g = await gold();
        return grade(g.posHits / g.pos, 0.9, 0);
      },
    ],
    [
      "Under 10% of hand-gold non-prereq pairs are prereq paths in skills.tsv.",
      async () => {
        const g = await gold();
        return grade(g.negHits / g.neg, 0.1, 1);
      },
    ],
    //
    // TODO: A goal closure lists each pre-K skill once. Fact (25 Nov): in the
    // median occupational closure, 68% of the skills sit in bands 1 and 2,
    // mostly one infant milestone that many state frameworks restate
    // (`notices-and-responds-to-emotions-displayed-by-others` and its twins).
    // `pod-security-admissions` has 3,245 closure skills, 1,211 in band 1.
    // The pass grade: bands 1 and 2 are 2 of the 12 bands under band 13, about
    // 17% of an even closure, and the grade allows twice that.
    //   1. Take 200 band 1 skills. For each, print its 5 nearest band 1
    //      neighbours with the cosine and the reason stage dedupe kept them
    //      apart (graph.ts, stageDedupe: threshold, grade tags, the CSP
    //      word-Jaccard rule at "Merge a CSP pair").
    //   2. Fix the rule that blocks the most true twins. Do not lower the
    //      threshold for every band.
    //   3. Rerun from stage dedupe with SKIP_LLM=1, then restore the paid
    //      caches (claude.md).
    // ["Under 35% of the median occupational closure sits in bands 1 and 2.", () => {
    //   const m = byId();
    //   const shares = occ().map((s) => [...above()(s.id)]).filter((c) => c.length)
    //     .map((c) => c.filter((p) => m.get(p)!.band <= 2).length / c.length).sort((a, b) => a - b);
    //   return grade(shares[shares.length >> 1], 0.35, 1);
    // }],
    //
    // TODO: A direct prereq sits near its skill in difficulty. Fact (25 Nov):
    // 33,744 of 1,012,594 edges (3.3%) span 9 or more bands. Many prereqs are
    // strand names that sit in band 2 (`data-and-analysis`,
    // `algorithms-and-programming`, `safety-rules-and-laws`) or share one word
    // with the skill: `initiates-explorations-investigations-and-interactions`
    // (band 1) → `conduct-or-oversee-the-conduct-of-investigations-on-matters`
    // (band 12).
    // Fact (29 Nov): 41,063 of 1,105,096 edges (3.7%); `pick` wrote 24,326
    // and `snap` 16,651, so no one step writes them. In a sample of 50, about
    // 18 are right, 17 have a school standard as the dependent that sits
    // unanchored in band 11 to 13 (`use-the-colon-and-semicolon-accurately`
    // b11, `conjugate-perfect-tense-verbs` b13), 8 share one word, and 7 have
    // a strand name as the prereq.
    //   1. Start after the band `TODO:` above (sanity skills): the largest
    //      cause is the dependent's band, not the edge.
    //   2. Then read 50 edges again. NOTE: Do not drop every long edge in
    //      postproc. Alternative: a span cap. It hides the step that writes
    //      the edge, and it drops true edges such as counting → cash handling.
    // ["Under 1% of prereq edges span 9 or more bands.", () => {
    //   const m = byId();
    //   const long = skills().flatMap((s) => s.prereqs.filter((p) => s.band - m.get(p)!.band >= 9));
    //   return grade(long.length / edgeCount(), 0.01, 1);
    // }],
    // NOTE: The status check grades no free disk space. Alternative: grade it here. It turns red in every project on the host when one disk fills.
  ];

  const report: Record<string, { "0": number }> = {};
  const skipped: string[] = [];
  await withRawEmbeddingsMemo(async () => {
    for (const [name, fn] of conditions) {
      let score: number;
      const t0 = performance.now();
      try {
        score = await fn();
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) {
          throw new Error(`status "${name}": ${(e as Error).message}`, {
            cause: e,
          });
        }
        console.error(`${name}\n  ${e.message}`);
        skipped.push(e.message);
        score = 0;
      }
      console.error(
        `[status] ${((performance.now() - t0) / 1000).toFixed(1)} s: ${name}`,
      );
      report[name] = { "0": score };
    }
  });
  // The skills that the graded pairs name, for stage prereq's sample run
  // (PREREQ_SAMPLE, lib.ts). Names resolve against 3b_tagged_deduped.tsv, as
  // the hand-gold condition of stage downward does: a build stops before
  // finalize until stage prereq pays for the classes of new rows. A source
  // that cannot resolve leaves no file, so stage prereq stops rather than ask
  // a partial sample.
  try {
    const named = new Map<string, string[]>();
    const add = (source: string, ids: string[]) => {
      for (const id of new Set(ids)) {
        named.set(id, [...named.get(id) ?? [], source]);
      }
    };
    add("heldout", held().flatMap((p) => [p.pre, p.dep]));
    const rows = tagged();
    const idx = skillIndex(rows, loadAliasesCollapsed());
    const labels = [
      ["gold", goldPairs()],
      ["lecturebank", readLectureBank().pairs],
      ["junyi", readJunyi().pairs],
    ] as const;
    const ids = new Map<string, string>();
    const misses: string[] = [];
    for (
      const l of new Set(
        labels.flatMap(([, ps]) => ps.flatMap((p) => [p.pre, p.dep])),
      )
    ) {
      const id = resolveConcept(l, idx);
      if (id) ids.set(l, id);
      else misses.push(l);
    }
    if (misses.length) {
      const fb = await embeddingFallback(misses, rows, "status");
      for (const [l, id] of fb.matched) ids.set(l, id);
    }
    for (const [source, ps] of labels) {
      add(
        source,
        ps.flatMap((p) => [p.pre, p.dep]).flatMap((l) => ids.get(l) ?? []),
      );
    }
    writeTable(
      PREREQ_SAMPLE,
      [...named].map(([id, sources]) => [id, sources.join(",")]),
    );
    console.error(
      `[status] ${PREREQ_SAMPLE.path}: ${named.size} skills that the graded pairs name`,
    );
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
    try {
      Deno.removeSync(PREREQ_SAMPLE.path);
    } catch (r) {
      if (!(r instanceof Deno.errors.NotFound)) throw r;
    }
    console.error(
      `[status] ${PREREQ_SAMPLE.path}: not written, so stage prereq stops. ${e.message}`,
    );
  }
  if (skipped.length) {
    const why = new Map<string, number>();
    for (const m of skipped) why.set(m, (why.get(m) ?? 0) + 1);
    console.error(
      `[status] ${skipped.length} of ${conditions.length} conditions skipped, each scored 0:\n${
        [...why].map(([m, n]) => `  ${n}: ${m}`).join("\n")
      }`,
    );
  }
  // Since process start. It fails above 30 s and scores 0 at 100 s.
  report["Stage status finishes in under 30 s."] = {
    "0": grade(performance.now() / 1000, 30, 100),
  };
  const stored: StoredStatus = {
    graded_at: gradedAt.toISOString(),
    inputs,
    conditions: report,
  };
  writeAtomic(STATUS, JSON.stringify(stored) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report).some((r) => !(r["0"] >= 1))) Deno.exit(1);
}

// ---------- dispatch ----------

const stages: Record<string, () => void | Promise<void>> = {
  list: stageList,
  enrich: stageEnrich,
  trees: stageTrees,
  embed: stageEmbed,
  tag: stageTag,
  // Reads the list and the embeddings; stage dedupe applies its links.
  onet: stageOnet,
  // Reads the list, the embeddings, and the O*NET links; stage dedupe applies
  // its links.
  lightcast: stageLightcast,
  certatlas: stageCertatlas,
  dedupe: stageDedupe,
  // Reads the deduped rows and the embeddings; stage prereq is to read its
  // links (readme, ESCO spine step 9).
  downward: stageDownward,
  // Reads the deduped ids and the embeddings, so it runs after dedupe.
  "seed-edges": stageSeedEdges,
  difficulty: stageDifficulty,
  prereq: stagePrereq,
  snap: stageSnap,
  postproc: stagePostproc,
  finalize: stageFinalize,
  status: stageStatus,
};

await Deno.mkdir(BUILD, { recursive: true });
const arg = Deno.args[0];
// Not a stage: a full run does not print the report.
if (arg === "report") printStatus();
else if (arg) {
  // hasOwn: "constructor" and "toString" are inherited, not stages.
  if (!Object.hasOwn(stages, arg)) {
    throw new Error(
      `unknown stage: ${arg}. known: ${
        Object.keys(stages).join(", ")
      }, and report`,
    );
  }
  await stages[arg as keyof typeof stages]();
} else {
  for (const [name, fn] of Object.entries(stages)) {
    console.log(`\n=== ${name} ===`);
    await fn();
  }
}
