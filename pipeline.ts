#!/usr/bin/env -S deno run --allow-all
// Usage: deno run -A pipeline.ts <stage>. `report` prints what stage status
// stored. The full build is chain.sh.

import {
  ESCO_BROADER,
  escoBroader,
  stageDedupe,
  stageDifficulty,
  stageDownward,
  stageEmbed,
  stageOnet,
  stageTag,
} from "./graph.ts";
import {
  ancestorsOf,
  badges,
  BUILD,
  CACHE_PATH,
  col,
  CROSSWALK,
  DEDUPE_REJECTED,
  depths,
  DOWNWARD_LINKS,
  DOWNWARD_MAP,
  EMBED_DIM,
  embeddingFallback,
  escoRef,
  FINAL_REJECTED,
  GEN_PRICE,
  isJunkTopic,
  LC_EXTRACT,
  LC_IDS,
  lcClashes,
  lcNode,
  LIST_REJECTED,
  listDefects,
  loadAliasesCollapsed,
  loadRawEmbeddings,
  need,
  ONET_LINKS,
  ONET_MAP,
  onetTechRef,
  PREREQ_SAMPLE,
  readCrosswalk,
  readCsv,
  readJson,
  readLearningCommons,
  readSeeds,
  readSpend,
  readTable,
  readText,
  readTsv,
  REFUSED,
  rerun,
  resolveConcept,
  SEEDS,
  sha256Hex,
  SKILL_LIST,
  skillIndex,
  SKILLS_OUT,
  spineKind,
  STAGE_OF,
  stronglyConnected,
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
      `expected a finite measurement between distinct bounds, received value ${value}, pass ${pass}, fail ${fail}. A count the condition divides by is 0: a build file it reads is empty. Rerun the full build: sh chain.sh`,
    );
  }
  return Math.max(0, score);
}

// The named columns of each data row of a file; `read` is readTsv or readCsv.
function readCols(
  read: (path: string) => string[][],
  path: string,
  names: string[],
): string[][] {
  const rows = read(path);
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
const FAMOUS = "data/_famous.tsv";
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
const ESCO_GROUPS = "data/esco/skillGroups_en.csv";
// The share of all (crosswalk pair, essential ESCO skill) pairs that the
// crosswalk condition must grade.
const CROSSWALK_FLOOR = 0.5;

// The verdicts that a judged share needs before it can pass.
const JUDGED = 100;
// The edge sources where a model names the prereq.
const MODEL_SOURCES = ["downward", "snap", "pick"];

// The low end of the Wilson 95% interval of k hits in n > 0.
function wilsonLow(k: number, n: number): number {
  const z = 1.96, p = k / n;
  return (p + z * z / (2 * n) -
    z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n);
}

// One result for every condition that calls f; a throw caches nothing.
const memo = <T>(f: () => T) => {
  let v: T | undefined;
  return () => (v ??= f());
};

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
  for (
    const f of [
      GOLD,
      FAMOUS,
      CROSSWALK,
      ESCO_SKILLS,
      ESCO_OCC_SKILLS,
      ESCO_BROADER,
      ...ONET_RATED,
      ONET_DWAS,
      ONET_TASKS,
      ONET_TOOLS,
      ONET_TECH,
      ESCO_GROUPS,
      LC_EXTRACT,
    ]
  ) add(f);
  for (
    const f of ["pipeline.ts", "lib.ts", "graph.ts", "prereq.ts", "worker.ts"]
  ) {
    add(new URL(f, import.meta.url).pathname);
  }
  return out;
}

// The truth scores of one build, by the SHA-256 of its skills.tsv.
type Baseline = { build: string; truth: Record<string, number> };
type StoredStatus = {
  graded_at: string;
  inputs: Fingerprint;
  conditions: Record<string, { "0": number }>;
  // The checks and conditions below 1, which `deno task status` names.
  failed: string[];
  // The last build whose truth conditions all graded, and the one before it.
  last: Baseline | null;
  previous: Baseline | null;
};

function decodeStatus(text: string): StoredStatus {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const isBaseline = (b: unknown) =>
    b === null ||
    isRecord(b) && typeof b.build === "string" && isRecord(b.truth) &&
      Object.values(b.truth).every(Number.isFinite);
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
    ) &&
    Array.isArray(v.failed) && isBaseline(v.last) && isBaseline(v.previous)
  ) return v as StoredStatus;
  throw new Error(
    `${STATUS}: expected { graded_at, inputs, conditions, failed, last, previous } as stage status writes it, received ${
      text.slice(0, 200)
    }. Fix: sh chain.sh status`,
  );
}

// The stored report of the last run, or null when there is none to read.
function lastStatus(): StoredStatus | null {
  try {
    return decodeStatus(readText(STATUS));
  } catch (e) {
    // This stage rewrites the file, so a broken one costs only the comparison.
    console.error(
      `[status] no last build to compare with: ${(e as Error).message}`,
    );
    return null;
  }
}

// `deno task status`: the stored report, plus FRESH.
function printStatus() {
  let stored: StoredStatus | undefined;
  try {
    stored = decodeStatus(readText(STATUS));
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  for (const name of stored?.failed ?? []) console.error(`below 1: ${name}`);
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
  // A bad row stops the stage before the slow grading.
  const spent = readSpend();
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
  const spine = memo(() => {
    current(TAGGED_DEDUPED.path, [
      SKILL_LIST.path,
      LIST_REJECTED.path,
      ONET_LINKS.path,
    ]);
    return tagged().map((r) => ({
      id: r.id,
      parent: r.parent,
      topics: r.spine_topics,
      refs: r.refs,
    }));
  });
  const spineById = memo(() => new Map(spine().map((s) => [s.id, s])));
  const lcGraph = memo(() => readLearningCommons());
  const skills = memo(() => {
    current(SKILLS_OUT.path, [
      SKILL_LIST.path,
      ONET_LINKS.path,
      TAGGED_DEDUPED.path,
    ]);
    return readTable(SKILLS_OUT);
  });
  const byId = memo(() => new Map(skills().map((s) => [s.id, s])));
  const edgeCount = () => skills().reduce((n, s) => n + s.prereqs.length, 0);
  const usedAsPrereq = () => new Set(skills().flatMap((s) => s.prereqs));
  const seeds = memo(() => readSeeds());
  const order = memo(() => topoOrder(skills()));
  // Each skill's depth: the longest prereq path from a root (stage finalize
  // sets the band from it).
  const depth = memo(() => depths(skills(), SKILLS_OUT.path));
  const aliases = memo(loadAliasesCollapsed);
  const listRows = memo(() => readTable(SKILL_LIST));
  const above = memo(() =>
    ancestorsOf(new Map(skills().map((s) => [s.id, s.prereqs])))
  );
  // The topics stage postproc filtered by, not the ones finalize adds.
  const tagged = memo(() => readTable(TAGGED_DEDUPED));
  const areaEdge = memo(() =>
    subjectAreaEdge(
      tagged().map((r) => ({
        id: r.id,
        topics: r.topics.split(",").filter(Boolean),
      })),
    )
  );
  // Stage downward's links, when they are newer than the rows they name and
  // the seeds of their seed tier.
  const downward = memo(() => {
    current(DOWNWARD_LINKS.path, [TAGGED_DEDUPED.path, SEEDS.path]);
    return readTable(DOWNWARD_LINKS);
  });
  // Skills of class "area" or "other": stage finalize turns them into topics.
  const topicIds = memo(() => topicClassIds(tagged()));
  // The refs that stage list and stage dedupe rejected with a reason. Stage
  // finalize moves the refs of each row it drops to its own rejections
  // (FINAL_REJECTED), so a ref on a spine row lands either way.
  const rejected = memo(() => [
    ...readTable(LIST_REJECTED).map((r) => r.ref),
    ...readTable(DEDUPE_REJECTED).map((r) => r.ref),
  ]);
  // The refs on the rows and rejections of stage list, and their count by
  // source.
  const listed = memo(() => {
    const refs = new Set<string>();
    for (const r of listRows()) for (const x of r.refs) refs.add(x);
    for (const r of readTable(LIST_REJECTED)) refs.add(r.ref);
    const bySource = new Map<string, number>();
    for (const r of refs) {
      const src = r.slice(0, r.indexOf(":"));
      bySource.set(src, (bySource.get(src) ?? 0) + 1);
    }
    return { refs, bySource };
  });
  // The refs that stage list read, by source.
  const readRefs = memo(() => {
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
  });
  const landed = memo(() =>
    new Set([
      ...spine().flatMap((s) => s.refs),
      ...rejected(),
    ])
  );
  // The row of each ESCO concept.
  const escoRow = memo(() =>
    new Map(
      spine().flatMap((s) =>
        s.refs.filter((r) => r.startsWith("esco:")).map((r) => [r, s.id])
      ),
    )
  );
  const stat = (key: string, file: string): number => {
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
  const index = memo(() => {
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
      aliases(),
    );
  });
  const taggedIndex = memo(() => skillIndex(tagged(), aliases()));
  const resolveOn = async (
    pairs: { pre: string; dep: string }[],
    idx: ReturnType<typeof skillIndex>,
    rows: { id: string; title: string }[],
  ) => {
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
    return ids;
  };

  // Whether skills.tsv puts `pre` among the transitive prereqs of `dep`.
  const reaches = (pre: string, dep: string) => above()(dep).has(pre);
  const isEdge = (pre?: string, dep?: string) =>
    !!pre && !!dep && !!byId().get(dep)?.prereqs.includes(pre);

  // Hand gold: data/_gold_edges.tsv, prereq and skill as plain names.
  const goldPairs = () => {
    const rows = readTsv(GOLD);
    const [iPre, iDep, iLabel, iSample] = [
      "prereq",
      "skill",
      "label",
      "sample",
    ].map((c) => col(rows, c, GOLD));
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
      if (r[iSample] && !MODEL_SOURCES.includes(r[iSample])) {
        throw new Error(
          `${GOLD}:${k + 2}: expected sample as empty or one of ${
            MODEL_SOURCES.join(", ")
          }, received "${r[iSample]}". Fix the row.`,
        );
      }
      return {
        pre: r[iPre],
        dep: r[iDep],
        positive: r[iLabel] === "1",
        // The source of an edge judged on a random sample page, else "".
        sample: r[iSample],
      };
    });
  };
  const gold = memo(async () => {
    const pairs = goldPairs();
    const ids = await resolveOn(pairs, index(), skills());
    const unresolved = [...new Set(pairs.flatMap((p) => [p.pre, p.dep]))]
      .filter((l) => !ids.has(l));
    let pos = 0, posHits = 0, neg = 0, negHits = 0;
    for (const p of pairs) {
      const pre = ids.get(p.pre), dep = ids.get(p.dep);
      // NOTE: A positive whose name matches no skill counts as a miss: the
      // graph lacks the skill. A negative with no match leaves the count: a
      // missing skill makes no false edge.
      if (p.positive && p.sample) continue;
      if (p.positive) {
        pos++;
        if (pre && dep && pre !== dep && reaches(pre, dep)) posHits++;
      } else if (
        pre && dep && pre !== dep && !(p.sample && isEdge(pre, dep))
      ) {
        neg++;
        if (reaches(pre, dep)) negHits++;
      }
    }
    console.error(
      `${GOLD}: ${pairs.length} pairs, ${unresolved.length} names match no skill${
        unresolved.length ? ` (${unresolved.slice(0, 5).join(", ")})` : ""
      }; ${posHits}/${pos} positives and ${negHits}/${neg} resolved negatives are prereq paths`,
    );
    return { pairs, ids, pos, posHits, neg, negHits };
  });

  // Held-out seed pairs (heldOut, lib.ts), with dedupe aliases applied. A pair
  // with an end of class area or other leaves the count, as in the seed
  // survival condition: stage finalize turns that end into a topic.
  const held = memo(() => {
    const alias = aliases();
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
  });

  const crosswalk = memo(() => readCrosswalk());

  // Every 45th skill with an occupation at band 11 or above, so that
  // `above()` stays inside the 30 s limit.
  const occ = memo(() =>
    skills().filter((s) => s.occupations.length && s.difficulty >= 11)
      .filter((_, i) => i % 45 === 0)
  );

  // A check is one measurement. A condition of several checks scores the share
  // of them that pass.
  // NOTE: Three kinds of condition. Integrity: the build lost and broke
  // nothing. Truth: the edges are right. Use: a person can follow a path.
  // Alternative: one flat list. Fifty green integrity lines then hide one red
  // truth line.
  // TODO: You: review the status redesign before it is pushed: the Junyi, spot,
  // pre-K closure, addition, and 2-pair downward conditions are gone, and the alignment check leaves out clashing pairs.
  // The score of a truth condition before the cap for too few verdicts: a
  // judged edge that leaves the graph is no lost truth.
  const uncapped = new Map<string, number>();
  type Measure = () => number | Promise<number>;
  type Condition = [string, Measure | [string, Measure][]];
  const integrity: Condition[] = [
    [
      "The graph is sound: a DAG that keeps its seeds, inside a forest of parents.",
      [
        [
          "The prereq graph is a DAG, and every prereq names another skill.",
          () => {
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
        [
          `No subject area (the id of a topic of ${SUBJECT_MIN}+ skills) is a prereq of a skill inside it.`,
          () => {
            const bad = skills().filter((s) =>
              s.prereqs.some((p) => areaEdge()(s.id, p))
            );
            return grade(bad.length / skills().length, 0, 1);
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
        [
          "Under 1% of seed pairs sit inside a cycle.",
          () => {
            const next = new Map<string, string[]>();
            for (const { pre, dep } of seeds()) {
              (next.get(pre) ?? next.set(pre, []).get(pre)!).push(dep);
            }
            const cycleOf = new Map(
              stronglyConnected(next).flatMap((ids, c) =>
                ids.map((id) => [id, c] as const)
              ),
            );
            const inside = seeds().filter(({ pre, dep }) =>
              cycleOf.has(pre) && cycleOf.get(pre) === cycleOf.get(dep)
            );
            return grade(inside.length / seeds().length, 0.01, 1);
          },
        ],
        ["Under 10% of seed edges put the prereq in a higher band.", () => {
          const m = byId();
          const both = seeds().filter((e) => m.has(e.pre) && m.has(e.dep));
          const bad = both.filter((e) =>
            m.get(e.pre)!.difficulty > m.get(e.dep)!.difficulty
          );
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
        ["Under 20% of skills have no prereqs and no dependents.", () => {
          const used = usedAsPrereq();
          const alone = skills().filter((s) =>
            !s.prereqs.length && !used.has(s.id)
          );
          return grade(alone.length / skills().length, 0.2, 1);
        }],
        ["Under 20% of skills are roots.", () => {
          const used = usedAsPrereq();
          const roots = skills().filter((s) =>
            !s.prereqs.length && used.has(s.id)
          );
          return grade(roots.length / skills().length, 0.2, 1);
        }],
      ],
    ],
    ["Every source item lands on one row, or on a rejection with a reason.", [
      // NOTE: Pass at 0 refs on two rows: a ref on two rows means two rows hold
      // one source item, so a merge failed. A ref on a row and on a rejection
      // counts too.
      ["Each source ref sits on one row.", () => {
        const n = new Map<string, number>();
        for (const r of [...spine().flatMap((s) => s.refs), ...rejected()]) {
          n.set(r, (n.get(r) ?? 0) + 1);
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
      // read each standard from data/. The Learning Commons dump takes most of
      // the 30 s limit of this stage to read. So each condition also
      // compares, per source, the refs that stage list read (read_refs,
      // 1_stats.json) with the refs on its rows and rejections: a drop inside
      // stage list shows there.
      ...([
        [
          "ESCO skills",
          "esco",
          () =>
            readCols(readCsv, ESCO_SKILLS, ["conceptUri"]).map(
              ([u], k) => escoRef(u, `${ESCO_SKILLS}:${k + 2}`),
            ),
        ],
        [
          "ESCO skill groups",
          "esco",
          () =>
            readCols(readCsv, ESCO_GROUPS, ["conceptUri"]).map(
              ([u], k) => escoRef(u, `${ESCO_GROUPS}:${k + 2}`),
            ),
        ],
        ["O*NET tasks, tools, and technologies", "onet", () => [
          ...readCols(readTsv, ONET_TASKS, ["Task ID"]).map(([t]) =>
            `onet:${t}`
          ),
          ...readCols(readTsv, ONET_TOOLS, ["Commodity Code"]).map(([c]) =>
            `onet:tool/${c}`
          ),
          ...readCols(readTsv, ONET_TECH, ["Example"]).flatMap(([e]) =>
            e.trim() ? [onetTechRef(e.trim().toLowerCase())] : []
          ),
        ]],
        ["O*NET elements and DWAs", "onet", () => [
          ...new Set(
            ONET_RATED.flatMap((f) =>
              readCols(readTsv, f, ["Element ID"]).map(([e]) => `onet:${e}`)
            ),
          ),
          ...readCols(readTsv, ONET_DWAS, ["DWA ID"]).map(([d]) => `onet:${d}`),
        ]],
        [
          "Learning Commons standards",
          "learningcommons",
          () =>
            [...listed().refs].filter((r) => r.startsWith("learningcommons:")),
        ],
      ] as [string, string, () => string[]][]).map((
        [what, src, universe],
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
          const read = readRefs()[src];
          if (read === undefined) {
            throw new Error(
              `${BUILD}/1_stats.json: expected read_refs.${src}, the count of ${src} refs that stage list read, received none. ${
                rerun(SKILL_LIST.path)
              }`,
            );
          }
          const kept = listed().bySource.get(src) ?? 0;
          if (kept > read) {
            throw new Error(
              `${SKILL_LIST.path}: expected at most the ${read} ${src} refs that stage list read (read_refs, 1_stats.json) on its rows and rejections, received ${kept}. The files come from two runs: ${
                rerun(SKILL_LIST.path)
              }`,
            );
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
      // graph.ts).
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
      [
        "Under 0.1% of source titles drop for an empty key or slug.",
        () =>
          grade(
            (stat("empty_key_drops", "1_stats.json") +
              stat("empty_slug_drops", "1_stats.json")) /
              stat("raw_rows", "1_stats.json"),
            0.001,
            0.01,
          ),
      ],
    ]],
    ["Every row is one skill with clean text.", [
      // The list test sees fixture rows; this sees every row.
      [
        "No list title has a junk prefix, a pointer elsewhere, emphasis, a short code:* tag, or double-encoded UTF-8.",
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
      // NOTE: A spine row of class area or other does not count: stage
      // finalize keeps every ESCO concept, skill groups and area skills
      // included, and every O*NET element as a hierarchy row (spineRow,
      // prereq.ts), and this reads the same predicate. Alternative: count every
      // row. It fails each build on the spine by design.
      // NOTE: A row that another row names as `parent` does not count either:
      // stage finalize keeps it for its child ("Work with circles"). Alternative:
      // count it. The condition then stays red by design and hides a new failure.
      // TODO: You: review the weaker area check before it is pushed: a parent row that Claude classed wrongly no longer shows.
      [
        "No skills.tsv row outside the ESCO spine is a skill of class area or other.",
        () => {
          const rows = new Map(tagged().map((r) => [r.id, r]));
          const parents = new Set(tagged().map((r) => r.parent));
          const rest = skills().filter((s) => {
            const r = rows.get(s.id);
            if (!r) {
              throw new Error(
                `${SKILLS_OUT.path}: expected skill "${s.id}" in ${TAGGED_DEDUPED.path}, received none. ${
                  rerun(SKILLS_OUT.path)
                }`,
              );
            }
            return !spineRow(r) && !parents.has(s.id);
          });
          return grade(
            rest.filter((s) => topicIds().has(s.id)).length / rest.length,
            0,
            1,
          );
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
        for (const [d, c] of aliases()) {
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
      // the denominator.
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
      // NOTE: Pass at 95%: an alignment says two states' standards teach one
      // thing. A pair whose two rows hold two standards of one framework
      // (lcClashes) cannot join, and leaves the count: a state splits what
      // another keeps whole. Alternative: count every pair. Then 95% is out of
      // reach. It grades the spine of stage dedupe (TAGGED_DEDUPED).
      [
        "At least 95% of the Learning Commons alignments that can join land on one row, or on a parent and its child.",
        () => {
          const alias = aliases();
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
          const item = new Map(lcGraph().items.map((it) => [it.id, it]));
          const nodes = (refs: string[]) =>
            refs.flatMap((x) => {
              const it = x.startsWith("learningcommons:") &&
                item.get(x.slice("learningcommons:".length));
              return it ? [lcNode(it)] : [];
            });
          let one = 0, clash = 0;
          for (const e of pairs) {
            const a = node.get(e.from), b = node.get(e.to);
            const ra = a ? m.get(a) : undefined, rb = b ? m.get(b) : undefined;
            if (!ra || !rb) continue;
            if (a === b || ra.parent === b || rb.parent === a) one++;
            else if (lcClashes(nodes(ra.refs), nodes(rb.refs))) clash++;
          }
          console.error(
            `Learning Commons: ${one}/${pairs.length} alignments on one row or a parent and child; ${clash} cannot join`,
          );
          return grade(one / (pairs.length - clash), 0.95, 0);
        },
      ],
    ]],
    ["No model question is left open.", [
      // A SKIP_LLM build links an unasked ESCO skill and an unsnapped name to
      // nothing, and keeps an unclassified skill (NOTEs in stageDownward,
      // graph.ts, and in stagePostproc and stageFinalize, prereq.ts); these
      // three conditions show it.
      ["No ESCO skill is left unasked by stage downward.", () =>
        grade(
          stat("unasked", "3j_stats.json"),
          0,
          stat("esco_skills", "3j_stats.json"),
        )],
      ["Under 5% of named prereqs are unsnapped.", () =>
        grade(
          stat("unsnapped", "6_stats.json") / stat("names", "6_stats.json"),
          0.05,
          1,
        )],
      // Total failure: every skill unclassified. A build of 100 skills or
      // fewer passes below all of them.
      ["Under 100 skills have no class.", () => {
        const all = stat("skills", "7_stats.json");
        if (all < 1) {
          throw new Error(
            `${BUILD}/7_stats.json: expected at least one skill, received 0. Source: stage finalize. Fix: ${
              rerun(`${BUILD}/7_stats.json`)
            }`,
          );
        }
        return grade(
          stat("unclassified", "7_stats.json"),
          Math.min(100, all - 1),
          all,
        );
      }],
      // NOTE: Pass when Claude refused under 0.1% of the prompts of each judge
      // (stages onet and downward), fail at 1%. A refusal names a skill that
      // no build maps: its row drops in stage dedupe, and no rerun asks again
      // (JUDGE_REFUSAL_ASKS).
      // Alternative: 0 refusals. Then one prompt that Claude will never answer
      // fails the build for good.
      [
        "Claude refused under 0.1% of judge prompts.",
        () =>
          Math.min(
            ...([
              [ONET_MAP, () => readTable(ONET_MAP)],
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
    ]],
    ["ESCO, O*NET, and the school standards connect.", [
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
          const dwas = readCols(readTsv, ONET_DWAS, ["DWA ID"]).map(([d]) =>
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
              const [code, el, scale, v] of readCols(readTsv, f, [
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
            const [occ, rel, skill] of readCols(readCsv, ESCO_OCC_SKILLS, [
              "occupationUri",
              "relationType",
              "skillUri",
            ])
          ) {
            if (rel !== "essential") continue;
            (essential.get(occ) ?? essential.set(occ, []).get(occ)!).push(
              skill,
            );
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
      // NOTE: An ESCO skill or knowledge row passes when it holds, or reaches
      // through prereq edges, a Learning Commons row: the school layer
      // that a learner starts from. Pass at 95%, as for the K–12 reach below.
      // Alternative: reach a skill of depth 2 or less. Any skill with one prereq
      // passes it, so it grades nothing.
      [
        "At least 95% of ESCO skill and knowledge rows reach a Learning Commons row through prereq edges.",
        () => {
          const concepts = new Set(
            readCols(readCsv, ESCO_SKILLS, ["conceptUri"]).map(([u], k) =>
              escoRef(u, `${ESCO_SKILLS}:${k + 2}`)
            ),
          );
          const m = byId(), reach = new Set<string>();
          // order() puts each prereq before its skill.
          for (const id of order()) {
            const s = m.get(id)!;
            if (
              s.refs.some((r) => r.startsWith("learningcommons:")) ||
              s.prereqs.some((p) => reach.has(p))
            ) reach.add(id);
          }
          const rows = skills().filter((s) =>
            !topicIds().has(s.id) && s.refs.some((r) => concepts.has(r))
          );
          const hits = rows.filter((s) => reach.has(s.id)).length;
          console.error(
            `school reach: ${hits}/${rows.length} ESCO skill and knowledge rows reach a Learning Commons row`,
          );
          return grade(hits / rows.length, 0.95, 0);
        },
      ],
      // NOTE: Pass at 95%: every job rests on school skills, but a few
      // occupational skills (lift heavy loads, tolerate stress) have no K–12
      // standard below them. It and the path size condition share one
      // sample, `occ` (above).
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
    ]],
  ];

  const truth: Condition[] = [
    // NOTE: Precision per step that writes edges by model, over verdicts on
    // random edges: a verdict on an audit /sample page stores its edge source
    // (column sample). Pass when the low end of the Wilson 95% interval is
    // 80%, with 100 verdicts; fewer verdicts cap the score at their share. An
    // edge that left the graph leaves the count, so a fix that drops wrong
    // edges raises the share: judge a fresh sample after a large rebuild.
    // Alternative: one precision
    // over all edges. It hides a bad step behind a good one.
    ...MODEL_SOURCES.map((source): Condition => {
      const name =
        `At least 80% of the judged random ${source} edges are right (${JUDGED} verdicts).`;
      return [name, async () => {
        const { pairs, ids } = await gold();
        const mine = pairs.filter((p) =>
          p.sample === source && isEdge(ids.get(p.pre), ids.get(p.dep))
        );
        const right = mine.filter((p) => p.positive).length;
        console.error(
          `${GOLD}: ${right}/${mine.length} judged random ${source} edges are right. To judge more: deno task audit, then /sample?source=${source}`,
        );
        if (!mine.length) return 0;
        const score = grade(wilsonLow(right, mine.length), 0.8, 0);
        uncapped.set(name, score);
        return Math.min(score, mine.length / JUDGED);
      }];
    }),
    // NOTE: Pass at 90% of positives and under 10% of negatives: each gold
    // pair is a clear case a teacher or tradesperson would agree on, so a
    // sound graph gets nearly all. 10% covers a name that resolves to a
    // near-synonym row. A random edge judged right leaves the positives: it is
    // in the graph by construction. One judged wrong counts here once a build
    // drops the edge; until then precision counts it. Under 100
    // negatives the score is capped at their share.
    [
      `At least 90% of hand-gold prereq pairs (${GOLD}) are prereq paths in skills.tsv.`,
      async () => {
        const g = await gold();
        return grade(g.posHits / g.pos, 0.9, 0);
      },
    ],
    [
      `Under 10% of the pairs judged wrong are prereq paths in skills.tsv (${JUDGED} pairs).`,
      async () => {
        const g = await gold();
        return g.neg
          ? Math.min(grade(g.negHits / g.neg, 0.1, 1), g.neg / JUDGED)
          : 0;
      },
    ],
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
    // error in the edge or in a grade tag. Fail at 10%: at 100%, one bad edge
    // in ten scores 0.9. Edges with an ungraded end leave the count.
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
        return grade(bad / n, 0, 0.1);
      },
    ],
  ];

  const use: Condition[] = [
    // NOTE: Pass at a median of 60 prereqs, fail at 600: a path of 60 skills is
    // about a year at one a week. The recall conditions count any path, so more
    // edges always help them; this one and precision push back. Alternative:
    // cap the closure in postproc. It hides the step that writes the edges.
    [
      "The median job skill needs at most 60 prereqs, direct and indirect.",
      () => {
        const sizes = occ().map((s) => above()(s.id).size).filter((n) => n)
          .sort((a, b) => a - b);
        if (!sizes.length) {
          throw new Deno.errors.NotFound(
            `expected at least one sampled occupational skill (occ) with a prereq, received 0 of ${occ().length}. Stage prereq or postproc left them unlinked: sh chain.sh prereq`,
          );
        }
        const at = (q: number) => sizes[Math.floor(q * (sizes.length - 1))];
        console.error(
          `path size over ${sizes.length} job skills: median ${
            at(0.5)
          }, 90th percentile ${at(0.9)}`,
        );
        return grade(at(0.5), 60, 600);
      },
    ],
    // NOTE: data/_famous.tsv holds 100 names that people look up first. Claude
    // wrote it; do not tune a stage to it. A name passes when it matches a
    // skill with 1 to 200 prereqs, direct and indirect. No other condition
    // sees a broad skill: stage finalize turns one of class area into a topic
    // with no edges. Alternative: the skills of most occupations. They are
    // generic verbs, not what a learner types.
    [
      `At least 90% of the names in ${FAMOUS} match a skill with a path.`,
      async () => {
        const rows = readTsv(FAMOUS);
        const names = rows.slice(1).map((r) => r[col(rows, "name", FAMOUS)]);
        const ids = await resolveOn(
          names.map((n) => ({ pre: n, dep: n })),
          index(),
          skills(),
        );
        // "piano" folds to the O*NET tool "Pianos", which is no skill.
        for (const [n, id] of ids) {
          const refs = byId().get(id)!.refs;
          if (refs.length && refs.every((x) => x.startsWith("onet:tool/"))) {
            ids.delete(n);
          }
        }
        const missing = names.filter((n) => !ids.has(n));
        const size = (n: string) => above()(ids.get(n)!).size;
        const found = names.filter((n) => ids.has(n));
        const bare = found.filter((n) => size(n) === 0);
        const long = found.filter((n) => size(n) > 200);
        console.error(
          `${FAMOUS}: ${names.length} names; ${missing.length} match no skill (${
            missing.slice(0, 5).join(", ")
          }), ${bare.length} have no prereq (${
            bare.slice(0, 5).join(", ")
          }), ${long.length} need over 200 (${long.slice(0, 5).join(", ")})`,
        );
        return grade(
          (found.length - bare.length - long.length) / names.length,
          0.9,
          0,
        );
      },
    ],
    // NOTE: Pass at 200 direct dependents, fail at 2,000: a generic standard
    // ("Collect, analyze, and present information") under a thousand skills
    // tells none of them apart. Alternative: a lower cap in postproc. It cuts
    // true edges of reading and arithmetic with the filler.
    ["No skill is a direct prereq of over 200 skills.", () => {
      const n = new Map<string, number>();
      for (const s of skills()) {
        for (const p of s.prereqs) n.set(p, (n.get(p) ?? 0) + 1);
      }
      const [top, most] = [...n].reduce(
        (a, b) => b[1] > a[1] ? b : a,
        ["none", 0],
      );
      console.error(`hubs: ${top} is a direct prereq of ${most} skills`);
      return grade(most, 200, 2000);
    }],
    // NOTE: data/_sanity.tsv holds two kinds of row. A placement row (grade_from,
    // grade_to) puts a skill whose depth follows the school chain (math and
    // science chains, early literacy) in the bands of those grades: band =
    // grade + 2. A relative row (above, max_gap) puts a skill above each named
    // skill, by at most max_gap bands: accounting needs arithmetic, wherever
    // schools teach it. Claude wrote the rows; do not tune a stage to them.
    // Alternative: placement rows for every skill. They grade where schools
    // teach a skill, which depth bands do not claim (user, 10 Dec).
    ["At least 80% of the sanity skills sit in their expected band.", () => {
      const path = "data/_sanity.tsv";
      const rows = readTsv(path);
      const [iId, iFrom, iTo, iAbove, iGap] = [
        "id",
        "grade_from",
        "grade_to",
        "above",
        "max_gap",
      ].map((c) => col(rows, c, path));
      const m = byId();
      const bandOf = (id: string, k: number) => {
        const s = m.get(id);
        if (!s) {
          throw new Error(
            `${path}:${
              k + 2
            }: expected a skill id in skills.tsv, received "${id}". A rename moved it, or its source is parked: put its new id in the file.`,
          );
        }
        return s.difficulty;
      };
      // Band = grade + 2: K is band 2, grade 12 band 14.
      const gradeBand = (g: string) => (g === "K" ? 0 : Number(g)) + 2;
      const fit = rows.slice(1).filter((r, k) => {
        const b = bandOf(r[iId], k);
        const placed = /^(K|\d+)$/.test(r[iFrom]) && /^(K|\d+)$/.test(r[iTo]);
        const relative = r[iAbove] !== "" && /^\d+$/.test(r[iGap]);
        if (placed === relative || (placed && (r[iAbove] || r[iGap]))) {
          throw new Error(
            `${path}:${
              k + 2
            }: expected grade_from and grade_to (K or a number) with empty above and max_gap, or comma-joined ids in above and a number in max_gap with empty grades, received ${
              JSON.stringify([r[iFrom], r[iTo], r[iAbove], r[iGap]])
            }. Fix the row.`,
          );
        }
        if (placed) return gradeBand(r[iFrom]) <= b && b <= gradeBand(r[iTo]);
        return r[iAbove].split(",").every((a) => {
          const ba = bandOf(a, k);
          return ba < b && b - ba <= Number(r[iGap]);
        });
      });
      return grade(fit.length / (rows.length - 1), 0.8, 0);
    }],
    // NOTE: Pass at Spearman ρ 0.5 between depth and official start grade
    // (grade_start) over the graded rows. Depth sets the band and never reads a
    // grade, so the grades are evidence: a skill that schools teach later should
    // sit deeper on the whole. 0.5, not near 1: a skill can need little and
    // still come late in school. Alternative: O*NET job zone, as before. It
    // rates an occupation's preparation, not a skill's.
    ["Depth rises with official grade: Spearman ρ above 0.5.", () => {
      const graded = skills().filter((s) => s.grade_start !== null);
      const rho = spearman(
        graded.map((s) => depth().get(s.id)!),
        graded.map((s) => s.grade_start!),
      );
      console.error(
        `depth: ${graded.length} graded skills; Spearman ρ(depth, grade_start) ${
          rho.toFixed(3)
        }`,
      );
      return grade(rho, 0.5, 0);
    }],
    //
    // NOTE: Pass at 50%. Alternative: 80%. A broad skill ("solve problems")
    // sits only in topics too large to finish, and it needs no badge.
    ["At least 50% of skills count toward a badge.", () => {
      const inBadge = new Set([...badges(skills()).values()].flat());
      return grade(inBadge.size / skills().length, 0.5, 0);
    }],
    // TODO: A direct prereq sits near its skill in difficulty. The causes
    // on the builds before the source parking: a strand name as the prereq,
    // one shared word, and a school standard as the dependent in a band far
    // too high.
    //   1. Start after the sanity condition turns green: the largest cause
    //      was the dependent's band, not the edge.
    //   2. Most long edges come from stage downward, which links a job skill to
    //      a school standard on purpose. Grade the other sources alone first:
    //      snap writes most of the rest ("Supervise correctional procedures"
    //      needs "Supervise staff"). Read 50 of those. NOTE: Do not
    //      drop every long edge in postproc. Alternative: a span cap. It
    //      hides the step that writes the edge, and it drops true edges such
    //      as counting → cash handling.
    // ["Under 1% of prereq edges span 9 or more bands.", () => {
    //   const m = byId();
    //   const long = skills().flatMap((s) => s.prereqs.filter((p) => s.difficulty - m.get(p)!.difficulty >= 9));
    //   return grade(long.length / edgeCount(), 0.01, 1);
    // }],
    // NOTE: The status check grades no free disk space. Alternative: grade it here. It turns red in every project on the host when one disk fills.
    // TODO: Somebody opened a skill path this week.
    //   1. Needs a public page that counts visits; audit.ts is local.
    // ["Somebody opened a skill path this week.", () => visits()],
  ];

  const report: Record<string, { "0": number }> = {};
  const skipped: string[] = [];
  const skippedNames = new Set<string>();
  const failed: string[] = [];
  const measure = async (name: string, fn: Measure): Promise<number> => {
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
      skippedNames.add(name);
      score = 0;
    }
    console.error(
      `[status] ${score} in ${
        ((performance.now() - t0) / 1000).toFixed(1)
      } s: ${name}`,
    );
    if (score < 1) failed.push(name);
    return score;
  };
  let measured = 0;
  await withRawEmbeddingsMemo(async () => {
    for (const [name, body] of [...integrity, ...truth, ...use]) {
      if (typeof body === "function") {
        report[name] = { "0": await measure(name, body) };
        measured++;
        continue;
      }
      let pass = 0;
      for (const [check, fn] of body) if (await measure(check, fn) >= 1) pass++;
      measured += body.length;
      report[name] = { "0": pass / body.length };
    }
  });
  // NOTE: Compare with the last build, not with the best one. Alternative: a
  // committed best score. It needs a commit per build, and a decision by you
  // turns it red for good. A drop of under 2 points per build passes unseen,
  // and a red clears at the next build that changes skills.tsv. New verdicts
  // move a score too. A build with a skipped truth condition is no baseline:
  // its zeros would pass any score after it.
  const now: Baseline = {
    build: "",
    truth: Object.fromEntries(
      truth.map((
        [name],
      ) => [name, uncapped.get(name) ?? report[name]["0"]]),
    ),
  };
  const complete = truth.every(([name]) => !skippedNames.has(name));
  if (complete) now.build = await sha256Hex(readText(SKILLS_OUT.path));
  const stored = lastStatus();
  const [last, previous] = !complete
    ? [stored?.last ?? null, stored?.previous ?? null]
    : [
      now,
      (stored?.last?.build === now.build ? stored.previous : stored?.last) ??
        null,
    ];
  const base = complete ? previous : last;
  const drops = truth.flatMap(([name]) => {
    const was = base?.truth[name];
    // Above 1 a score only measures the margin.
    const drop = Math.min(1, was ?? 0) - Math.min(1, now.truth[name]);
    return was !== undefined && drop > 0 ? [{ name, drop }] : [];
  });
  for (const { name, drop } of drops) {
    console.error(
      `[status] ${drop.toFixed(3)} under the last build: ${name}`,
    );
  }
  report["No truth score fell by over 0.02 since the last build."] = {
    "0": grade(Math.max(0, ...drops.map((d) => d.drop)), 0.02, 0.2),
  };
  // The skills that the graded pairs name, for stage prereq's sample run
  // (PREREQ_SAMPLE, lib.ts). Names resolve against 3b_tagged_deduped.tsv: a
  // build stops before finalize until stage prereq pays for the classes of new rows. A source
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
    const pairs = goldPairs();
    const ids = await resolveOn(pairs, taggedIndex(), tagged());
    add(
      "gold",
      pairs.flatMap((p) => [p.pre, p.dep]).flatMap((l) => ids.get(l) ?? []),
    );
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
      `[status] ${skipped.length} of ${measured} checks skipped, each scored 0:\n${
        [...why].map(([m, n]) => `  ${n}: ${m}`).join("\n")
      }`,
    );
  }
  // NOTE: Pass at $30 in 30 days, fail at $60: a full prereq run costs about
  // $10. Alternative: the account's own cost report. It needs an admin key and
  // the network, and it mixes in other projects.
  // No file scores as no cost, so git tracks it.
  const since = new Date(gradedAt.getTime() - 30 * 86400_000).toISOString()
    .slice(0, 10);
  report["Claude batches cost under $30 in the 30 days before the build."] = {
    "0": grade(
      spent.filter((r) => r.day >= since).reduce(
        (usd, r) =>
          usd + r.in_tokens * GEN_PRICE.in + r.out_tokens * GEN_PRICE.out,
        0,
      ),
      30,
      60,
    ),
  };
  // Since process start. It fails above 30 s and scores 0 at 100 s.
  report["Stage status finishes in under 30 s."] = {
    "0": grade(performance.now() / 1000, 30, 100),
  };
  const result: StoredStatus = {
    graded_at: gradedAt.toISOString(),
    inputs,
    conditions: report,
    failed,
    last,
    previous,
  };
  writeAtomic(STATUS, JSON.stringify(result) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report).some((r) => !(r["0"] >= 1))) Deno.exit(1);
}

// ---------- dispatch ----------

// NOTE: chain.sh holds the stage order and is the full build. Alternative: a run
// with no stage. It has no timeout and no log file for each stage, and it does
// not skip stage trees.
const stages: Record<string, () => void | Promise<void>> = {
  list: stageList,
  enrich: stageEnrich,
  trees: stageTrees,
  embed: stageEmbed,
  tag: stageTag,
  onet: stageOnet,
  dedupe: stageDedupe,
  "seed-edges": stageSeedEdges,
  downward: stageDownward,
  difficulty: stageDifficulty,
  prereq: stagePrereq,
  snap: stageSnap,
  postproc: stagePostproc,
  finalize: stageFinalize,
  status: stageStatus,
};

await Deno.mkdir(BUILD, { recursive: true });
const arg = Deno.args[0] ?? "";
if (arg === "report") printStatus();
// hasOwn: "constructor" and "toString" are inherited, not stages.
else if (Object.hasOwn(stages, arg)) await stages[arg]();
else {
  throw new Error(
    `pipeline.ts: expected a stage (${
      Object.keys(stages).join(", ")
    }) or report, received "${arg}". The full build is: sh chain.sh`,
  );
}
