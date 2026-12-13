import { assert, assertEquals, assertGreater } from "@std/assert";
import { parse as parseCsv } from "@std/csv";
import { judgeAnswer, pickAnswer } from "./graph.ts";
import {
  khanSeedEdges,
  readKhan,
  readMetacademy,
  unseenHeld,
} from "./sources.ts";
import {
  cleanDef,
  col,
  downwardHash,
  expertScores,
  heldOut,
  lightcastHash,
  listDefects,
  parseTable,
  poolHash,
  readCrosswalk,
  readCsv,
  readText,
  readTsv,
  resolveConcept,
  skillIndex,
  stronglyConnected,
  TAGGED_RAW,
  writeAtomic,
} from "./lib.ts";

// Stage list runs for real on a sample of the data, without Ollama. Every
// other stage runs on a small fixture build.
const PIPELINE = new URL("./pipeline.ts", import.meta.url).pathname;
const CONFIG = new URL("./deno.json", import.meta.url).pathname;
// NOTE: At most RUN_SLOTS fixture runs at once, and stage list over the full
// data starts first, so it keeps a performance core: this M4 Pro has 10. It is
// the longest run, and every list test waits on it. Alternative: start every
// run at once. About 60 runs then crowd it, and it runs a third slower.
const RUN_SLOTS = 6;
let freeSlots = RUN_SLOTS;
const waiting: (() => void)[] = [];
const run = async (
  args: string[],
  cwd: string,
  boundMs: number,
  env: Record<string, string> = {},
) => {
  if (freeSlots) freeSlots--;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--cached-only",
        "--config",
        CONFIG,
        PIPELINE,
        ...args,
      ],
      cwd,
      // No fixture run may pay for a Claude call: the key is empty, or it is
      // fake and goes to fakeClaude.
      env: { ANTHROPIC_API_KEY: "", ...env },
      // The bound starts when the run does, not while it waits for a slot.
      signal: AbortSignal.timeout(boundMs),
      stdout: "piped",
      stderr: "piped",
    }).output();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else freeSlots++;
  }
};

// Every fixture run starts at load, so the runs overlap. A test awaits its own.
const early = <T>(f: () => Promise<T>) => {
  const p = f();
  p.catch(() => {});
  return () => p;
};
const LIST_BOUND_MS = 30_000;
// Each list run here works in a temp dir, so it cannot overwrite the real
// build/. `own` names a data folder that the caller fills; such a run sees
// the SMALL copies below.
const HEAD_ROWS = 200;
const HEAD_BYTES = 100_000;
// NOTE: An error-case run reads small copies of Learning Commons, ESCO, and
// O*NET, made once per test process in a shared temp folder. It asserts on one
// source only. Alternative: link the full files. They cost about 5.5 s of CPU
// per run (72k standards through deno-dom, and the big ESCO and O*NET tables).
// Lightcast stays whole: it carries the 20,000-row floor of stage list at
// 0.1 s of CPU.
const SMALL = ["learningcommons", "esco", "onet"];
const SMALL_ROWS = 300;
const small = (() => {
  let dir = "";
  return (): string => {
    if (dir) return dir;
    dir = Deno.makeTempDirSync({ prefix: "small-" });
    addEventListener("unload", () => Deno.removeSync(dir, { recursive: true }));
    for (const d of SMALL) Deno.mkdirSync(`${dir}/${d}`);
    // ESCO and O*NET: the header plus HEAD_ROWS records of each big file.
    for (const d of ["esco", "onet"]) {
      for (const f of Deno.readDirSync(`data/${d}`)) {
        const from = `${Deno.cwd()}/data/${d}/${f.name}`;
        const to = `${dir}/${d}/${f.name}`;
        if (Deno.statSync(from).size < HEAD_BYTES) Deno.symlinkSync(from, to);
        else {
          // A quoted field can span lines: a record ends at an even quote count.
          const kept: string[] = [];
          let records = 0, quotes = 0;
          for (const line of Deno.readTextFileSync(from).split("\n")) {
            kept.push(line);
            quotes += line.split('"').length - 1;
            if (quotes % 2 === 0 && ++records > HEAD_ROWS) break;
          }
          Deno.writeTextFileSync(to, kept.join("\n") + "\n");
        }
      }
    }
    // Items come first in the export and edges last, so no edge dangles.
    const r = new Deno.Command("sh", {
      args: [
        "-c",
        `gzip -dc data/learningcommons/graph.jsonl.gz | head -n ${
          SMALL_ROWS + 1
        } | gzip -c > ${dir}/learningcommons/graph.jsonl.gz`,
      ],
      stderr: "piped",
    }).outputSync();
    assertEquals(r.code, 0, new TextDecoder().decode(r.stderr));
    return dir;
  };
})();
const listDir = (own = ""): string => {
  const dir = Deno.makeTempDirSync({ prefix: "list-" });
  Deno.mkdirSync(`${dir}/build`);
  Deno.mkdirSync(`${dir}/data`);
  if (own) Deno.mkdirSync(`${dir}/data/${own}`, { recursive: true });
  for (const d of Deno.readDirSync("data")) {
    if (d.name === own) continue;
    if (own && SMALL.includes(d.name)) {
      Deno.symlinkSync(`${small()}/${d.name}`, `${dir}/data/${d.name}`);
    } else {
      Deno.symlinkSync(`${Deno.cwd()}/data/${d.name}`, `${dir}/data/${d.name}`);
    }
  }
  // The enrich caches that stage list applies: copies, since a stage writes
  // build files in place.
  for (const f of Deno.readDirSync("build")) {
    if (/^1[b-i]_[a-z_]+\.tsv$/.test(f.name)) {
      Deno.copyFileSync(`build/${f.name}`, `${dir}/build/${f.name}`);
    }
  }
  return dir;
};
const LIST = listDir();
addEventListener("unload", () => Deno.removeSync(LIST, { recursive: true }));
const t0 = performance.now();
const listP = run(["list"], LIST, LIST_BOUND_MS);
const seedHeader = "src_id\tdst_id\tsource\tconfidence\tholdout\tfallback\n";

Deno.test("list: every row has 6 fields, a slug id, a title, and sources; ids are unique", () => {
  assertEquals(header, [
    "id",
    "title",
    "description",
    "sources",
    "tags",
    "refs",
  ]);
  assertGreater(rows.length, 20000, "too few rows");
  for (const [i, c] of rows.entries()) {
    assertEquals(c.length, 6, `row ${i + 2} has ${c.length} fields`);
    assert(
      /^[a-z0-9]+(-[a-z0-9]+)*$/.test(c[0]) && c[0].length <= 80,
      `row ${
        i + 2
      } bad slug (expected ^[a-z0-9]+(-[a-z0-9]+)*$, at most 80 chars): ${
        c[0]
      }`,
    );
    assert(c[1] && c[3], `row ${i + 2} lacks a title or sources`);
  }
  assertEquals(
    new Set(rows.map((c) => c[0])).size,
    rows.length,
    "duplicate ids",
  );
  const canapes = rows.find((c) => c[1] === "Prepare canapés");
  assertEquals(canapes?.[0], "prepare-canapes");
});

// Each source item lands once: on a row's refs, or on a rejection.
Deno.test("list: each source ref sits on one row or one rejection; each ESCO concept is one row", () => {
  const rejected = Deno.readTextFileSync(`${LIST}/build/1n_rejected.tsv`)
    .split("\n").slice(1, -1).map((l) => l.split("\t"));
  const all = [
    ...rows.flatMap((c) => c[5] ? c[5].split(",") : []),
    ...rejected.map(([ref]) => ref),
  ];
  assertEquals(all.length, new Set(all).size, "a ref sits in two places");
  const reasons = new Set(rejected.map(([, why]) => why));
  for (const why of ["certification", "long-title", "scaffolding-type"]) {
    assert(reasons.has(why), `no rejection for ${why}`);
  }
  // Every ESCO skill and skill group: one row each, or a rejection.
  const esco = rows.map((c) =>
    c[5].split(",").filter((r) => r.startsWith("esco:"))
  );
  assertEquals(
    esco.filter((r) => r.length > 1),
    [],
    "a row holds two ESCO concepts",
  );
  assertEquals(
    all.filter((r) => r.startsWith("esco:")).length,
    escoConcepts,
  );
  // C# and C++ share the key "c", and stay two rows.
  for (const t of ["C#", "C++"]) {
    assert(
      rows.some((c) => c[1] === t && c[5].startsWith("esco:")),
      `no ESCO row titled ${t}`,
    );
  }
  assert(
    rows.some((c) =>
      c[1] === "Language skills and knowledge" &&
      c[4].split(",").includes("esco:group")
    ),
    "no row for the ESCO group language skills and knowledge",
  );
});

Deno.test("list: each Khan exercise is a khan:<Code> ref on a row of its Display Name, or a rejection", () => {
  const rejected = new Set(
    Deno.readTextFileSync(`${LIST}/build/1n_rejected.tsv`).split("\n")
      .map((l) => l.split("\t")[0]),
  );
  const titleOf = new Map(
    rows.flatMap((c) => c[5].split(",").map((r) => [r, c[1]])),
  );
  const k = readKhan();
  const lost = k.exercises.filter((e) =>
    !titleOf.has(`khan:${e.code}`) && !rejected.has(`khan:${e.code}`)
  );
  assertEquals(lost, []);
  // Code 14 "Add within 10" titles its row.
  assertEquals(titleOf.get("khan:14"), "Add within 10");
});

Deno.test("list: a summary names a task whose slug overflows", () => {
  // O*NET task "Design or implement plant warehousing strategies for
  // production materials or finished products" (slug over 80 characters).
  assert(
    rows.some((c) =>
      c[1] === "Designing plant warehousing strategies for production materials"
    ),
    "the summary did not apply",
  );
});

Deno.test("enrich: a definition that says cannot is an answer; a first-person hedge is not", () => {
  const def =
    "A class in object-oriented programming that cannot be instantiated.";
  assertEquals(cleanDef(def), def);
  assertEquals(
    cleanDef("I cannot define this skill without more context."),
    "",
  );
  assertEquals(cleanDef("I'm not familiar with this term."), "");
  for (
    const refusal of [
      "Unable to provide a definition for this term.",
      "Cannot determine the meaning of this term.",
      "Not familiar with this term.",
      "We cannot define this term.",
      "I can’t help with that",
      "I don’t have information on this term.",
      "Sorry, I couldn't find a definition.",
      "I would need more information.",
    ]
  ) assertEquals(cleanDef(refusal), "", refusal);
  for (
    const d of [
      "Transportation for people who cannot use fixed-route transit.",
      "Inability to swallow food or liquid.",
      "Roman numeral I can't appear four times in a row.",
    ]
  ) assertEquals(cleanDef(d), d);
  // A self-correction keeps the text after its last revision label; a reply
  // with no clean revision is not an answer.
  assertEquals(
    cleanDef(
      "Keychain is a secure storage system that holds passwords, keys, certificates, and other credentials. Wait, that's over 100 characters and begins with the skill name. Corrected version: A secure credential store that holds passwords, keys, and certificates.",
    ),
    "A secure credential store that holds passwords, keys, and certificates.",
  );
  // With no revision label, the draft before the self-check is the answer.
  assertEquals(
    cleanDef(
      "An interactive program for designing subsonic airfoils. Wait, that exceeds 100 characters? Count: about 60.",
    ),
    "An interactive program for designing subsonic airfoils.",
  );
  for (
    const r of [
      "Let me check the constraints for Transbase: under 100 characters, not beginning with skill name.",
      "BladeLogic is a BMC Software automation platform. Count: that's about 118 characters, too long. Shorter: BMC tool for automating server configuration. Still long.",
    ]
  ) assertEquals(cleanDef(r), "", r);
});

Deno.test("list: a SKIP infill answer leaves no description", () => {
  assertEquals(rows.filter((c) => c[2] === "SKIP").map((c) => c[0]), []);
});

Deno.test("list stats: every source contributes, and dedupe merged rows", () => {
  const s = JSON.parse(Deno.readTextFileSync(`${LIST}/build/1_stats.json`));
  for (
    const src of [
      "esco",
      "onet",
      "lightcast",
      "learningcommons",
      "foundation",
      "khan",
    ]
  ) {
    assertGreater(s.per_source[src], 0, `${src} has 0 rows`);
  }
  assertGreater(s.dedupe_collisions, 0, "no dedupe collisions");
});

// REG-EC1, REG-EC2, REG-R5: metadata, question, and scaffolding title prefixes.
// REG-TG2: deriveDisplay falls back to code:* tags, so a short one becomes a display title.
// Mojibake is UTF-8 read as Windows-1252: a lead byte (Â, Ã, â) followed by a char
// from the 0x80–0xBF continuation range as cp1252 shows it. A lone Â is a mangled
// no-break space after the pipeline collapses whitespace.
Deno.test("list: no bad title prefix, emphasis, short code:* tag, or double-encoded UTF-8", () => {
  const d = listDefects(
    rows.map((c) => ({ title: c[1], description: c[2], tags: c[4] })),
  );
  for (const [kind, bad] of Object.entries(d)) {
    assertEquals(bad.slice(0, 5), [], `${bad.length} rows with ${kind}`);
  }
  assert(
    rows.some((c) => c[1] === "Encode words with or after w read /er/"),
    "emphasis around single letters stayed",
  );
});

// The cycles of a pair list: stronglyConnected leaves out a node in no cycle.
const cyclesOf = (pairs: { pre: string; dep: string }[]) => {
  const succ = new Map<string, string[]>();
  for (const p of pairs) succ.set(p.pre, [...succ.get(p.pre) ?? [], p.dep]);
  return stronglyConnected(succ);
};

Deno.test("readKhan: every prereq names an exercise, through a split or an alias; no self-loop or cycle", () => {
  const k = readKhan();
  assertEquals(k.exercises.length, 1486);
  const pre = (dep: string) =>
    k.pairs.filter((p) => p.dep === dep).map((p) => p.pre).sort();
  // polynomial-identities: three names with no semicolon between them.
  assertEquals(pre("927"), ["797", "838", "872"]);
  // addition_2: the retired slug addition-and-subtraction-within-10.
  assertEquals(pre("33"), ["14"]);
  assertEquals(k.pairs.filter((p) => p.pre === p.dep), []);
  assertEquals(cyclesOf(k.pairs), []);
  // Each KHAN_CYCLE_DROPS entry drops one pair, and stage seed-edges
  // quarantines it.
  const name = new Map(k.exercises.map((e) => [e.code, e.name]));
  assertEquals(
    k.cycleDrops.map((p) => `${name.get(p.pre)}->${name.get(p.dep)}`).sort(),
    [
      "find-limits-using-trig-identities->limits-of-piecewise-functions",
      "recognizing_slope->secants-and-average-rate-of-change",
    ],
  );
});

// Runs f with cwd at a temp dir that holds `files`. f must not await: tests
// that read relative paths would see the temp dir.
const inDir = <T>(files: Record<string, string>, f: () => T): T => {
  const dir = Deno.makeTempDirSync();
  for (const [path, body] of Object.entries(files)) {
    Deno.mkdirSync(`${dir}/${path.slice(0, path.lastIndexOf("/") + 1)}`, {
      recursive: true,
    });
    Deno.writeTextFileSync(`${dir}/${path}`, body);
  }
  const cwd = Deno.cwd();
  Deno.chdir(dir);
  try {
    return f();
  } finally {
    Deno.chdir(cwd);
    Deno.removeSync(dir, { recursive: true });
  }
};
const errorOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

Deno.test("readKhan: an alias whose target is gone, or a cycle drop that matches no pair, stops the reader", () => {
  const KHAN = "data/khanacademy/khandata.tsv";
  const head =
    "Code\tData Name\tPrereq(s)\tH-Position\tV-Position\tDisplay Name\tLink to Practice problem\n";
  const gone = errorOf(() =>
    inDir({ [KHAN]: head + "1\tcount\troot\t0\t0\tCount\t\n" }, readKhan)
  );
  assert(
    gone.includes(
      'KHAN_ALIAS maps "addition-and-subtraction-within-10" to "put-together"',
    ) && gone.includes("received no such exercise"),
    gone,
  );
  // Without its prereq recognizing_slope, the secant exercise closes no cycle.
  const real = Deno.readTextFileSync(KHAN);
  const cut = real.replace(
    "\tsecants-and-average-rate-of-change\trecognizing_slope\t",
    "\tsecants-and-average-rate-of-change\troot\t",
  );
  assert(cut !== real);
  const stale = errorOf(() => inDir({ [KHAN]: cut }, readKhan));
  assert(
    stale.includes(
      'KHAN_CYCLE_DROPS entry "recognizing_slope->secants-and-average-rate-of-change"',
    ) && stale.includes("received no such pair"),
    stale,
  );
});

Deno.test("khanSeedEdges: each end resolves by its khan:<Code> ref; a missing or merged end is quarantined", () => {
  const ex = (code: string, name: string) => ({ code, name, display: name });
  const k = khanSeedEdges(
    [
      { id: "counting", refs: ["khan:1"] },
      // Exercises 2 and 3 merged into one row.
      { id: "add", refs: ["esco:x", "khan:2", "khan:3"] },
    ],
    {
      exercises: [
        ex("1", "count"),
        ex("2", "add-a"),
        ex("3", "add-b"),
        ex("4", "gone"),
      ],
      pairs: [
        { pre: "1", dep: "2" },
        { pre: "2", dep: "3" },
        { pre: "1", dep: "4" },
      ],
      cycleDrops: [{ pre: "2", dep: "1" }],
    },
  );
  assertEquals(k.edges, [{ src: "counting", dst: "add", raw: "count->add-a" }]);
  assertEquals(k.dropped, [
    "khan:2\tkhan:3\tkhan\tadd-a->add-b\tself-loop\tself-loop",
    "khan:1\tkhan:4\tkhan\tcount->gone\tok\tno-skill",
    "khan:2\tkhan:1\tkhan\tadd-a->count\tcycle-drop\tcycle-drop",
  ]);
});

Deno.test("readMetacademy: Metacademy's own concept pairs, with no self-loop, two-way pair, cycle, or U+FFFD", () => {
  const ps = readMetacademy();
  assertEquals(ps.length, 419);
  const keys = new Set(ps.map((p) => `${p.pre}\t${p.dep}`));
  assertEquals(ps.filter((p) => p.pre === p.dep), []);
  assertEquals(ps.filter((p) => keys.has(`${p.dep}\t${p.pre}`)), []);
  assertEquals(cyclesOf(ps), []);
  assertEquals(
    ps.filter((p) => `${p.pre}${p.dep}`.includes("�")),
    [],
  );
  const path =
    "data/metacademy/Metacademy-prerequisite-pairs-transformed-to-wikipedia.csv";
  const empty = errorOf(() =>
    inDir(
      { [path]: "MA preq,MA concept\nlimit,derivative\n,integral\n" },
      readMetacademy,
    )
  );
  assert(
    empty.includes(`${path}:3: expected "MA preq" and "MA concept"`) &&
      empty.includes('received ["","integral"]'),
    empty,
  );
});

// A negative that reverses a positive is allowed: it records the order.
Deno.test("gold edges: no duplicate, self, two-way positive, positive cycle, or negative that positives imply", () => {
  const rows = Deno.readTextFileSync("data/_gold_edges.tsv").split("\n")
    .slice(1, -1).map((l) => l.split("\t"));
  const pairs = rows.map(([pre, dep, label]) => ({
    pre: pre.toLowerCase(),
    dep: dep.toLowerCase(),
    positive: label === "1",
  }));
  const keys = pairs.map((p) => `${p.pre} -> ${p.dep}`);
  assertEquals(keys.filter((k, i) => keys.indexOf(k) !== i), [], "duplicates");
  assertEquals(pairs.filter((p) => p.pre === p.dep), [], "self pairs");
  const next = new Map<string, string[]>();
  for (const p of pairs.filter((p) => p.positive)) {
    next.set(p.pre, [...next.get(p.pre) ?? [], p.dep]);
  }
  const reach = (from: string) => {
    const seen = new Set<string>();
    const todo = [...next.get(from) ?? []];
    while (todo.length) {
      const x = todo.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      todo.push(...next.get(x) ?? []);
    }
    return seen;
  };
  assertEquals(
    pairs.filter((p) => p.positive && reach(p.dep).has(p.pre)).map((p) =>
      `${p.pre} -> ${p.dep}`
    ),
    [],
    "positives that close a cycle, or run both ways",
  );
  assertEquals(
    pairs.filter((p) => !p.positive && reach(p.pre).has(p.dep)).map((p) =>
      `${p.pre} -> ${p.dep}`
    ),
    [],
    "negatives that a chain of positives implies",
  );
});

// A small build that passes every status condition. Each test mutates a copy.
type Fixture = Record<string, string | Uint8Array>;
const gzip = async (text: string) =>
  new Uint8Array(
    await new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
// LectureBank files in the layout of the clone. Topics: 1 counting, 2 addition,
// 3 calculus, 4 multiplication. Pair 1->2 is a graph edge, 2->3 sits two edges
// apart, 1->4 likewise, and 1->3 is annotated 0 with no edge. Topic 9 has no
// name, as ids 210 and 211 have none in LB1.
const lbFixture = (
  positives = ["1,2,1", "2,3,1", "1,4,1", "1,3,0", "9,1,1"],
): Fixture => {
  const names = ["counting", "addition", "calculus", "multiplication"];
  const d = "data/lecturebank/LB-Paper";
  const ann = positives.join("\n") + "\n";
  const topics = (sep: string) =>
    names.map((n, i) => `${i + 1}${sep}${n}`).join("\r\n") + "\r\n";
  return {
    [`${d}/208topics.csv`]:
      names.map((n, i) =>
        `${i + 1},${n}${i == 2 ? ",NULL,NULL" : ",http://x/y"}`
      ).join("\n") + "\n",
    [`${d}/prerequisite_annotation.csv`]: ann,
    [`${d}/LectureBank2/data/322topics_final.tsv`]: topics("|"),
    [`${d}/LectureBank2/data/final_new_annotation.csv`]: ann,
    [`${d}/LectureBankCD/data/CV.topics.tsv`]: topics("\t"),
    [`${d}/LectureBankCD/data/CV.annotation.csv`]: ann,
    [`${d}/LectureBankCD/data/BIO.topics.tsv`]: topics("\t"),
    [`${d}/LectureBankCD/data/BIO.annotation.csv`]: ann,
  };
};
// Junyi rates "Exercise_B is a prereq of Exercise_A" from 1 to 9; over 5 is a
// positive. The same pairs as lbFixture, as exercise names.
const junyiFixture = (
  rows = [
    "addition_1,counting,7",
    "calculus,addition_1,6",
    "multiplication,counting,8",
    "calculus,counting,2",
  ],
): Fixture => {
  const csv = "Exercise_A,Exercise_B,Similarity_avg,Similarity_raw," +
    "Difficulty_avg,Difficulty_raw,Prerequisite_avg,Prerequisite_raw\n" +
    rows.map((r) => {
      const [a, b, p] = r.split(",");
      return `${a},${b},5,5_5,5,5_5,${p},${p}_${p}`;
    }).join("\n") + "\n";
  return {
    "data/junyi/relationship_annotation_training.csv": csv,
    "data/junyi/relationship_annotation_testing.csv": csv,
  };
};
const goodBuild = (): Fixture => {
  const skills: [string, number, string, string, string][] = [
    ["counting", 1, "", "", "cell-division"],
    ["addition", 2, "counting", "", ""],
    ["multiplication", 4, "addition", "", ""],
    ["calculus", 15, "multiplication", "", ""],
    ["cell-division", 8, "counting", "", "biology"],
    [
      "create-a-simple-computer-application-program-using-javascript-and-html",
      11,
      "counting",
      "software-developers",
      "",
    ],
    // accounting-records: an area skill's id as a topic, not a junk tag.
    [
      "calculate-derivatives",
      15,
      "calculus",
      "",
      "accounting-records,addition",
    ],
  ];
  const emb = new Float32Array(skills.length * 768);
  skills.forEach((_, i) => emb[i * 768] = i + 1);
  // skills.tsv only, for the depth, grade order, and K–12 conditions.
  const out: Record<string, [string, string, string]> = {
    counting: ["", "0", "0"],
    addition: ["", "1", "1"],
    "cell-division": ["biological-technicians", "", ""],
    calculus: ["mathematician", "", ""],
  };
  // The ESCO spine: group G on calculus, skill A on counting, skill B on
  // addition. B has two broader concepts, A and G, and A's chain holds G.
  // Skill D on calculate-derivatives has parent G, and its other broader
  // concept B is no ancestor, so B's row is a topic of it.
  // The spine topics: the other broader concepts and the O*NET element topics.
  const spine: Record<string, [string, string, string]> = {
    calculus: ["", `esco:${ESCO_G}`, ""],
    // Lightcast KS1 sits on A's row: stage list matched its name, as did
    // Khan exercise 1.
    counting: [
      "calculus",
      `esco:${ESCO_A},lightcast:KS1,khan:1`,
      "cell-division",
    ],
    addition: ["counting", `esco:${ESCO_B},learningcommons:n1`, ""],
    // A DWA that stage onet put under B (child).
    multiplication: ["addition", "onet:4.A.1.a.1.I01.D01", ""],
    // The O*NET element Mathematics, a topic of counting (A).
    "cell-division": ["", "onet:2.A.1.e", ""],
    "calculate-derivatives": ["calculus", `esco:${ESCO_D}`, "addition"],
  };
  // skills.tsv goes last, so that it is newer than the build tables: stage
  // status grades a skills.tsv older than 3b_tagged_deduped.tsv as stale.
  const tables: Fixture = {
    "skills.tsv": [
      "id\ttitle\tdisplay_title\tdescription\tdifficulty\tprereqs\toccupations\ttopics\tgrade_start\tgrade_end\tsources\tparent\trefs",
      ...skills.map(([id, band, pre, occ, top]) => {
        const [o, gs, ge] = out[id] ?? ["", "", ""];
        const [parent, refs] = spine[id] ?? ["", ""];
        return [
          id,
          id,
          id,
          "",
          band,
          pre,
          o || occ,
          top,
          gs,
          ge,
          "foundation",
          parent,
          refs,
        ].join("\t");
      }),
    ].join("\n") + "\n",
  };
  return {
    "build/1_skills.tsv":
      "id\ttitle\tdescription\tsources\ttags\trefs\naddition\tAddition\t\tlearningcommons\tgrade:1\tlearningcommons:n1\ncounting\tCounting\t\tkhan\tkhan:exercise\tkhan:1\n",
    "build/1n_rejected.tsv":
      "ref\treason\nlearningcommons:n9\tpure-verb\nonet:100\tsupplemental-task\n",
    "build/7_rejected.tsv": "ref\treason\n",
    // A tool and a technology that few occupations list drop as rare.
    "build/3d_onet_links.tsv":
      `ref\tlink\ttarget\nonet:tool/11111111\trare\t\nonet:tech/microsoft%20excel\trare\t\nonet:4.A.1.a.1.I01.D01\tchild\tesco:${ESCO_B}\n`,
    "build/3b_rejected.tsv":
      "ref\treason\nonet:tool/11111111\tonet-rare\nonet:tech/microsoft%20excel\tonet-rare\n",
    // The judge caches: Claude answered every prompt.
    "build/3c_onet_map.tsv.gz":
      `onet:4.A.1.a.1.I01.D01\tchild esco:${ESCO_B}\n`,
    "build/3e_lightcast_map.tsv.gz":
      "lightcast:L0\t00000000 same onet:4.A.1.a.1.I01.D01\n",
    "build/3i_downward_map.tsv.gz": [ESCO_G, ESCO_A, ESCO_B, ESCO_D].map((u) =>
      `esco:${u}\t0000abcd tag onet:4.A.1.a.1.I01.D01\n`
    ).join(""),
    // KS1 by name; L0 same as the DWA under B, so child of B; L1 to L99
    // child of A.
    "build/3f_lightcast_links.tsv": [
      "ref\tanswer",
      `lightcast:KS1\tsame esco:${ESCO_A}`,
      "lightcast:L0\tsame onet:4.A.1.a.1.I01.D01",
      ...Array.from(
        { length: 99 },
        (_, i) => `lightcast:L${i + 1}\tchild esco:${ESCO_A}`,
      ),
    ].join("\n") + "\n",
    "data/esco/skillGroups_en.csv":
      `conceptType,conceptUri,preferredLabel\nSkillGroup,${ESCO}${ESCO_G},g\n`,
    "data/onet/Task Statements.txt":
      "O*NET-SOC Code\tTask ID\tTask\tTask Type\n15-2021.00\t100\tProve theorems.\tSupplemental\n",
    "data/onet/Tools Used.txt":
      "O*NET-SOC Code\tExample\tCommodity Code\tCommodity Title\n15-2021.00\tAbacus\t11111111\tAbaci\n",
    "data/onet/Technology Skills.txt":
      "O*NET-SOC Code\tExample\tCommodity Code\tCommodity Title\n15-2021.00\tMicrosoft Excel\t43232110\tSpreadsheet software\n",
    "data/esco/skills_en.csv": `conceptType,conceptUri,preferredLabel\n${
      [ESCO_A, ESCO_B].map((u) => `KnowledgeSkillCompetence,${ESCO}${u},x\n`)
        .join("")
    }`,
    "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([
      [ESCO_A, ESCO_G, "SkillGroup"],
      [ESCO_B, ESCO_A, "KnowledgeSkillCompetence"],
      [ESCO_B, ESCO_G, "SkillGroup"],
      [ESCO_D, ESCO_G, "SkillGroup"],
      [ESCO_D, ESCO_B, "KnowledgeSkillCompetence"],
    ]),
    "data/esco/occupationSkillRelations_en.csv":
      `occupationUri,relationType,skillUri\nhttp://data.europa.eu/esco/occupation/m,essential,${ESCO}${ESCO_A}\n`,
    "data/onet/Skills.txt": onetRated(4.5),
    "data/onet/Knowledge.txt": onetRated(null),
    "data/onet/Abilities.txt": onetRated(null),
    "data/onet/DWA Reference.txt":
      "Element ID\tIWA ID\tDWA ID\tDWA Title\n4.A.1.a.1\t4.A.1.a.1.I01\t4.A.1.a.1.I01.D01\tReview art.\n",
    "data/lightcast/skills.json": '{"data":[{"id":"KS1"}]}',
    "build/1e_seed_edges.tsv":
      "src_id\tdst_id\tsource\tconfidence\tholdout\tfallback\ncounting\taddition\tkhan\t1.00\t0\t0\ncounting\tcalculus\tmetacademy\t1.00\t1\t0\n",
    "build/6_edges.tsv": [
      "skill_id\tprereq_id\tsource",
      ...skills.filter(([, , pre]) => pre).map(([id, , pre]) =>
        `${id}\t${pre}\tpick`
      ),
    ].join("\n") + "\n",
    "build/2_ids.tsv": skills.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": new Uint8Array(emb.buffer),
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\n",
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      // Multiplication is also a grade 3 school standard (stage downward).
      ...skills.map(([id, , , occ, top]) => {
        const [parent, refs, spineTopics] = spine[id] ?? ["", "", ""];
        const tags = id === "multiplication" ? "grade:03" : "";
        return [
          id,
          id,
          "",
          "foundation",
          tags,
          occ,
          top,
          refs,
          parent,
          spineTopics,
        ]
          .join("\t");
      }),
    ].join("\n") + "\n",
    // Each ESCO row links to the standard multiplication, in its subject. It goes after
    // 3b_tagged_deduped.tsv: stage status grades older links as stale.
    "build/3j_downward_links.tsv": [
      "id\tstandards\treason\tsubject",
      ...["calculus", "counting", "addition", "calculate-derivatives"].map((
        id,
      ) => `${id}\tmultiplication\t\tin`),
    ].join("\n") + "\n",
    "build/4_difficulty.tsv": [
      "id\tdifficulty_raw",
      ...skills.map(([id, band]) => `${id}\t${band}`),
    ].join("\n") + "\n",
    "build/4_stats.json": JSON.stringify({
      seed_pairs: 100,
      seed_cycle_pairs: 0,
    }),
    "build/1_stats.json": JSON.stringify({
      raw_rows: 1000,
      empty_key_drops: 0,
      empty_slug_drops: 0,
      // The refs that stage list read, by source: each sits on a list row or
      // a list rejection above.
      read_refs: {
        esco: 0,
        onet: 1,
        lightcast: 0,
        learningcommons: 2,
        khan: 1,
      },
    }),
    // Stage postproc snapped every named prereq, and stage finalize
    // classified every skill.
    "build/6_stats.json": JSON.stringify({ names: 100, unsnapped: 0 }),
    "build/7_stats.json": JSON.stringify({ skills: 7, unclassified: 0 }),
    // Stage downward asked every ESCO skill.
    "build/3j_stats.json": JSON.stringify({ esco_skills: 4, unasked: 0 }),
    "data/khanacademy/khandata.tsv":
      "Code\tData Name\tPrereq(s)\tH-Position\tV-Position\tDisplay Name\tLink to Practice problem\n1\tcounting\troot\t0\t0\tCounting\t\n",
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition\ncell-division\tnone\n",
    "build/5d_testable.tsv.gz": skills.map(([id]) => `${id}\ttask\n`).join("") +
      "accounting-records\tarea\n",
    // Fixture bands: addition 2 (K-1 is bands 2-3), calculus 15 (11-13 is
    // 13-15), calculate-derivatives 15 above addition 2 and counting 1.
    "data/_sanity.tsv":
      "id\tsubject\tgrade_from\tgrade_to\tabove\tmax_gap\twhy\naddition\tmath\tK\t1\t\t\tx\ncalculus\tmath\t11\t13\t\t\tx\ncalculate-derivatives\tmath\t\t\taddition,counting\t14\tx\n",
    ...lbFixture(),
    ...junyiFixture(),
    // A path, a direct edge; a reversed pair, an unrelated pair. The last
    // runs from a school standard to an ESCO skill: a downward link.
    "data/_gold_edges.tsv":
      "prereq\tskill\tlabel\twhy\naddition\tcalculus\t1\tx\ncounting\taddition\t1\tx\ncalculus\tcounting\t0\tx\ncell division\tmultiplication\t0\tx\nmultiplication\tcalculate derivatives\t1\tx\n",
    "data/esco/onet_crosswalk.tsv.gz":
      "O*NET Id\tESCO or ISCO URI\tType of Match\n15-2021.00\thttp://data.europa.eu/esco/occupation/m\texactMatch\n",
    // 100 labelled rows, each agreeing with the build.
    "data/_gold_lightcast.tsv": [
      "lightcast_id\tesco_uri_or_none\trelation\twhy",
      ...Array.from(
        { length: 100 },
        (_, i) => `L${i}\t${ESCO}${i ? ESCO_A : ESCO_B}\tchild\tx`,
      ),
    ].join("\n") + "\n",
    // Two state standards that align, held by one skill.
    "build/1m_lc_ids.tsv": "node_id\tskill_id\nn1\taddition\nn2\taddition\n",
    "data/learningcommons/graph.jsonl.gz": lcAligned([["n1", "n2"]]),
    // The rows of stage list as stage tag leaves them, with their grades.
    "build/3_tagged.tsv": [
      "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs",
      ...skills.map(([id]) =>
        `${id}\t${id}\t\tfoundation\t${
          id === "counting" ? "grade:K" : id === "calculus" ? "grade:11" : ""
        }\t\t\t`
      ),
    ].join("\n") + "\n",
    ...tables,
  };
};
// Rows of 3b_tagged_deduped.tsv with no tags or refs: stage finalize keeps
// only rows of that file.
const taggedRows = (ids: string[]) =>
  ids.map((id) => `${id}\t${id}\t\tfoundation\t\t\t\t\t\t\n`).join("");
const TAGGED_HEAD =
  "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs\tparent\tspine_topics";
const ESCO = "http://data.europa.eu/esco/skill/";
const ESCO_G = "00000000-0000-0000-0000-00000000000a";
const ESCO_A = "00000000-0000-0000-0000-00000000000b";
const ESCO_B = "00000000-0000-0000-0000-00000000000c";
const ESCO_D = "00000000-0000-0000-0000-00000000000e";
const ESCO_H = "00000000-0000-0000-0000-00000000000f";
const escoBroaderCsv = (pairs: [string, string, string][]) =>
  "conceptType,conceptUri,conceptLabel,broaderType,broaderUri,broaderLabel\n" +
  pairs.map(([c, b, t]) =>
    `KnowledgeSkillCompetence,${ESCO}${c},c,${t},${ESCO}${b},b\n`
  ).join("");
// One O*NET file of rated elements: Mathematics for Mathematicians, or none.
const onetRated = (im: number | null) =>
  "O*NET-SOC Code\tElement ID\tElement Name\tScale ID\tData Value\n" +
  (im === null ? "" : `15-2021.00\t2.A.1.e\tMathematics\tIM\t${im}\n`);
// Five nodes of one framework, n1 to n5, with the codes that `codes` gives.
const lcAligned = (
  aligned: [string, string][],
  codes: Record<string, string> = {},
) =>
  [
    { k: "attributions", statements: ["Learning Commons, CC BY 4.0"] },
    ...["n1", "n2", "n3", "n4", "n5"].map((id) => ({
      k: "item",
      id,
      text: id,
      code: codes[id] ?? "",
      type: "",
      grades: ["1"],
      attribution: 0,
    })),
    ...aligned.map(([from, to]) => ({
      k: "edge",
      rel: "hasStandardAlignment",
      from,
      to,
    })),
  ].map((o) => JSON.stringify(o)).join("\n") + "\n";

const runIn = async (
  stage: string,
  fixture: Fixture,
  outFiles = ["skills.tsv"],
  env: Record<string, string> = {},
) => {
  const dir = Deno.makeTempDirSync();
  for (const [path, body] of Object.entries(fixture)) {
    const parent = path.slice(0, path.lastIndexOf("/") + 1);
    Deno.mkdirSync(`${dir}/${parent}`, { recursive: true });
    // A string for a .gz path is the file's text: writeAtomic gzips it.
    writeAtomic(`${dir}/${path}`, body);
  }
  const out = await run([stage], dir, 10_000, env);
  const files = Object.fromEntries(
    outFiles.map((f) => {
      try {
        return [f, readText(`${dir}/${f}`)];
      } catch (e) {
        // A failed stage can write nothing; the caller asserts on its stderr.
        if (e instanceof Deno.errors.NotFound && !out.success) return [f, ""];
        throw e;
      }
    }),
  );
  Deno.removeSync(dir, { recursive: true });
  const stderr = new TextDecoder().decode(out.stderr);
  const stdout = new TextDecoder().decode(out.stdout);
  // Stage status prints one JSON object, or nothing when it crashes.
  let report: Record<string, { "0": number }> = {};
  if (stage === "status" && stdout) {
    try {
      report = JSON.parse(stdout);
    } catch {
      throw new Error(
        `status stdout: expected one JSON object, received "${
          stdout.slice(0, 200)
        }" (exit ${out.code}). A stage log line went to stdout: send it to console.error.`,
      );
    }
  }
  return {
    code: out.code,
    stderr,
    files,
    score: (name: string) => report[name]?.["0"],
    stdout,
  };
};

Deno.test(
  "status: a healthy build passes every condition, and names the skills of its graded pairs for stage prereq",
  early(async () => {
    const { code, stderr, stdout, files } = await runIn("status", goodBuild(), [
      "build/8_prereq_sample.tsv",
    ]);
    const report: Record<string, { "0": number }> = JSON.parse(stdout);
    const names = Object.keys(report);
    assertEquals(names.filter((n) => report[n]["0"] < 1), [], stderr);
    assertEquals(code, 0, stderr);
    assertEquals(
      files["build/8_prereq_sample.tsv"],
      "id\tsources\ncounting\theldout,gold,lecturebank,junyi\ncalculus\theldout,gold,lecturebank,junyi\naddition\tgold,lecturebank,junyi\ncell-division\tgold\nmultiplication\tgold,lecturebank,junyi\ncalculate-derivatives\tgold\n",
    );
  }),
);

Deno.test(
  "status: ESCO spine evals score below 1 on a build that breaks each",
  early(async () => {
    const build = goodBuild();
    // Gold: multiplication > cell-division has no path, and addition >
    // calculus, a path, is labelled no prereq. Cell-division is a grade 2
    // standard, and cell division > counting (ESCO A) has no path and no
    // downward link.
    build["data/_gold_edges.tsv"] +=
      "multiplication\tcell-division\t1\tx\naddition\tcalculus\t0\tx\ncell division\tcounting\t1\tx\n";
    // Downward: counting has no link, and addition's pick sits in no bridged
    // subject; calculus picks outside its subject. D links cell-division,
    // whose seed chain holds multiplication.
    build["build/3j_downward_links.tsv"] = [
      "id\tstandards\treason\tsubject",
      "calculus\tmultiplication\t\tout",
      "counting\t\tdownward-none\t",
      "addition\tmultiplication\t\t",
      "calculate-derivatives\tcell-division\t\tin",
    ].join("\n") + "\n";
    build["build/1e_seed_edges.tsv"] +=
      "multiplication\tcell-division\tkhan\t1.00\t0\t0\n";
    // Held out: calculus > counting runs backwards, and cell-division >
    // addition has no path either way.
    build["build/1e_seed_edges.tsv"] +=
      "calculus\tcounting\tkhan\t1.00\t1\t0\ncell-division\taddition\tcourses\t1.00\t1\t0\n";
    // Grade order: multiplication (grade 0) needs addition (grade 1).
    build["skills.tsv"] = (build["skills.tsv"] as string).replace(
      "\t4\taddition\t\t\t\t\t",
      "\t4\taddition\t\t\t0\t0\t",
    );
    // n3 holds no skill, so n1 ~ n3 lands on no row. n4 sits on counting and
    // n5 on its parent, calculus: a parent and its child.
    build["data/learningcommons/graph.jsonl.gz"] = lcAligned([
      ["n1", "n2"],
      ["n1", "n3"],
      ["n4", "n5"],
    ], { n2: "1.OA.1", n3: "1.OA.2" });
    build["build/1m_lc_ids.tsv"] += "n4\tcounting\nn5\tcalculus\n";
    // calculus (grade 11) absorbed count-to-ten (grade K): 11 grades apart.
    build["build/3b_aliases.tsv"] += "count-to-ten\tcalculus\n";
    build["build/3_tagged.tsv"] +=
      "count-to-ten\tx\t\tfoundation\tgrade:K\t\t\t\n";
    // ESCO: a third skill C lands nowhere; addition (B) loses its parent, so
    // its two broader pairs break, and multiplication's parent names no row,
    // so its DWA maps onto no ESCO concept.
    // A's O*NET element topic rates 2 for Mathematicians. KS1 also sits on
    // calculus. The Learning Commons standard of addition lands nowhere.
    build["data/esco/skills_en.csv"] +=
      `KnowledgeSkillCompetence,${ESCO}00000000-0000-0000-0000-00000000000d,x\n`;
    build["data/onet/Skills.txt"] = onetRated(2);
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string)
        .replace(",learningcommons:n1\tcounting\t", "\t\t")
        .replace(
          "\tonet:4.A.1.a.1.I01.D01\taddition\t",
          "\tonet:4.A.1.a.1.I01.D01\tghost\t",
        )
        .replace(`\tesco:${ESCO_G}\t`, `\tesco:${ESCO_G},lightcast:KS1\t`)
        // KS2 sits on a row with no parent and no ESCO concept.
        // It also holds 1.OA.1 and 1.OA.2 of one framework.
        .replace(
          "\tonet:2.A.1.e\t",
          "\tlightcast:KS2,onet:2.A.1.e,learningcommons:n2,learningcommons:n3\t",
        );
    // Every link but KS1's is gone: the 100 gold rows find none.
    build["build/3f_lightcast_links.tsv"] =
      `ref\tanswer\nlightcast:KS1\tsame esco:${ESCO_A}\n`;
    // Claude refused KS3, 1 of the 2 Lightcast prompts; its row dropped.
    build["build/3e_lightcast_map.tsv.gz"] +=
      "lightcast:KS3\t00000000 refused\n";
    build["build/3b_rejected.tsv"] += "lightcast:KS3\tclaude-refused\n";
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string).replace(
        "cell-division\tcell-division\t\tfoundation\t\t",
        "cell-division\tcell-division\t\tfoundation\tgrade:02\t",
      );
    // In skills.tsv, counting (A) holds no Khan exercise and has no prereq;
    // addition (B) holds a Learning Commons standard.
    build["skills.tsv"] = (build["skills.tsv"] as string).replace(
      ",khan:1\n",
      "\n",
    );
    // 10 of 100 named prereqs unsnapped; 200 of 1,000 skills with no class.
    build["build/6_stats.json"] = JSON.stringify({ names: 100, unsnapped: 10 });
    build["build/7_stats.json"] = JSON.stringify({
      skills: 1000,
      unclassified: 200,
    });
    // 1 of 4 ESCO skills unasked by stage downward.
    build["build/3j_stats.json"] = JSON.stringify({
      esco_skills: 4,
      unasked: 1,
    });
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const expected: [string, number][] = [
      ["No ESCO skill is left unasked by stage downward.", 3 / 4],
      [
        "At least 95% of ESCO skill and knowledge rows reach a Learning Commons or Khan row through prereq edges.",
        1 / 2 / 0.95,
      ],
      ["Under 5% of named prereqs are unsnapped.", (0.1 - 1) / (0.05 - 1)],
      ["Under 100 skills have no class.", (200 - 1000) / (100 - 1000)],
      [
        "At least 90% of hand-gold prereq pairs (data/_gold_edges.tsv) are prereq paths in skills.tsv.",
        3 / 5 / 0.9,
      ],
      [
        "At least 80% of ESCO skills link to a school standard they build on.",
        3 / 4 / 0.8,
      ],
      [
        "At least 80% of linked ESCO skills with an academic bridge pick a standard in its subjects.",
        1 / 2 / 0.8,
      ],
      [
        "At least 80% of hand-gold pairs (data/_gold_edges.tsv) from a school standard to an ESCO skill follow a downward link, then the standard's seed chain.",
        1 / 2 / 0.8,
      ],
      [
        "Under 10% of hand-gold non-prereq pairs are prereq paths in skills.tsv.",
        (1 / 3 - 1) / (0.1 - 1),
      ],
      [
        "At least 50% of held-out seed pairs are prereq paths in skills.tsv.",
        1 / 3 / 0.5,
      ],
      [
        "Under 2% of held-out seed pairs run backwards in skills.tsv.",
        (1 / 3 - 1) / (0.02 - 1),
      ],
      [
        "No prereq edge starts in a later grade than its skill (grade_start).",
        1 - 1 / 2,
      ],
      // Graded depths 0, 1, 2 (counting, addition, multiplication) at grades
      // K, 1, K: ρ 0.
      ["Depth rises with official grade: Spearman ρ above 0.5.", 0],
      [
        "At least 95% of Learning Commons standard alignments land on one row, or on a parent and its child.",
        2 / 3 / 0.95,
      ],
      // 7 rows: multiplication's parent is a ghost.
      ["`parent` forms a forest.", 1 - 1 / 7],
      // 16 distinct refs: lightcast:KS1 sits on two rows.
      ["Each source ref sits on one row.", 1 - 1 / 16],
      ["No merged row joins rows that start more than 2 grades apart.", 0],
      [
        "No row holds two Learning Commons standards of one framework with two codes and two statements.",
        0,
      ],
      // KS1 twice on ESCO rows, KS2 on a row with no parent, KS3 refused: 2
      // of 4.
      [
        "At least 95% of Lightcast skills map onto the spine (same or child).",
        0,
      ],
      ["Claude refused under 0.1% of judge prompts.", 0],
      [
        "At least 85% of the hand-labelled Lightcast mappings (data/_gold_lightcast.tsv) agree with the build on relation and ESCO target.",
        0,
      ],
      [
        "Every one of the ESCO skills lands on a row or on a rejection with a reason.",
        2 / 3,
      ],
      [
        "Every one of the Learning Commons standards lands on a row or on a rejection with a reason.",
        1 / 2,
      ],
      // D's pairs hold: G through `parent`, B as a topic.
      ["Each ESCO broader pair stays an ancestor pair or a topic.", 3 / 5],
      [
        "An O*NET element topic of each essential ESCO skill rates importance 3+ for 80% of crosswalk occupation pairs.",
        0,
      ],
      // The one DWA's parent is a ghost, no ESCO row.
      [
        "At least 90% of O*NET DWAs map onto an ESCO concept (same or child).",
        0,
      ],
    ];
    for (const [name, want] of expected) {
      const got = score(name);
      assert(
        Math.abs(got - want) < 1e-9,
        `${name}: ${got}, want ${want}\n${stderr}`,
      );
    }
  }),
);

Deno.test(
  "status: coverage that the spine tables cannot show scores below 1",
  early(async () => {
    const build = goodBuild();
    // Stage list read 3 more Learning Commons standards, and its rows and
    // rejections hold none of them.
    build["build/1_stats.json"] = (build["build/1_stats.json"] as string)
      .replace('"learningcommons":2', '"learningcommons":5');
    // B and D are essential too, and their rows have no O*NET element topic:
    // 1 of 3 pairs grades.
    build["data/esco/occupationSkillRelations_en.csv"] += [ESCO_B, ESCO_D]
      .map((u) =>
        `http://data.europa.eu/esco/occupation/m,essential,${ESCO}${u}\n`
      ).join("");
    // oak:u1 sits on a 3b_tagged_deduped.tsv row, and on no skills.tsv row or
    // rejection of stage finalize.
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string).replace(
        "\tonet:4.A.1.a.1.I01.D01\t",
        "\tonet:4.A.1.a.1.I01.D01,oak:u1\t",
      )
        // An O*NET element row of class area stays in skills.tsv by design.
        .replace(
          "cell-division\tcell-division\t\tfoundation\t\t",
          "cell-division\tcell-division\t\tfoundation\tonet:skill\t",
        );
    build["build/5d_testable.tsv.gz"] =
      (build["build/5d_testable.tsv.gz"] as string)
        .replace("cell-division\ttask", "cell-division\tarea");
    // A group H and a tool land nowhere.
    build["data/esco/skillGroups_en.csv"] += `SkillGroup,${ESCO}${ESCO_H},h\n`;
    build["data/onet/Tools Used.txt"] +=
      "15-2021.00\tSlide rule\t22222222\tSlide rules\n";
    // No Lightcast row is labelled yet.
    build["data/_gold_lightcast.tsv"] =
      "lightcast_id\tesco_uri_or_none\trelation\twhy\n";
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const expected: [string, number][] = [
      [
        "Every one of the Learning Commons standards lands on a row or on a rejection with a reason.",
        2 / 5,
      ],
      [
        "An O*NET element topic of each essential ESCO skill rates importance 3+ for 80% of crosswalk occupation pairs.",
        0,
      ],
      // 10 distinct refs on 3b_tagged_deduped.tsv rows.
      [
        "Every ref on a 3b_tagged_deduped.tsv row lands on a skills.tsv row or a rejection of stage finalize.",
        1 - 1 / 10,
      ],
      [
        "No skills.tsv row outside the ESCO spine is a skill of class area or other.",
        1,
      ],
      [
        "Every one of the ESCO skill groups lands on a row or on a rejection with a reason.",
        1 / 2,
      ],
      [
        "Every one of the O*NET tasks, tools, and technologies lands on a row or on a rejection with a reason.",
        3 / 4,
      ],
      [
        "At least 85% of the hand-labelled Lightcast mappings (data/_gold_lightcast.tsv) agree with the build on relation and ESCO target.",
        0,
      ],
    ];
    for (const [name, want] of expected) {
      const got = score(name);
      assert(
        Math.abs(got - want) < 1e-9,
        `${name}: ${got}, want ${want}\n${stderr}`,
      );
    }
    assert(
      stderr.includes(
        "crosswalk: 1 of 3 (crosswalk pair, essential ESCO skill) grade, under the floor of 50%",
      ),
      stderr,
    );
    assert(
      stderr.includes("data/_gold_lightcast.tsv: no labelled rows yet"),
      stderr,
    );
  }),
);

Deno.test(
  "status: a list rejection table newer than 3b_tagged_deduped.tsv makes the spine evals stale",
  early(async () => {
    const dir = Deno.makeTempDirSync();
    for (const [path, body] of Object.entries(goodBuild())) {
      Deno.mkdirSync(`${dir}/${path.slice(0, path.lastIndexOf("/") + 1)}`, {
        recursive: true,
      });
      writeAtomic(`${dir}/${path}`, body);
    }
    const hourAgo = new Date(Date.now() - 3_600_000);
    for (
      const f of [
        "build/1_skills.tsv",
        "build/3d_onet_links.tsv",
        "build/3f_lightcast_links.tsv",
        "build/3b_tagged_deduped.tsv",
      ]
    ) Deno.utimeSync(`${dir}/${f}`, hourAgo, hourAgo);
    const out = await run(["status"], dir, 10_000);
    Deno.removeSync(dir, { recursive: true });
    const stderr = new TextDecoder().decode(out.stderr);
    const report: Record<string, { "0": number }> = JSON.parse(
      new TextDecoder().decode(out.stdout),
    );
    assertEquals(out.code, 1, stderr);
    assertEquals(report["`parent` forms a forest."], { "0": 0 }, stderr);
    assert(
      /build\/3b_tagged_deduped\.tsv: expected a file newer than build\/1n_rejected\.tsv, received one 60\.\d min older: stage list ran after it/
        .test(stderr),
      stderr,
    );
  }),
);

Deno.test(
  "status: a skills.tsv older than the spine tables scores each of its conditions 0 and names the rebuild; the spine evals still grade",
  early(async () => {
    const dir = Deno.makeTempDirSync();
    for (const [path, body] of Object.entries(goodBuild())) {
      Deno.mkdirSync(`${dir}/${path.slice(0, path.lastIndexOf("/") + 1)}`, {
        recursive: true,
      });
      writeAtomic(`${dir}/${path}`, body);
    }
    const hourAgo = new Date(Date.now() - 3_600_000);
    Deno.utimeSync(`${dir}/skills.tsv`, hourAgo, hourAgo);
    const out = await run(["status"], dir, 10_000);
    Deno.removeSync(dir, { recursive: true });
    const stderr = new TextDecoder().decode(out.stderr);
    const report: Record<string, { "0": number }> = JSON.parse(
      new TextDecoder().decode(out.stdout),
    );
    assertEquals(out.code, 1, stderr);
    for (
      const name of [
        "`parent` forms a forest.",
        "Each source ref sits on one row.",
        "Each ESCO broader pair stays an ancestor pair or a topic.",
        "At least 90% of O*NET DWAs map onto an ESCO concept (same or child).",
      ]
    ) assert(report[name]["0"] >= 1, `${name}\n${stderr}`);
    assertEquals(
      report["Addition is a transitive prereq of multiplication."],
      { "0": 0 },
    );
    assert(
      /skills\.tsv: expected a file newer than build\/3b_tagged_deduped\.tsv, received one 60\.\d min older: stage dedupe ran after it\. Rebuild from that stage: sh chain\.sh dedupe/
        .test(stderr) &&
        /\[status\] \d+ of \d+ conditions skipped/.test(stderr),
      stderr,
    );
  }),
);

Deno.test("unseenHeld: a held-out pair that is also a training seed leaves the held-out set", () => {
  const e = (src: string, dst: string, source: string) => ({
    src,
    dst,
    source,
  });
  assertEquals(
    unseenHeld(
      [e("a", "b", "metacademy"), e("c", "d", "khan"), e("d", "c", "khan")],
      [e("a", "b", "courses"), e("c", "e", "khan")],
    ),
    [e("c", "d", "khan"), e("d", "c", "khan")],
  );
});

Deno.test("heldOut: whole sources, a stable fifth, none, and a throw", () => {
  assert(heldOut("alcpl_geometry", "a,b") && heldOut("metacademy", "a->b"));
  assert(!heldOut("opensalt_grade", "a->b") && !heldOut("digcomp", "a->b"));
  const raws = Array.from({ length: 2000 }, (_, i) => `p${i}->d${i}`);
  const share = raws.filter((r) => heldOut("khan", r)).length / raws.length;
  assert(share > 0.17 && share < 0.23, `khan held out ${share}`);
  assertEquals(
    raws.map((r) => heldOut("courses", r)),
    raws.map((r) => heldOut("courses", r)),
  );
  let msg = "";
  try {
    heldOut("wikipedia", "a->b");
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(msg.includes('received "wikipedia"'), msg);
});

Deno.test(
  "report: prints what stage status stored, and fails once a graded file changes",
  early(async () => {
    const FRESH =
      "build/status.json grades the build, expert data, and grading code on disk now.";
    const dir = Deno.makeTempDirSync();
    for (const [path, body] of Object.entries(goodBuild())) {
      Deno.mkdirSync(`${dir}/${path.slice(0, path.lastIndexOf("/") + 1)}`, {
        recursive: true,
      });
      writeAtomic(`${dir}/${path}`, body);
    }
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    const graded = await run(["status"], dir, 10_000);
    assertEquals(graded.code, 0, text(graded.stderr));
    const report = async () => {
      const r = await run(["report"], dir, 10_000);
      return { ...r, json: JSON.parse(text(r.stdout)), err: text(r.stderr) };
    };
    const fresh = await report();
    assertEquals(
      Object.keys(fresh.json).filter((n) => fresh.json[n]["0"] < 1),
      [],
      fresh.err,
    );
    assertEquals(fresh.json, {
      ...JSON.parse(text(graded.stdout)),
      [FRESH]: { "0": 1 },
    });
    Deno.writeTextFileSync(`${dir}/skills.tsv`, "\n", { append: true });
    const stale = await report();
    assertEquals([stale.code, stale.json[FRESH]], [1, { "0": 0 }]);
    assert(stale.err.includes("changed since: skills.tsv"), stale.err);
    Deno.writeTextFileSync(`${dir}/data/khanacademy/khandata.tsv`, "\n", {
      append: true,
    });
    const khan = await report();
    assert(khan.err.includes("data/khanacademy/khandata.tsv"), khan.err);
    Deno.removeSync(`${dir}/build/status.json`);
    const none = await report();
    assertEquals([none.code, none.json], [1, { [FRESH]: { "0": 0 } }]);
    Deno.removeSync(dir, { recursive: true });
  }),
);

Deno.test(
  "status: a row's id as a topic is no junk topic; a tag slug of the same shape is",
  early(async () => {
    // keep-records ends like a Wikipedia category, as ESCO broader concepts
    // in topics do ("maintaining-operational-records").
    const junk = async (topic: string) => {
      const build = goodBuild();
      build["skills.tsv"] += [
        "keep-records",
        "keep-records",
        "keep-records",
        "",
        5,
        "",
        "",
        topic,
        "",
        "",
        "foundation",
        "",
        "",
      ].join("\t") + "\n";
      build["build/3b_tagged_deduped.tsv"] += taggedRows(["keep-records"]);
      const { score } = await runIn("status", build);
      return score(
        "No skill has a hex-overflow id, a junk topic, or a hex-overflow occupation.",
      );
    };
    const [row, tag] = await Promise.all([
      junk("keep-records"),
      junk("court-records"),
    ]);
    assertEquals(row, 1);
    assert(tag < 1, `${tag}`);
  }),
);

Deno.test(
  "status: graph defects score below 1 and exit 1",
  early(async () => {
    const build = goodBuild();
    const defects = [
      ["german-i", 4, "counting"],
      ["french-i", 5, "german-i"],
      ["loop-a", 6, "loop-b"],
      ["loop-b", 6, "counting"],
      ["self", 6, "self,ghost"],
    ];
    build["skills.tsv"] += defects.map(([id, band, pre]) =>
      [id, id, id, "", band, pre, "", "", "", "", "foundation", "", ""].join(
        "\t",
      )
    ).join("\n") + "\n";
    build["build/3b_tagged_deduped.tsv"] += taggedRows(defects.map(([id]) =>
      id as string
    )) +
      `welding\twelding\t\tfoundation\t\t\t\tesco:${ESCO_H}\t\t\n`;
    // An occupational skill with no prereq heads the file, so the 1-in-45
    // sample takes it.
    const [head, ...body] = (build["skills.tsv"] as string).split("\n");
    build["skills.tsv"] = [
      head,
      [
        "welding",
        "welding",
        "welding",
        "",
        12,
        "",
        "welders",
        "",
        "",
        "",
        "onet",
        "",
        `esco:${ESCO_H}`,
      ]
        .join("\t"),
      ...body,
    ].join("\n");
    // Stage finalize dropped french-i ← loop-a on purpose: loop-a is class
    // area, yet still a row.
    build["build/6_edges.tsv"] += "french-i\tloop-a\tpick\n";
    build["build/5d_testable.tsv.gz"] =
      "loop-a\tarea\nwelding\tarea\ncounting\ttask\n";
    // Two of four list rows carry a defect: mojibake, then a scaffold lead.
    build["build/1_skills.tsv"] +=
      "resume\tPrepare a rÃ©sumÃ©\t\tcsp\tcsp\t\nsyllables\tWith modeling and support break words\t\tcsp\tcsp\t\n";
    // Seeds: counting > addition is an edge, counting > multiplication is a
    // path, and calculus > counting is neither. counting > loop-a leaves the
    // count: loop-a is class area.
    build["build/1e_seed_edges.tsv"] +=
      "counting\tmultiplication\tkhan\t1.00\t0\t0\ncalculus\tcounting\tkhan\t1.00\t0\t0\ncounting\tloop-a\tkhan\t1.00\t0\t0\n";
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    assertEquals(
      score("At least 80% of seed edges survive into skills.tsv."),
      (2 / 3 - 0) / (0.8 - 0),
    );
    assertEquals(
      score(
        "No list title has a junk prefix, emphasis, a short code:* tag, or double-encoded UTF-8.",
      ),
      1 - 2 / 4,
    );
    assert(stderr.includes("mojibake 1"), stderr);
    // 12 edges: self and ghost are bad. A cycle stops stage status (the
    // depth test below), so this build has none.
    assertEquals(
      score("The prereq graph is a DAG, and every prereq names another skill."),
      1 - 2 / 12,
    );
    assertEquals(
      score("No language skill has another language as a prereq."),
      1 - 1 / 12,
    );
    // 13 rows: 7 good, 5 defects, welding. Welding is class area too, but
    // an ESCO row, as are 4 of the good ones: loop-a is 1 of 8.
    assertEquals(
      score(
        "No skills.tsv row outside the ESCO spine is a skill of class area or other.",
      ),
      1 - 1 / 8,
    );
    assertEquals(
      score("Addition is a transitive prereq of multiplication."),
      1,
    );
    assertEquals(
      score("At least 95% of occupational skills reach a K–12 skill."),
      0,
    );
  }),
);

Deno.test(
  "status: a sanity skill outside its expected band, or not above its named skills, scores below 1",
  early(async () => {
    const build = goodBuild();
    // cell-division sits in band 8, not K–1; addition (2) sits below
    // calculus (15), not above it.
    build["data/_sanity.tsv"] += "cell-division\tscience\tK\t1\t\t\tx\n" +
      "addition\tmath\t\t\tcalculus\t20\tx\n";
    const { code, score } = await runIn("status", build);
    assertEquals(code, 1);
    // 3 of 5 fit, and the floor is 80%.
    assertEquals(
      score("At least 80% of the sanity skills sit in their expected band."),
      3 / 5 / 0.8,
    );
  }),
);

Deno.test(
  "status: seed pairs that sit in a cycle score below 1",
  early(async () => {
    const build = goodBuild();
    build["build/4_stats.json"] = (build["build/4_stats.json"] as string)
      .replace(`"seed_cycle_pairs":0`, `"seed_cycle_pairs":50`);
    const { code, score } = await runIn("status", build);
    assertEquals(code, 1);
    assertEquals(
      score("Under 1% of seed pairs sit inside a cycle."),
      (0.5 - 1) / (0.01 - 1),
    );
  }),
);

Deno.test(
  "status: titles dropped for an empty key or slug score below 1",
  early(async () => {
    const build = goodBuild();
    build["build/1_stats.json"] = JSON.stringify({
      ...JSON.parse(build["build/1_stats.json"] as string),
      empty_key_drops: 5,
      empty_slug_drops: 5,
    });
    const { code, score } = await runIn("status", build);
    assertEquals(code, 1);
    assertEquals(
      score("Under 0.1% of source titles drop for an empty key or slug."),
      0,
    );
  }),
);

Deno.test(
  "status: a missing build file scores 0 and names the stage to rerun",
  early(async () => {
    const build = goodBuild();
    delete build["build/4_stats.json"];
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1);
    assertEquals(
      score("Under 1% of seed pairs sit inside a cycle."),
      0,
    );
    assert(
      stderr.includes("Run: deno run -A pipeline.ts difficulty"),
      stderr,
    );
  }),
);

Deno.test(
  "status: a malformed build file crashes with the condition and the fix",
  early(async () => {
    const cases = [
      [
        "skills.tsv",
        "id\ttitle\n",
        'skills.tsv:1: expected header "id\\ttitle\\tdisplay_title',
      ],
      [
        "build/1e_seed_edges.tsv",
        "src_id\tdst_id\n",
        "build/1e_seed_edges.tsv:1: expected header",
      ],
    ] as const;
    await Promise.all(cases.map(async ([path, body, expected]) => {
      const build = goodBuild();
      build[path] = body;
      const { code, stderr } = await runIn("status", build);
      assert(code !== 0 && stderr.includes(expected), `${path}: ${stderr}`);
      assert(stderr.includes('status "'), stderr);
    }));
  }),
);

Deno.test(
  "list: a malformed data/_foundations.json stops the stage",
  early(async () => {
    const good = JSON.parse(Deno.readTextFileSync("data/_foundations.json"));
    const cases: [string, (f: typeof good) => void, string][] = [
      ["grade", (f) => f.foundations[0].grade_start = 99, "grades as integers"],
      [
        "slug",
        (f) => f.foundations[0].id = "Counting",
        "the slug of the title",
      ],
      ["dup", (f) => f.foundations.push(f.foundations[0]), "unique ids"],
      ["prereq", (f) => f.seed_edges[0].prereq = "nope", "a foundation prereq"],
      [
        "both",
        (f) => f.seed_edges[0].dependent_pattern = "x",
        "a foundation prereq",
      ],
      [
        "empty",
        (f) => f.seed_edges.push({ prereq: "addition", dependent_pattern: "" }),
        "a foundation prereq",
      ],
      [
        "regex",
        (f) =>
          f.seed_edges.push({ prereq: "addition", dependent_pattern: "(" }),
        "a valid regex",
      ],
    ];
    await Promise.all(cases.map(async ([name, mutate, expected]) => {
      const f = structuredClone(good);
      mutate(f);
      const dir = Deno.makeTempDirSync();
      Deno.mkdirSync(`${dir}/data`);
      Deno.writeTextFileSync(
        `${dir}/data/_foundations.json`,
        JSON.stringify(f),
      );
      const out = await run(["list"], dir, 10_000);
      Deno.removeSync(dir, { recursive: true });
      const stderr = new TextDecoder().decode(out.stderr);
      assert(out.code !== 0 && stderr.includes(expected), `${name}: ${stderr}`);
    }));
  }),
);

// A small postproc output that finalize turns into skills.tsv.
const finalBuild = (): Fixture => {
  const ids = ["counting", "addition", "multiplication"];
  return {
    "skills.tsv": "",
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      ...ids.map((id) =>
        `${id}\t${id}\tThe arithmetic skill ${id}.\tfoundation\tgrade:1\t\tarithmetic,mathematics\t\t\t`
      ),
    ].join("\n") + "\n",
    "build/4_difficulty.tsv": [
      "id\tdifficulty_raw",
      ...ids.map((id, i) => `${id}\t${i + 1}`),
    ].join("\n") + "\n",
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\n",
    "build/6_edges.tsv":
      "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\n",
    "build/1j_lcsh_tree.tsv": "counting\tarithmetic\n",
    "build/1k_dbpedia_tree.tsv": "addition\tarithmetic\n",
    "build/5b_expand.tsv.gz": "counting\tnone\n",
    "build/5c_snap.tsv.gz": "number-sense\tnone\n",
    "build/1e_seed_edges.tsv": seedHeader,
    "build/5d_testable.tsv.gz": ids.map((id) => `${id}\ttask\n`).join(""),
    "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([]),
    "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
    "build/3j_downward_links.tsv":
      "id\tstandards\treason\tsubject\ncounting\t\tdownward-none\t\n",
    "build/8_prereq_sample.tsv": "id\tsources\naddition\tgold\n",
  };
};

// ESCO skills A (counting), B (addition, class area), and D
// (multiplication), and groups G (numeracy) and H (literacy), with no class,
// with the parents and spine topics of stage dedupe. accounting-records is
// class other, and cruft-x is an orphan with no description or topic.
Deno.test(
  "finalize: each ESCO row, O*NET element row, and parent row stays and keeps its parent and spine topics; an O*NET child row keeps its parent; a dropped row's refs land on a rejection; a row credits the source of each ref; an ESCO group named as its child shows as a field",
  early(async () => {
    const build = finalBuild();
    const rows: [string, string, string, string, string, string][] = [
      [
        "counting",
        "grade:1",
        "arithmetic",
        `esco:${ESCO_A},lightcast:KC1`,
        "numeracy",
        "mathematics",
      ],
      ["addition", "grade:1", "arithmetic", `esco:${ESCO_B}`, "counting", ""],
      [
        "multiplication",
        "grade:1",
        "arithmetic",
        `esco:${ESCO_D}`,
        "counting",
        "literacy",
      ],
      ["numeracy", "esco:group", "", `esco:${ESCO_G}`, "", ""],
      ["literacy", "esco:group", "", `esco:${ESCO_H}`, "", ""],
      [
        "accounting-records",
        "",
        "arithmetic",
        "oak:acc",
        "",
        "",
      ],
      ["cruft-x", "", "", "bncc:EF01", "", ""],
      // A DWA that stage onet put under A, and the O*NET element Mathematics,
      // a topic of A: both stay, though neither has a description.
      [
        "maintain-records",
        "onet:dwa",
        "",
        "onet:4.A.3.b.6.I01.D01",
        "counting",
        "",
      ],
      ["mathematics", "onet:knowledge", "", "onet:2.C.4.a", "", ""],
      // A Learning Commons parent row of class other stays under its child.
      ["ratios", "grade:7", "", "learningcommons:v1", "", ""],
      ["unit-rates", "grade:7", "", "learningcommons:v2", "ratios", ""],
      // An ESCO field group and its skill share the label Physics.
      ["physics-2", "esco:group", "", "esco:isced-f/0533", "", ""],
      ["physics", "", "", `esco:${ESCO_A.replace(/.$/, "f")}`, "physics-2", ""],
    ];
    build["build/3b_tagged_deduped.tsv"] = [
      TAGGED_HEAD,
      ...rows.map(([id, tags, topics, refs, parent, spine]) =>
        [
          id,
          id.replace(/-2$/, ""),
          ["cruft-x", "maintain-records", "mathematics"].includes(id)
            ? ""
            : `The skill ${id}.`,
          "esco",
          tags,
          "",
          topics,
          refs,
          parent,
          spine,
        ].join("\t")
      ),
    ].join("\n") + "\n";
    build["build/4_difficulty.tsv"] +=
      "numeracy\t1\nliteracy\t1\naccounting-records\t1\ncruft-x\t1\nmaintain-records\t1\nmathematics\t1\nratios\t1\nunit-rates\t1\nphysics-2\t1\nphysics\t1\n";
    build["build/5d_testable.tsv.gz"] =
      "counting\ttask\naddition\tarea\nmultiplication\ttask\naccounting-records\tother\ncruft-x\ttask\nmaintain-records\ttask\nmathematics\tarea\nratios\tother\nunit-rates\ttask\nphysics\ttask\n";
    const { code, stderr, files } = await runIn("finalize", build, [
      "skills.tsv",
      "build/7_rejected.tsv",
    ]);
    assertEquals(code, 0, stderr);
    assertEquals(
      files["skills.tsv"].split("\n").slice(1).filter((l) => l).map((l) =>
        l.split("\t")
      ).map((c) =>
        `${c[0]} [${c[5]}] [${c[7]}] [${c[10]}] [${c[11]}] [${c[12]}]`
      ),
      [
        `counting [] [mathematics] [esco,lightcast] [numeracy] [esco:${ESCO_A},lightcast:KC1]`,
        `addition [] [] [esco] [counting] [esco:${ESCO_B}]`,
        `multiplication [] [addition,literacy] [esco] [counting] [esco:${ESCO_D}]`,
        `numeracy [] [] [esco] [] [esco:${ESCO_G}]`,
        `literacy [] [] [esco] [] [esco:${ESCO_H}]`,
        "maintain-records [] [] [esco,onet] [counting] [onet:4.A.3.b.6.I01.D01]",
        "mathematics [] [] [esco,onet] [] [onet:2.C.4.a]",
        "ratios [] [] [esco,learningcommons] [] [learningcommons:v1]",
        "unit-rates [] [] [esco,learningcommons] [ratios] [learningcommons:v2]",
        "physics-2 [] [] [esco] [] [esco:isced-f/0533]",
        `physics [] [] [esco] [physics-2] [esco:${ESCO_A.replace(/.$/, "f")}]`,
      ],
    );
    assertEquals(
      files["skills.tsv"].split("\n").filter((l) => l.startsWith("physics"))
        .map((l) => l.split("\t")[2]),
      ["physics (field)", "physics"],
    );
    assertEquals(
      files["build/7_rejected.tsv"],
      "ref\treason\noak:acc\tclass-other\nbncc:EF01\torphan-cruft\n",
    );
  }),
);

// A ref on two dropped rows lands on two rejections, and the write stops.
Deno.test(
  "finalize: an item ref on two dropped rows stops the write",
  early(async () => {
    const build = finalBuild();
    build["build/3b_tagged_deduped.tsv"] = (build[
      "build/3b_tagged_deduped.tsv"
    ] as string).replace(
      /(\n(addition|multiplication)\t.*)\t\t\t$/gm,
      "$1\toak:dup\t\t",
    );
    build["build/5d_testable.tsv.gz"] =
      "counting\ttask\naddition\tarea\nmultiplication\tother\n";
    const { code, stderr } = await runIn("finalize", build, []);
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes('expected unique ref, received a second "oak:dup"'),
      stderr,
    );
  }),
);

// A cache row that names a gone id drops, and its prompt goes out again.
const staleP = early(() =>
  runIn("prereq", {
    ...finalBuild(),
    "build/2_ids.tsv": "counting\naddition\nmultiplication\n",
    "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"].slice(
      0,
      3 * 768 * 4,
    ),
    "build/2_pathological.tsv": "",
    "build/5_prereqs.tsv.gz": "addition\tcounting\nmultiplication\tghost\n",
    "build/5b_expand.tsv.gz": "ghost\tCounting\naddition\tCounting\n",
    "build/5c_snap.tsv.gz": "number-sense\tghost\ncounting\tcounting\n",
    "build/5d_testable.tsv.gz": "ghost\tarea\naddition\ttask\n",
  }, [
    "build/5_prereqs.tsv.gz",
    "build/5b_expand.tsv.gz",
    "build/5d_testable.tsv.gz",
  ])
);
// Stage snap drops a match to a gone id, and keeps one that an alias renames.
const staleSnapP = early(() =>
  runIn("snap", {
    ...finalBuild(),
    "build/2_ids.tsv": "counting\naddition\nmultiplication\n",
    "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"].slice(
      0,
      3 * 768 * 4,
    ),
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\noldadd\taddition\n",
    "build/5b_expand.tsv.gz": "addition\tCounting\n",
    "build/5c_snap.tsv.gz":
      "number-sense\tghost\ncounting\tcounting\nsums\toldadd\n",
  }, ["build/5c_snap.tsv.gz"])
);
// A repeated key keeps one row; a cache with no fresh row goes away. A row
// that names a merged id is stale, as is a row whose skill's candidate pool
// changed. Addition's pool is [counting, multiplication]; counting's has no
// stored hash, so its row is stale.
const ADDITION_POOL = ["counting", "multiplication"];
const staleCases = [
  ["addition\tcounting\naddition\tcounting\n", ADDITION_POOL],
  ["addition\tghost\n", ADDITION_POOL],
  ["addition\tcounting\ncounting\taddition\n", ADDITION_POOL],
  ["addition\tcounting\noldadd\tcounting\n", ADDITION_POOL],
  // Addition is the sample. Its pool changed, so its row drops and only it
  // asks, and multiplication keeps its stale row and pool hash.
  ["addition\tcounting\nmultiplication\tcounting\n", [
    "counting",
  ], "multiplication\tffffffffffff\n"],
  // With the sample fresh, the stale rest asks.
  [
    "addition\tcounting\nmultiplication\tcounting\n",
    ADDITION_POOL,
    "multiplication\tffffffffffff\n",
  ],
].map(([cache, pool, rest = ""]) =>
  early(async () =>
    runIn("prereq", {
      ...finalBuild(),
      "build/2_ids.tsv": "counting\naddition\nmultiplication\n",
      "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"].slice(
        0,
        3 * 768 * 4,
      ),
      "build/2_pathological.tsv": "",
      "build/3b_aliases.tsv": "dropped_id\tcanonical_id\noldadd\taddition\n",
      "build/5_prereqs.tsv.gz": cache as string,
      "build/5_prereq_pools.tsv.gz": `addition\t${await poolHash(
        pool as string[],
      )}\n${rest}`,
    }, ["build/5_prereqs.tsv.gz", "build/5_prereq_pools.tsv.gz"])
  )
);
// Counting is an area and subtraction is other: neither is a candidate nor a
// dependent. Multiplication's raw score sits above addition's, and each is a
// candidate of the other: no difficulty bars a candidate. Multiplication has
// two sources and no topic, so its topic pool is
// empty and it gets no full scan: addition enters only through a cosine slot.
// The cached rows match the pools, so no prompt goes out and the run needs no
// key.
const areaIds = ["counting", "addition", "multiplication", "subtraction"];
const areaP = early(async () =>
  runIn("prereq", {
    ...finalBuild(),
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      ...areaIds.map((id) =>
        id === "multiplication"
          ? `${id}\t${id}\tThe arithmetic skill ${id}.\tdigcomp,foundation\tgrade:1\t\t\t\t\t`
          : `${id}\t${id}\tThe arithmetic skill ${id}.\tfoundation\tgrade:1\t\tarithmetic,mathematics\t\t\t`
      ),
    ].join("\n") + "\n",
    "build/4_difficulty.tsv":
      "id\tdifficulty_raw\ncounting\t1\naddition\t2\nmultiplication\t3\nsubtraction\t1\n",
    "build/2_ids.tsv": areaIds.join("\n") + "\n",
    "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"].slice(
      0,
      4 * 768 * 4,
    ),
    "build/2_pathological.tsv": "",
    "build/5b_expand.tsv.gz": "addition\tnone\nmultiplication\tnone\n",
    "build/5d_testable.tsv.gz":
      "counting\tarea\naddition\ttask\nmultiplication\ttask\nsubtraction\tother\n",
    "build/5_prereqs.tsv.gz":
      "addition\tmultiplication\nmultiplication\taddition\n",
    "build/5_prereq_pools.tsv.gz": `addition\t${await poolHash([
      "multiplication",
    ])}\nmultiplication\t${await poolHash(["addition"])}\n`,
  }, ["build/5_prereqs.tsv.gz", "build/5_prereq_pools.tsv.gz"])
);
Deno.test("prereq: no area or other skill is a candidate or a dependent; a harder skill enters through a cosine slot", async () => {
  const { code, stderr, files } = await areaP();
  assertEquals(code, 0, stderr);
  assertEquals(
    files["build/5_prereq_pools.tsv.gz"],
    `addition\t${await poolHash([
      "multiplication",
    ])}\nmultiplication\t${await poolHash(["addition"])}\n`,
    stderr,
  );
  assertEquals(
    files["build/5_prereqs.tsv.gz"],
    "addition\tmultiplication\nmultiplication\taddition\n",
  );
});

// A local stand-in for the Batches API. It keeps each request body. With no
// `reply`, it answers 400, so the stage stops before any batch exists. With
// one, each batch ends at once, and `reply` gives the stop reason and text of
// the k-th ask of a prompt.
const fakeClaude = (
  reply?: (
    k: number,
    prompt: string,
  ) => { stop_reason: "end_turn" | "refusal" | "max_tokens"; text: string },
) => {
  const bodies: string[] = [];
  const asks = new Map<string, number>();
  const results: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (req) => {
      const url = new URL(req.url);
      const batch = (id: string) =>
        Response.json({
          id,
          type: "message_batch",
          processing_status: "ended",
          results_url: `${url.origin}/v1/messages/batches/${id}/results`,
        });
      if (req.method === "POST") {
        const body = await req.text();
        bodies.push(body);
        if (!reply) {
          return Response.json({
            type: "error",
            error: { type: "invalid_request_error", message: "fixture" },
          }, { status: 400 });
        }
        const { requests } = JSON.parse(body) as {
          requests: {
            custom_id: string;
            params: { messages: { content: string }[] };
          }[];
        };
        results.push(
          requests.map(({ custom_id, params }) => {
            const k = (asks.get(custom_id) ?? 0) + 1;
            asks.set(custom_id, k);
            const { stop_reason, text } = reply(
              k,
              params.messages[0].content,
            );
            return JSON.stringify({
              custom_id,
              result: {
                type: "succeeded",
                message: {
                  stop_reason,
                  content: text ? [{ type: "text", text }] : [],
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
              },
            }) + "\n";
          }).join(""),
        );
        return batch(`b${results.length - 1}`);
      }
      const m = url.pathname.match(
        /^\/v1\/messages\/batches\/b(\d+)(\/results)?$/,
      );
      if (!m) return new Response("fixture: no such route", { status: 404 });
      return m[2] ? new Response(results[Number(m[1])]) : batch(`b${m[1]}`);
    },
  );
  return {
    env: {
      ANTHROPIC_API_KEY: "fixture",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.addr.port}`,
    },
    bodies,
    server,
  };
};
// Counting is an area and multiplication is other. The cached match to
// counting drops. "Counting" then matches no title, and its one candidate
// is addition. The cached embedding of its prompt text points along every
// skill's, so the run needs no Ollama.
const snapAreaP = early(async () => {
  const text = "Counting. Skill: Counting. Counting.";
  const rec = new Uint8Array(32 + 768 * 4);
  rec.set(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  );
  rec.set(new Uint8Array(new Float32Array([1]).buffer), 32);
  const claude = fakeClaude();
  try {
    const out = await runIn(
      "snap",
      {
        ...finalBuild(),
        "build/2_ids.tsv": "counting\naddition\nmultiplication\n",
        "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"].slice(
          0,
          3 * 768 * 4,
        ),
        "build/2_cache.bin": rec,
        "build/5b_expand.tsv.gz": "addition\tCounting\n",
        "build/5c_snap.tsv.gz": "counting\tcounting\nsums\taddition\n",
        "build/5d_testable.tsv.gz":
          "counting\tarea\naddition\ttask\nmultiplication\tother\n",
      },
      ["build/5c_snap.tsv.gz"],
      claude.env,
    );
    return { ...out, bodies: claude.bodies };
  } finally {
    await claude.server.shutdown();
  }
});
Deno.test("snap: no area or other skill is a match or a candidate", async () => {
  const { code, stdout, stderr, files, bodies } = await snapAreaP();
  assert(code !== 0, stderr);
  assertEquals(files["build/5c_snap.tsv.gz"], "sums\taddition\n", stderr);
  assert(
    stdout.includes(
      "dropped 1 of 2 rows of build/5c_snap.tsv.gz: a match of class area or other",
    ),
    stdout,
  );
  const prompts = bodies.flatMap((b) =>
    (JSON.parse(b) as {
      requests: { params: { messages: { content: string }[] } }[];
    }).requests.map((r) => r.params.messages[0].content)
  );
  assertEquals(prompts.length, 1, stderr);
  assertEquals(
    prompts[0].split("Candidates:\n")[1],
    "1. addition — The arithmetic skill addition.",
  );
});

// Cached picks with no pools file: the stage stops and keeps every row.
const noPoolsP = early(() =>
  runIn("prereq", {
    ...finalBuild(),
    "build/2_ids.tsv": "counting\naddition\nmultiplication\n",
    "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"].slice(
      0,
      3 * 768 * 4,
    ),
    "build/2_pathological.tsv": "",
    "build/5_prereqs.tsv.gz": "addition\tcounting\n",
  }, ["build/5_prereqs.tsv.gz"])
);
Deno.test("prereq: cached picks with no pools file stop the stage", async () => {
  const { code, stderr, files } = await noPoolsP();
  assert(
    code !== 0 && stderr.includes("jj restore build/5_prereq_pools.tsv.gz"),
    stderr,
  );
  assertEquals(files["build/5_prereqs.tsv.gz"], "addition\tcounting\n");
});

Deno.test("prereq: a cache row that names a gone id drops and asks again", async () => {
  const { files, stderr } = await staleP();
  assertEquals(files["build/5_prereqs.tsv.gz"], "addition\tcounting\n", stderr);
  assertEquals(files["build/5b_expand.tsv.gz"], "addition\tCounting\n");
  assertEquals(files["build/5d_testable.tsv.gz"], "addition\ttask\n");
  const snap = await staleSnapP();
  assertEquals(
    snap.files["build/5c_snap.tsv.gz"],
    "counting\tcounting\nsums\toldadd\n",
    snap.stderr,
  );
  assert(stderr.includes("expected ANTHROPIC_API_KEY"), stderr);
  const [dup, none, drifted, merged, sampled, rest] = await Promise.all(
    staleCases.map((c) => c()),
  );
  assertEquals(
    sampled.files["build/5_prereqs.tsv.gz"],
    "multiplication\tcounting\n",
    sampled.stderr,
  );
  assertEquals(
    sampled.files["build/5_prereq_pools.tsv.gz"],
    `addition\t${await poolHash(
      ADDITION_POOL,
    )}\nmultiplication\tffffffffffff\n`,
  );
  assertEquals(rest.files["build/5_prereqs.tsv.gz"], "addition\tcounting\n");
  for (
    const [out, lines] of [
      [sampled, [
        "[prereq] 3 of 3 skills have a changed candidate pool, 1 of the 1 sample skills",
        "[prereq] sample run: only the sample skills ask. Grade them: sh chain.sh snap. Then sh chain.sh prereq asks the other 2 skills.",
        "[prereq] targets=1 todo=1 prompts",
      ]],
      [rest, [
        "[prereq] 2 of 3 skills have a changed candidate pool, 0 of the 1 sample skills",
        "[prereq] targets=3 todo=2 prompts",
      ]],
    ] as const
  ) {
    for (const l of lines) assert(out.stdout.includes(l), out.stdout);
  }
  assertEquals(drifted.files["build/5_prereqs.tsv.gz"], "addition\tcounting\n");
  assertEquals(merged.files["build/5_prereqs.tsv.gz"], "addition\tcounting\n");
  assert(sampled.stderr.includes("expected ANTHROPIC_API_KEY"), sampled.stderr);
  assertEquals(
    dup.files["build/5_prereqs.tsv.gz"],
    "addition\tcounting\n",
    dup.stderr,
  );
  assert(none.stderr.includes("expected ANTHROPIC_API_KEY"), none.stderr);
});

// An edge that another path implies is gone, and every closure is unchanged.
// Stage downward links four ESCO rows to school standards. count-money's link
// to multiplication becomes an edge, and so does the link that tally-coins
// takes through `parent`. keep-tally links a standard harder in raw score:
// an edge. measure-dose (grade 1) links fractions (grade 5), past the grade
// gap, and read-scales a standard whose Khan seed needs read-scales: a cycle.
// sum-coins and sort-coins pick count-money above them in raw score: both
// stay. keep-tally and read-scales pick each other: both picks drop.
const reduceP = early(() => {
  const b = finalBuild();
  const extra: [string, string, string, number, number?][] = [
    ["count-money", "", "", 4],
    ["tally-coins", "", "count-money", 5],
    ["keep-tally", "", "", 1],
    ["measure-dose", "grade:1", "", 6],
    ["fractions", "grade:5", "", 3],
    ["read-scales", "", "", 4],
    ["sum-coins", "", "", 4, 3.7],
    ["sort-coins", "", "", 4, 3.4],
  ];
  b["build/3b_tagged_deduped.tsv"] += extra.map(([id, tags, parent]) =>
    `${id}\t${id}\tThe skill ${id}.\tesco\t${tags}\t\tarithmetic\t\t${parent}\t\n`
  ).join("");
  b["build/4_difficulty.tsv"] += extra.map(([id, , , band, raw]) =>
    `${id}\t${raw ?? band}\n`
  ).join("");
  b["build/3j_downward_links.tsv"] += [
    "count-money\tmultiplication\t\tin",
    "keep-tally\tmultiplication\t\tin",
    "measure-dose\tfractions\t\t",
    "read-scales\tmultiplication\t\tout",
  ].join("\n") + "\n";
  return runIn("postproc", {
    ...b,
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition,counting\nsum-coins\tcount-money\nsort-coins\tcount-money\nkeep-tally\tread-scales\nread-scales\tkeep-tally\n",
    "build/1e_seed_edges.tsv": seedHeader +
      "read-scales\tmultiplication\tkhan\t1.00\t0\t0\n",
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: keeps direct prereqs only, with every closure unchanged; a downward link, own or through parent, is an edge under the grade and DAG guards; a pick of any raw score stays; a pair picked both ways drops", async () => {
  const out = await reduceP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\ncount-money\tmultiplication\tdownward\nkeep-tally\tmultiplication\tdownward\nmultiplication\taddition\tpick\nmultiplication\tread-scales\tkhan\nsort-coins\tcount-money\tpick\nsum-coins\tcount-money\tpick\ntally-coins\tmultiplication\tdownward\n",
  );
  for (
    const line of [
      "[postproc] dropped 2 picks of pairs picked both ways",
      "[postproc] downward: 5 links (1 through parent); dropped 1 past the grade gap; added 4",
      "[postproc] cycle-breaker: 1 edges (0 seed, 1 downward)",
    ]
  ) assert(out.stdout.includes(line), out.stdout);
});

// Addition is class area, so finalize drops multiplication → addition →
// counting. The reduction keeps multiplication → counting, so multiplication
// still reaches counting.
const areaPathP = early(async () => {
  const b = {
    ...finalBuild(),
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition,counting\n",
    "build/5d_testable.tsv.gz":
      "counting\ttask\naddition\tarea\nmultiplication\ttask\n",
  };
  const post = await runIn("postproc", b, ["build/6_edges.tsv"]);
  const fin = await runIn("finalize", {
    ...b,
    "build/6_edges.tsv": post.files["build/6_edges.tsv"],
  });
  return { post, fin };
});
Deno.test("postproc: a path through an area skill implies no edge", async () => {
  const { post, fin } = await areaPathP();
  assertEquals(post.code, 0, post.stderr);
  assertEquals(
    post.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\nmultiplication\tcounting\tpick\n",
  );
  assertEquals(fin.code, 0, fin.stderr);
  assertEquals(
    fin.files["skills.tsv"].split("\n").filter((l) =>
      l.startsWith("multiplication\t")
    ).map((l) => l.split("\t")[5]),
    ["counting"],
  );
});

// Grades: counting 1, addition and multiplication 5. Both seeds put a prereq
// more than 2 grades later first: the Khan one stays, the course-catalog one
// drops.
const courseP = early(() => {
  const b = finalBuild();
  b["build/3b_tagged_deduped.tsv"] =
    (b["build/3b_tagged_deduped.tsv"] as string)
      .replace(
        /^(addition|multiplication)(\t.*\tfoundation\t)grade:1/gm,
        "$1$2grade:5",
      );
  return runIn("postproc", {
    ...b,
    "build/5_prereqs.tsv.gz": "addition\tnone\n",
    "build/1e_seed_edges.tsv": seedHeader +
      "addition\tcounting\tkhan\t1.00\t0\t0\n" +
      "multiplication\tcounting\tcourses\t1.00\t0\t0\n",
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: a course seed past the grade gap drops; an expert seed stays", async () => {
  const out = await courseP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\ncounting\taddition\tkhan\n",
  );
});

// "mathematics" names the topic of 50 skills: a subject area. As a prereq of
// addition and multiplication, both inside it, its LLM edge and its seed edge
// leave the graph.
const subjectP = early(() => {
  const b = finalBuild();
  const fillers = Array.from({ length: 50 }, (_, i) => `filler-${i}`);
  b["build/3b_tagged_deduped.tsv"] += [
    "mathematics\tMathematics\t\tfoundation\t\t\t\t\t\t",
    ...fillers.map((id) => `${id}\t${id}\t\tfoundation\t\t\tmathematics\t\t\t`),
  ].join("\n") + "\n";
  b["build/4_difficulty.tsv"] += ["mathematics", ...fillers].map((id) =>
    `${id}\t0.5\n`
  ).join("");
  return runIn("postproc", {
    ...b,
    "build/5_prereqs.tsv.gz":
      "addition\tcounting,mathematics\nmultiplication\taddition\n",
    "build/1e_seed_edges.tsv": seedHeader +
      "mathematics\tmultiplication\tcourses\t1.00\t0\t0\n",
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: a subject area is no prereq of a skill inside it, seed edges included", async () => {
  const out = await subjectP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\n",
  );
});

// Claude names Calculus (grade 9) as a prereq of addition (grade 1): past the
// grade gap, so it drops. It names Counting Drills, harder in raw score, as a
// prereq of multiplication: no difficulty vetoes a named edge. Latin as a
// prereq of French I is cross-language. Counting-drills has no pick, so the
// orphan fix gives it counting.
const namedP = early(() => {
  const b = finalBuild();
  b["build/3b_tagged_deduped.tsv"] += [
    ["calculus", "grade:9"],
    ["latin", "grade:1"],
    ["french-i", "grade:1"],
    ["counting-drills", "grade:1"],
  ].map(([id, g]) =>
    `${id}\t${id}\tThe skill ${id}.\tfoundation\t${g}\t\tarithmetic,mathematics\t\t\t\n`
  ).join("");
  b["build/4_difficulty.tsv"] +=
    "calculus\t4\nlatin\t1\nfrench-i\t3\ncounting-drills\t5\n";
  return runIn("postproc", {
    ...b,
    "build/5_prereqs.tsv.gz": "addition\tcounting\nmultiplication\taddition\n",
    "build/5b_expand.tsv.gz":
      "addition\tCalculus; Ghost Skill\nfrench-i\tLatin\nmultiplication\tCounting Drills\n",
    "build/5c_snap.tsv.gz":
      "calculus\tcalculus\nghost-skill\tnone\nlatin\tlatin\ncounting-drills\tcounting-drills\n",
    "build/1e_seed_edges.tsv": seedHeader,
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: a named prereq past the grade gap drops, a harder one stays; a cross-language one drops", async () => {
  const out = await namedP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\ncounting-drills\tcounting\torphan\nmultiplication\taddition\tpick\nmultiplication\tcounting-drills\tsnap\n",
  );
});

// Two of the three named prereqs have no snap answer: past the 5% bound.
const unsnappedBuild = (): Fixture => ({
  ...finalBuild(),
  "build/5_prereqs.tsv.gz": "addition\tcounting\nmultiplication\taddition\n",
  "build/5b_expand.tsv.gz": "addition\tCounting; Tally\nmultiplication\tSums\n",
  "build/5c_snap.tsv.gz": "counting\tcounting\n",
  "build/1e_seed_edges.tsv": seedHeader,
});
const unsnappedFreeP = early(() =>
  runIn("postproc", unsnappedBuild(), [
    "build/6_edges.tsv",
    "build/6_stats.json",
  ], { SKIP_LLM: "1" })
);
const unsnappedPaidP = early(() => runIn("postproc", unsnappedBuild()));
Deno.test("postproc: unsnapped names link to nothing and count in 6_stats.json under SKIP_LLM=1; past 5% a paid run stops", async () => {
  const free = await unsnappedFreeP();
  assertEquals(free.code, 0, free.stderr);
  assertEquals(JSON.parse(free.files["build/6_stats.json"]), {
    names: 3,
    unsnapped: 2,
  });
  assert(free.files["build/6_edges.tsv"].includes("addition\tcounting\t"));
  const paid = await unsnappedPaidP();
  assert(
    paid.code !== 0 &&
      paid.stderr.includes(
        "build/5c_snap.tsv.gz: expected an answer for at least 95% of the 3 names in build/5b_expand.tsv.gz, received none for 2.",
      ),
    paid.stderr,
  );
});

// Two picks that one alias folds into one edge are one edge, not a redundant pair.
const reduceDupP = early(() =>
  runIn("postproc", {
    ...finalBuild(),
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\nplus\taddition\n",
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition,plus\n",
    "build/1e_seed_edges.tsv": seedHeader,
  }, ["build/6_edges.tsv"])
);
Deno.test("postproc: an edge that an alias repeats survives once", async () => {
  const out = await reduceDupP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\n",
  );
});

// 33 skills share one topic and one prereq, past PER_TOPIC_CAP (30). "far" is
// the last in line at the cap and has a second prereq.
const cappedP = early(() => {
  const ids = Array.from({ length: 33 }, (_, i) => `s${i}`);
  const row = (id: string) =>
    `${id}\t${id}\tThe skill ${id}.\tfoundation\t\t\tarithmetic\t\t\t`;
  return runIn("postproc", {
    ...finalBuild(),
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      ...["counting", "addition", "far", ...ids].map(row),
    ].join("\n") + "\n",
    "build/4_difficulty.tsv": [
      "id\tdifficulty_raw",
      "counting\t1",
      "addition\t2",
      "far\t9",
      ...ids.map((id) => `${id}\t3`),
    ].join("\n") + "\n",
    "build/5_prereqs.tsv.gz": "far\tcounting,addition\n" +
      ids.map((id) => `${id}\tcounting\n`).join(""),
    "build/1e_seed_edges.tsv": seedHeader,
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: a hub cap never takes the last prereq of a skill", async () => {
  const out = await cappedP();
  assertEquals(out.code, 0, out.stderr);
  const edges = out.files["build/6_edges.tsv"].split("\n");
  assertEquals(edges.filter((e) => /^s\d+\tcounting\t/.test(e)).length, 33);
  assertEquals(edges.filter((e) => e.startsWith("far\t")), [
    "far\taddition\tpick",
  ]);
});

// Each of these wrote a skills.tsv that breaks its own invariants, exit 0.
Deno.test(
  "finalize: writes a DAG of unique skills, or stops",
  early(async () => {
    // Every row takes the topic counting, so it passes the frequency filter,
    // except on the row counting itself. A long title cuts at a sentence end,
    // not at an abbreviation, and skips a code tag with no letter.
    const base = finalBuild();
    const long: [string, string, string][] = [
      ["counting", "counting", ""],
      ["addition", "addition", ""],
      ["multiplication", "multiplication", ""],
      [
        "civics",
        "Respond orally to civics test items related to U.S. Representatives. Name the senators of the state",
        "code:8-2.5",
      ],
      [
        "attire",
        "Demonstrate knowledge of scrubbed vs. non-scrubbed personnel attire and protocols in each room",
        "",
      ],
      [
        "constraints",
        "Identify possible constraints e.g. design issues, materials, manufacturing capacity, and the timescales",
        "code:DT.4a",
      ],
    ];
    base["build/3b_tagged_deduped.tsv"] = TAGGED_HEAD + "\n" +
      long.map(([id, title, code]) =>
        `${id}\t${title}\tThe arithmetic skill ${id}.\tfoundation\tgrade:1${
          code ? `,${code}` : ""
        }\t\tcounting,arithmetic\t\t\t\n`
      ).join("");
    for (const [id] of long.slice(3)) {
      base["build/4_difficulty.tsv"] += `${id}\t1\n`;
      base["build/5d_testable.tsv.gz"] += `${id}\ttask\n`;
    }
    const good = await runIn("finalize", base);
    assertEquals(good.code, 0, good.stderr);
    const out = good.files["skills.tsv"].split("\n").slice(1, -1).map((l) =>
      l.split("\t")
    );
    assertEquals(out[1][5], "counting");
    assertEquals(
      out.filter((c) => c[7].split(",").includes("counting")).map((c) => c[0]),
      ["addition", "multiplication", "civics", "attire", "constraints"],
      "a row takes its own id as topic, or loses a shared one",
    );
    assertEquals(out.slice(3).map((c) => c[2]), [
      "Respond orally to civics test items related to U.S. Representatives.",
      "Demonstrate knowledge of scrubbed vs. non-scrubbed personnel attire and…",
      "DT.4a",
    ]);
    const cases: [string, string, string][] = [
      [
        "build/6_edges.tsv",
        "counting\tmultiplication\tpick\n",
        "expected a DAG",
      ],
      [
        "build/6_edges.tsv",
        "addition\tghost\tpick\n",
        'expected a skill id, received "ghost"',
      ],
      [
        "build/3b_tagged_deduped.tsv",
        "counting\tcounting\td\tfoundation\t\t\tarithmetic\t\t\t\n",
        'build/3b_tagged_deduped.tsv:5: expected unique id, received a second "counting"',
      ],
    ];
    await Promise.all(cases.map(async ([path, extra, expected]) => {
      const build = finalBuild();
      build[path] += extra;
      const { code, stderr } = await runIn("finalize", build);
      assert(code !== 0 && stderr.includes(expected), `${expected}: ${stderr}`);
    }));
    const empty = finalBuild();
    empty["build/3b_tagged_deduped.tsv"] = TAGGED_HEAD + "\n";
    const { code, stderr } = await runIn("finalize", empty);
    assert(code !== 0 && stderr.includes("expected at least one row"), stderr);
  }),
);

// addition and accounting-records are class area: they leave skills.tsv and
// become topics of multiplication. counting does not become multiplication's
// prereq. No skill has a description, so each is cruft once it has no link:
// counting and multiplication stay, as an edge through an area skill is a
// link. accounting-records matches the junk-topic regex for tag slugs.
Deno.test(
  "finalize: a skill of class area or other becomes a topic of each dependent, or stops",
  early(async () => {
    const build = finalBuild();
    const ids = [
      "counting",
      "addition",
      "multiplication",
      "accounting-records",
    ];
    build["build/3b_tagged_deduped.tsv"] = [
      TAGGED_HEAD,
      ...ids.map((id) =>
        `${id}\t${id}\t\tfoundation\tgrade:1\t\tarithmetic\t\t\t`
      ),
    ].join("\n") + "\n";
    build["build/4_difficulty.tsv"] += "accounting-records\t1\n";
    build["build/6_edges.tsv"] += "multiplication\taccounting-records\tpick\n";
    build["build/5d_testable.tsv.gz"] =
      "counting\ttask\naddition\tarea\nmultiplication\tknowledge\naccounting-records\tother\n";
    const { code, stderr, files } = await runIn("finalize", build);
    assertEquals(code, 0, stderr);
    assertEquals(
      files["skills.tsv"].split("\n").slice(1).filter((l) => l).map((l) =>
        l.split("\t")
      ).map((c) => `${c[0]} [${c[5]}] [${c[7]}]`),
      [
        "counting [] []",
        "multiplication [] [addition,accounting-records]",
      ],
    );
    // 101 skills with no class: more than the bound of 100.
    const many = finalBuild();
    const extra = Array.from({ length: 101 }, (_, i) => `extra-${i}`);
    many["build/3b_tagged_deduped.tsv"] += extra.map((id) =>
      `${id}\t${id}\td\tfoundation\tgrade:1\t\tarithmetic\t\t\t\n`
    ).join("");
    many["build/4_difficulty.tsv"] += extra.map((id) => `${id}\t1\n`)
      .join("");
    const allArea = finalBuild();
    allArea["build/5d_testable.tsv.gz"] =
      "counting\tarea\naddition\tother\nmultiplication\tarea\n";
    const ghost = finalBuild();
    ghost["build/5d_testable.tsv.gz"] += "ghost\tarea\n";
    const cases: [Fixture, string][] = [
      [
        ghost,
        'build/5d_testable.tsv.gz:4: expected a skill id from build/3b_tagged_deduped.tsv, received "ghost". Run: deno run -A pipeline.ts prereq',
      ],
      [
        many,
        "build/5d_testable.tsv.gz: expected a class for all but at most 100 of the 104 skills in build/3b_tagged_deduped.tsv, received none for 101 (extra-0, extra-1, extra-2, extra-3, extra-4). Run: deno run -A pipeline.ts prereq",
      ],
      [
        allArea,
        "build/5d_testable.tsv.gz: expected at least one skill of class task or knowledge, received every one of the 3 skills as class area or other. Run: deno run -A pipeline.ts prereq",
      ],
    ];
    await Promise.all(cases.map(async ([bad, expected]) => {
      const { code, stderr } = await runIn("finalize", bad);
      assert(code !== 0 && stderr.includes(expected), `${expected}: ${stderr}`);
    }));
    // Under SKIP_LLM=1 the 101 skills stay nodes, and 7_stats.json counts them.
    const free = await runIn("finalize", many, [
      "skills.tsv",
      "build/7_stats.json",
    ], { SKIP_LLM: "1" });
    assertEquals(free.code, 0, free.stderr);
    assertEquals(JSON.parse(free.files["build/7_stats.json"]), {
      skills: 104,
      unclassified: 101,
    });
    assert(free.files["skills.tsv"].includes("\nextra-0\t"));
  }),
);

// With every seed through an area skill, the condition has nothing to grade
// and says so.
Deno.test(
  "status: exclusions that leave no seeds stop with a message",
  early(async () => {
    const seedless = goodBuild();
    seedless["build/5d_testable.tsv.gz"] = "counting\tarea\n";
    const { code, stderr } = await runIn("status", seedless, []);
    const expected =
      "expected seed edges outside skills of class area or other, received none: build/5d_testable.tsv.gz puts an end of each of the 1 seed edges in build/1e_seed_edges.tsv in class area or other.";
    assert(code !== 0 && stderr.includes(expected), `${expected}: ${stderr}`);
  }),
);

// counting ← addition ← multiplication, depths 0, 1, 2. With 3 rows the
// 99th-percentile depth D is 1: band = min(20, 1 + round(19 · depth / D)).
// Stage finalize reads no difficulty file. A chain of 39 under counting sets D
// to 38: depth 39 is band 20 (capped), depth 20 band 11.
Deno.test(
  "finalize: a skill's band comes from its depth over the 99th-percentile depth, capped at 20",
  early(async () => {
    const band = async (b: Fixture) => {
      delete b["build/4_difficulty.tsv"];
      const { code, stderr, files } = await runIn("finalize", b);
      assertEquals(code, 0, stderr);
      return new Map(
        files["skills.tsv"].split("\n").slice(1).filter((l) => l)
          .map((l) => l.split("\t")).map((c) => [c[0], Number(c[4])]),
      );
    };
    const short = await band(finalBuild());
    assertEquals(
      ["counting", "addition", "multiplication"].map((id) => short.get(id)),
      [1, 20, 20],
    );
    const long = finalBuild();
    const chain = Array.from({ length: 39 }, (_, i) => `step-${i + 1}`);
    long["build/3b_tagged_deduped.tsv"] += chain.map((id) =>
      `${id}\t${id}\tThe step ${id}.\tfoundation\t\t\tarithmetic\t\t\t\n`
    ).join("");
    long["build/6_edges.tsv"] += chain.map((id, i) =>
      `${id}\t${i ? chain[i - 1] : "counting"}\tpick\n`
    ).join("");
    long["build/5d_testable.tsv.gz"] += chain.map((id) => `${id}\ttask\n`)
      .join("");
    const deep = await band(long);
    assertEquals(
      ["counting", "step-20", "step-39"].map((id) => deep.get(id)),
      [1, 11, 20],
    );
  }),
);

// A topic that is not a slug passes the reader, which checks tags as text.
Deno.test(
  "finalize: a bad cell in the output stops the write and keeps the old file",
  early(async () => {
    const build = finalBuild();
    build["skills.tsv"] = "old\n";
    build["build/3b_tagged_deduped.tsv"] = [
      TAGGED_HEAD,
      ...["counting", "addition", "multiplication", "calculus"].map((id) =>
        `${id}\t${id}\td\tfoundation\tgrade:1\t\tBad Topic\t\t\t`
      ),
    ].join("\n") + "\n";
    build["build/4_difficulty.tsv"] += "calculus\t4\n";
    build["build/5d_testable.tsv.gz"] += "calculus\ttask\n";
    const { code, stderr, files } = await runIn("finalize", build);
    assert(
      code !== 0 &&
        stderr.includes(
          'skills.tsv:2: expected topics as slugs joined by commas, or empty, received "Bad Topic"',
        ),
      stderr,
    );
    assertEquals(files["skills.tsv"], "old\n");
  }),
);

const SLUG_AS =
  "a slug (lowercase letters and digits joined by single hyphens, at most 80 characters)";

// One bad cell per build table: the reader names the file, line, column,
// expectation, and received text, then the stage to rerun.
Deno.test(
  "build tables: a bad cell stops the reading stage with a message that names the fix",
  early(async () => {
    const withFiles = (base: Fixture, files: Fixture): Fixture => ({
      ...base,
      ...files,
    });
    const cases: [string, string, Fixture, string][] = [
      [
        "status",
        "1_skills",
        withFiles(goodBuild(), {
          "build/1_skills.tsv":
            "id\ttitle\tdescription\tsources\ttags\trefs\nAddition\tAddition\t\topensalt\tgrade:1\t\n",
        }),
        `build/1_skills.tsv:2: expected id as ${SLUG_AS}, received "Addition". Run: deno run -A pipeline.ts list`,
      ],
      [
        "dedupe",
        "3_tagged",
        {
          "build/3_tagged.tsv":
            "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs\ncounting\t\td\tfoundation\t\t\t\t\n",
        },
        'build/3_tagged.tsv:2: expected title as non-empty text, received ""',
      ],
      [
        "finalize",
        "3b_tagged_deduped",
        withFiles(finalBuild(), {
          "build/3b_tagged_deduped.tsv":
            `${TAGGED_HEAD}\ncounting\tcounting\td\tfoundation\n`,
        }),
        "build/3b_tagged_deduped.tsv:2: expected 10 tab-separated fields, received 4. Run: deno run -A pipeline.ts dedupe",
      ],
      [
        "finalize",
        "a parent that finalize drops",
        withFiles(finalBuild(), {
          "build/3b_tagged_deduped.tsv":
            (finalBuild()["build/3b_tagged_deduped.tsv"] as string).replace(
              "arithmetic,mathematics\t\t\t\naddition",
              "arithmetic,mathematics\t\tghost\t\naddition",
            ),
        }),
        'build/3b_tagged_deduped.tsv: expected the parent and spine topics of counting to stay rows, received "ghost", which stage finalize dropped.',
      ],
      [
        "finalize",
        "3b_aliases",
        withFiles(finalBuild(), {
          "build/3b_aliases.tsv": "dropped_id\tcanonical_id\nghost\tCounting\n",
        }),
        `build/3b_aliases.tsv:2: expected canonical_id as ${SLUG_AS}, received "Counting". Run: deno run -A pipeline.ts dedupe`,
      ],
      [
        "postproc",
        "4_difficulty",
        withFiles(finalBuild(), {
          "build/4_difficulty.tsv":
            "id\tdifficulty_raw\ncounting\t1\naddition\t2\nmultiplication\t0x10\n",
        }),
        'build/4_difficulty.tsv:4: expected difficulty_raw as a finite number, received "0x10". Run: deno run -A pipeline.ts difficulty',
      ],
      [
        "finalize",
        "6_edges",
        withFiles(finalBuild(), {
          "build/6_edges.tsv":
            "skill_id\tprereq_id\tsource\naddition\tcounting\tpick",
        }),
        'build/6_edges.tsv:2: expected a newline after the last row, received "addition\tcounting\tpick". Run: deno run -A pipeline.ts postproc',
      ],
      [
        "status",
        "1e_seed_edges",
        withFiles(goodBuild(), {
          "build/1e_seed_edges.tsv": seedHeader +
            "counting\taddition\tkhan\t1.00\t2\t0\n",
        }),
        'build/1e_seed_edges.tsv:2: expected holdout as 0 or 1, received "2". Run: deno run -A pipeline.ts seed-edges',
      ],
      [
        "status",
        "2_ids",
        withFiles(goodBuild(), {
          "build/2_ids.tsv": goodBuild()["build/2_ids.tsv"] + "counting\n",
        }),
        'build/2_ids.tsv:8: expected unique id, received a second "counting". Run: deno run -A pipeline.ts embed',
      ],
      [
        "postproc",
        "5_prereqs",
        withFiles(finalBuild(), {
          "build/5_prereqs.tsv.gz": "addition\tCounting\n",
        }),
        `build/5_prereqs.tsv.gz:1: expected picks as "none" or slugs joined by commas, received "Counting". Run: deno run -A pipeline.ts prereq`,
      ],
      [
        "prereq",
        "2_pathological",
        withFiles(finalBuild(), {
          "build/2_ids.tsv": goodBuild()["build/2_ids.tsv"],
          "build/2_embeddings.bin": goodBuild()["build/2_embeddings.bin"],
          "build/2_pathological.tsv": "counting\nDep\n",
        }),
        `build/2_pathological.tsv:2: expected id as ${SLUG_AS}, received "Dep". Run: deno run -A pipeline.ts embed`,
      ],
      [
        "status",
        "skills.tsv",
        withFiles(goodBuild(), {
          "skills.tsv": goodBuild()["skills.tsv"] +
            "late\tlate\tlate\t\t0\t\t\t\t\t\tfoundation\t\t\n",
        }),
        'skills.tsv:9: expected difficulty as an integer 1–20, received "0". Run: deno run -A pipeline.ts finalize',
      ],
      [
        "postproc",
        "5_prereqs ids",
        withFiles(finalBuild(), {
          "build/5_prereqs.tsv.gz":
            "addition\tcounting\nmultiplication\tghost\n",
          "build/1e_seed_edges.tsv": seedHeader,
        }),
        'build/5_prereqs.tsv.gz:2: expected a skill id from build/3b_tagged_deduped.tsv, received "ghost". Run: deno run -A pipeline.ts prereq. It drops the rows that name a gone id and asks again.',
      ],
      [
        "postproc",
        "1e_seed_edges ids",
        withFiles(finalBuild(), {
          "build/5_prereqs.tsv.gz": "addition\tcounting\n",
          "build/1e_seed_edges.tsv": seedHeader +
            "counting\taddition\tkhan\t1.00\t0\t0\nghost\taddition\tkhan\t1.00\t1\t0\n",
        }),
        'build/1e_seed_edges.tsv:3: expected a skill id from build/3b_tagged_deduped.tsv, received "ghost". Run: deno run -A pipeline.ts seed-edges',
      ],
      // A source with no licence in SOURCE_LICENCE never reaches skills.tsv: no
      // build table holds it.
      [
        "finalize",
        "unlicensed source",
        withFiles(finalBuild(), {
          "build/3b_tagged_deduped.tsv":
            (finalBuild()["build/3b_tagged_deduped.tsv"] as string).replace(
              "\tfoundation\t",
              "\tfoundation,mystery\t",
            ),
        }),
        "build/3b_tagged_deduped.tsv:2: expected sources as distinct sources joined by commas, each one of bncc,",
      ],
    ];
    await Promise.all(cases.map(async ([stage, name, fixture, expected]) => {
      const { code, stderr } = await runIn(stage, fixture, []);
      assert(code !== 0 && stderr.includes(expected), `${name}: ${stderr}`);
    }));
  }),
);

Deno.test("build tables: a list or tagged row needs licensed sources and distinct non-empty tags", () => {
  const head =
    "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs\n";
  const parse = (sources: string, tags: string) => {
    try {
      parseTable(TAGGED_RAW, `${head}a\tA\t\t${sources}\t${tags}\t\t\t\n`);
      return "ok";
    } catch (e) {
      return (e as Error).message.replace(/ as .*/, "");
    }
  };
  assertEquals(parse("esco,onet", "grade:1,esco:group"), "ok");
  assertEquals(parse("esco", ""), "ok");
  const bad = "build/3_tagged.tsv:2: expected";
  assertEquals(parse("esco,esco", ""), `${bad} sources`);
  assertEquals(parse("mystery", ""), `${bad} sources`);
  assertEquals(parse("esco", "grade:1,grade:1"), `${bad} tags`);
  assertEquals(parse("esco", "grade:1,,x"), `${bad} tags`);
});

// The repo's data/ as symlinks, with the given data/ and build/ files written
// in place of the originals.
const farm = (files: Record<string, string>): string => {
  const dir = Deno.makeTempDirSync();
  const link = (rel: string) => {
    for (const e of Deno.readDirSync(`data/${rel}`)) {
      const path = `data/${rel}${e.name}`;
      const hit = Object.keys(files).filter((f) =>
        f === path || f.startsWith(`${path}/`)
      );
      if (!hit.length) {
        Deno.symlinkSync(Deno.realPathSync(path), `${dir}/${path}`);
      } else if (e.isDirectory) {
        Deno.mkdirSync(`${dir}/${path}`);
        link(`${rel}${e.name}/`);
      }
    }
  };
  Deno.mkdirSync(`${dir}/data`);
  Deno.mkdirSync(`${dir}/build`);
  link("");
  for (const [path, body] of Object.entries(files)) {
    Deno.writeTextFileSync(`${dir}/${path}`, body);
  }
  return dir;
};

// Each of these exited 0, or crashed without naming the file.
Deno.test(
  "a bad input file or stage name stops the run and names the cause",
  early(async () => {
    const esco = Deno.readTextFileSync("data/esco/skills_en.csv");
    const [skillsHead, skillsRow] = Deno.readTextFileSync(
      "data/onet/Skills.txt",
    )
      .split("\n").map((l) => l.split("\t"));
    const onetSkillId = skillsRow[skillsHead.indexOf("Element ID")];
    const cases: [string, Record<string, string>, string][] = [
      ["constructor", {}, "unknown stage: constructor"],
      [
        "list",
        {
          "data/esco/skills_en.csv": esco.replace(
            "preferredLabel",
            "preferredLabe1",
          ),
        },
        'data/esco/skills_en.csv: expected a column "preferredLabel"',
      ],
      [
        "list",
        { "data/onet/Task Statements.txt": "" },
        "data/onet/Task Statements.txt: expected a header row",
      ],
      // "Error: " pins the start of the message: a header error that readCsv
      // wraps as a CSV parse error holds the rest of this text too.
      [
        "list",
        { "data/esco/skills_en.csv": "" },
        "Error: data/esco/skills_en.csv: expected a header row",
      ],
      [
        "list",
        { "data/lightcast/skills.json": '{"attributions":[]}' },
        "data/lightcast/skills.json: expected",
      ],
      [
        "list",
        {
          "data/onet/Content Model Reference.txt":
            "Element ID\tElement Name\tDescription\nElement ID\tElement Name\tDescription\n",
        },
        "data/onet/Content Model Reference.txt:2: expected a data row, received a copy of the header",
      ],
      [
        "list",
        {
          "data/onet/Content Model Reference.txt":
            "Element ID\tElement Name\tDescription\nx\ty\tz\n",
        },
        `data/onet/Skills.txt:2: expected an Element ID of data/onet/Content Model Reference.txt with its Element Name, and a Data Value within the range of its Scale ID in data/onet/Scales Reference.txt, received ["${onetSkillId}",`,
      ],
      [
        "list",
        { "build/1b_infill.tsv": "a\tdone\nb\thal" },
        "build/1b_infill.tsv: expected a newline after the last row",
      ],
    ];
    await Promise.all(cases.map(async ([stage, files, expected]) => {
      const dir = farm(files);
      const out = await run([stage], dir, 10_000);
      Deno.removeSync(dir, { recursive: true });
      const stderr = new TextDecoder().decode(out.stderr);
      assert(
        out.code !== 0 && stderr.includes(expected),
        `${expected}: ${stderr}`,
      );
    }));
  }),
);

// REG-MF1: OpenSALT splits these concepts into hundreds of grade variants and
// emits no hub, so data/_foundations.json supplies them. A foundation may merge
// into an existing skill, so the check follows its foundation:<id> tag.
Deno.test("list: every foundation lands in a skill", () => {
  const tags = new Set(rows.flatMap((c) => c[4].split(",")));
  const { foundations } = JSON.parse(
    Deno.readTextFileSync("data/_foundations.json"),
  );
  const missing = foundations.map((f: { id: string }) => `foundation:${f.id}`)
    .filter((t: string) => !tags.has(t));
  assertEquals(missing, [], "foundations missing from build/1_skills.tsv");
  for (const id of ["addition", "multiplication", "fractions", "loops"]) {
    assert(rows.some((c) => c[0] === id), `no skill has id ${id}`);
  }
});

// Learning Commons: 5 nodes and 3 edges. The ids are node uuids in the export.
const lcExtractOf = (frameworks: string[], rows: object[]) =>
  gzip(
    [{ k: "attributions", statements: frameworks }, ...rows]
      .map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
const lcExtract = (rows: object[]) =>
  lcExtractOf(["Learning Commons, CC BY 4.0"], rows);
const lcItem = (id: string, text: string, code = "") => ({
  k: "item",
  id,
  text,
  code,
  type: "Standard",
  grades: ["3"],
  attribution: 0,
});
const lcFixture = () => [
  lcItem("n1", "Add fractions with like denominators", "3.NF.A.1"),
  lcItem("n2", "Compare two fractions with the same numerator"),
  lcItem("n3", "Solve word problems about money"),
  {
    k: "component",
    id: "n4",
    text: "Name a unit fraction",
    grades: ["3"],
    attribution: 0,
  },
  lcItem("n5", "Round whole numbers to the nearest ten"),
  { k: "edge", rel: "buildsTowards", from: "n2", to: "n1" },
  { k: "edge", rel: "buildsTowards", from: "n3", to: "n5" },
  { k: "edge", rel: "hasStandardAlignment", from: "n3", to: "n5" },
];

Deno.test("list: Learning Commons rows carry the source, grade tags, and a clean title", () => {
  const lc = rows.filter((c) => c[3].includes("learningcommons"));
  assertGreater(lc.length, 1000, "too few Learning Commons rows");
  assert(
    lc.some((c) => c[4].split(",").includes("learningcommons:component")),
    "no learning component",
  );
  assert(
    lc.some((c) => c[4].split(",").includes("learningcommons:standard")),
    "no standards item",
  );
  assert(lc.some((c) => /(^|,)grade:K(,|$)/.test(c[4])), "no grade:K tag");
  assertEquals(
    lc.filter((c) => /<\/?[a-z][^>]*>/i.test(c[1] + c[2])).length,
    0,
    "markup left in a Learning Commons row",
  );
  const ids = new Set(
    Deno.readTextFileSync(`${LIST}/build/1m_lc_ids.tsv`).split("\n").slice(1)
      .filter((l) => l).map((l) => l.split("\t")[1]),
  );
  assert(
    lc.every((c) => ids.has(c[0])),
    "a Learning Commons row has no node in build/1m_lc_ids.tsv",
  );
});

// Stage list over Learning Commons nodes that an alignment ties to a kept
// standard: k1 holds a row. k2, a Component, aligns to k1; k5, a Component of
// a third framework, aligns only to k2; k3 shares no grade with k1; k4 is a
// second code of k2's framework with another statement.
const lcAttachP = early(async () => {
  const dir = listDir("learningcommons");
  const item = (
    id: string,
    text: string,
    type: string,
    framework: number,
    grades: string[],
    code = "",
  ) => ({ k: "item", id, text, code, type, grades, attribution: framework });
  Deno.writeFileSync(
    `${dir}/data/learningcommons/graph.jsonl.gz`,
    await lcExtractOf(["F0", "F1", "F2"], [
      item("k1", "Add fractions with like denominators", "Standard", 0, [
        "3",
      ]),
      item("k2", "Add fractions that share a denominator", "Component", 1, [
        "3",
      ], "B.1"),
      item("k3", "Add fractions with unlike denominators", "Component", 2, [
        "5",
      ]),
      item(
        "k4",
        "Subtract fractions that share a denominator",
        "Component",
        1,
        [
          "3",
        ],
        "B.2",
      ),
      item("k5", "Sum fractions over one denominator", "Component", 2, ["3"]),
      ...[["k2", "k1"], ["k3", "k1"], ["k4", "k1"], ["k5", "k2"]].map((
        [from, to],
      ) => ({ k: "edge", rel: "hasStandardAlignment", from, to })),
    ]),
  );
  const out = await run(["list"], dir, LIST_BOUND_MS);
  const read = (f: string) =>
    out.success ? Deno.readTextFileSync(`${dir}/build/${f}`) : "";
  const r = {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
    skills: read("1_skills.tsv"),
    rejected: read("1n_rejected.tsv"),
  };
  Deno.removeSync(dir, { recursive: true });
  return r;
});

Deno.test("list: a dropped Learning Commons standard lands on the row of an aligned standard that names its grade, unless the row holds another code of its framework", async () => {
  const { code, stderr, skills, rejected } = await lcAttachP();
  assertEquals(code, 0, stderr);
  const refs = skills.split("\n").map((l) => l.split("\t"))
    .filter((c) => c[5]?.includes("learningcommons:k1")).map((c) => c[5]);
  assertEquals(refs, [
    "learningcommons:k1,learningcommons:k2,learningcommons:k5",
  ]);
  const dropped = rejected.split("\n").filter((l) =>
    l.startsWith("learningcommons:")
  ).sort();
  assertEquals(dropped, [
    "learningcommons:k3\tscaffolding-type",
    "learningcommons:k4\tscaffolding-type",
  ]);
});

// Stage list over Learning Commons standards whose titles share a key: s1
// and s2, two codes of one framework, summarize to one title; g1, g2, and g3
// share a key in three frameworks, g2 at another grade; o1 (grades 3-5) and
// o2 (grades 4-6) share a key and grades 4 and 5; al shares its name
// with the Lightcast skill Active Listening; p1 and p2, two codes of one
// framework, clean to one text. w1 and w2: one statement at grades 1 and 4 in
// two frameworks. c1 and c2: two statements at grades 1 and 2 whose summaries
// collide.
const lcKeyP = early(async () => {
  const dir = listDir("learningcommons");
  const item = (
    id: string,
    text: string,
    framework: number,
    grade: string,
    code: string,
    grades = [grade],
  ) => ({
    k: "item",
    id,
    text,
    code,
    type: "Standard",
    grades,
    attribution: framework,
  });
  Deno.writeFileSync(
    `${dir}/data/learningcommons/graph.jsonl.gz`,
    await lcExtractOf(["F0", "F1", "F2"], [
      item("s1", "Solve word problems within 20", 0, "3", "3.OA.A.1"),
      item("s2", "Solve word problems within 100", 0, "3", "3.OA.A.2"),
      item("g1", "Count objects in a line", 0, "1", "1.CC.1"),
      item("g2", "Count Objects in a line", 1, "2", "2.CC.1"),
      item("g3", "Count objects in a Line", 2, "1", "1.C.1"),
      item("al", "Active listening", 0, "3", "AL.1"),
      item(
        "p1",
        "With prompting and support, name the parts of a book.",
        0,
        "K",
        "RL.K.5",
      ),
      item("p2", "Name the parts of a book.", 0, "1", "RL.1.5"),
      item("o1", "Compare Decimals", 0, "3", "3.D.1", ["3", "4", "5"]),
      item("o2", "Compare decimals", 1, "4", "4.D.1", ["4", "5", "6"]),
      item("w1", "Stages of the water cycle and their causes", 1, "1", "W.1"),
      item("w2", "Stages of the water cycle and their causes", 2, "4", "W.4"),
      item("c1", "Add numbers within 20", 1, "1", "C.1"),
      item("c2", "Add numbers within 100", 2, "2", "C.2"),
    ]),
  );
  Deno.writeTextFileSync(
    `${dir}/build/1c_summarize.tsv`,
    "solve-word-problems-within-20\tSolving word problems with sums\nsolve-word-problems-within-100\tSolving word problems with sums\nadd-numbers-within-20\tAdding numbers with sums\nadd-numbers-within-100\tAdding numbers with sums\n",
    { append: true },
  );
  const out = await run(["list"], dir, LIST_BOUND_MS);
  const r = {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
    skills: out.success
      ? Deno.readTextFileSync(`${dir}/build/1_skills.tsv`)
      : "",
  };
  Deno.removeSync(dir, { recursive: true });
  return r;
});

Deno.test("list: the text and key merges keep two standards of one framework apart, and the key merge rows that share no grade, and a Lightcast skill and a graded row", async () => {
  const { code, stderr, skills } = await lcKeyP();
  assertEquals(code, 0, stderr);
  const cols = skills.split("\n").map((l) => l.split("\t"));
  const rowOf = (ref: string) => {
    const r = cols.filter((c) => c[5]?.split(",").includes(ref));
    assertEquals(r.length, 1, `rows of ${ref}`);
    return r[0];
  };
  const lc = (id: string) => rowOf(`learningcommons:${id}`);
  assertEquals([lc("s1")[0], lc("s2")[0]].sort(), [
    "solving-word-problems-with-sums",
    "solving-word-problems-with-sums-2",
  ]);
  assertEquals(lc("g1")[0], lc("g3")[0]);
  assert(lc("g1")[0] !== lc("g2")[0], "g1 and g2 share no grade");
  assertEquals(lc("o1")[0], lc("o2")[0]);
  assert(lc("p1")[0] !== lc("p2")[0], "p1 and p2: one text, two codes");
  assertEquals(lc("al")[5].includes("lightcast:"), false, lc("al").join(" "));
  const skill = rowOf("lightcast:KS1205H6HZDXGDV2R0QZ");
  assertEquals(skill[4].includes("grade:"), false, skill.join(" "));
});

Deno.test("list: one statement at two grades is one row; two statements whose summaries collide at two grades are two", async () => {
  const { code, stderr, skills } = await lcKeyP();
  assertEquals(code, 0, stderr);
  const rowOf = (id: string) => {
    const r = skills.split("\n").map((l) => l.split("\t")).filter((c) =>
      c[5]?.split(",").includes(`learningcommons:${id}`)
    );
    assertEquals(r.length, 1, `rows of ${id}`);
    return r[0][0];
  };
  assertEquals(rowOf("w1"), rowOf("w2"));
  assert(rowOf("c1") !== rowOf("c2"), "grades 1 and 2, two statements");
});

Deno.test("lcSeedEdges: buildsTowards runs prereq to dependent through aliases; the rest is quarantined", async () => {
  const { lcSeedEdges } = await import("./sources.ts");
  const dir = Deno.makeTempDirSync();
  Deno.mkdirSync(`${dir}/data/learningcommons`, { recursive: true });
  Deno.writeFileSync(
    `${dir}/data/learningcommons/graph.jsonl.gz`,
    await lcExtract(lcFixture()),
  );
  const cwd = Deno.cwd();
  Deno.chdir(dir);
  try {
    const { edges, dropped } = lcSeedEdges(
      new Map([["n1", "add-fractions"], ["n2", "compare-fractions"], [
        "n3",
        "money",
      ], ["n5", "round-tens"]]),
      new Map([["compare-fractions", "fractions"], ["round-tens", "money"]]),
    );
    // n2 -> n1 resolves; n3 -> n5 folds into one skill through an alias.
    assertEquals(edges.map((e) => [e.src, e.dst]), [[
      "fractions",
      "add-fractions",
    ]]);
    assertEquals(dropped.map((d) => d.reason), ["self-loop"]);
    // A node that stage list dropped has no skill; the edge goes to quarantine.
    const none = lcSeedEdges(new Map([["n1", "add-fractions"]]), new Map());
    assertEquals(none.edges, []);
    assertEquals(none.dropped.map((d) => d.reason), ["no-skill", "no-skill"]);
  } finally {
    Deno.chdir(cwd);
    Deno.removeSync(dir, { recursive: true });
  }
});

// Header columns are the ones the reader uses plus noise the real files carry.
const COURSE_HEAD = "dataset,code,title,description\n";
const EDGE_HEAD =
  "institution,dataset,edition,source_prereq,target_course,group_index,is_alternative,timing,min_grade\n";
const edgeRow = (
  ds: string,
  src: string,
  dst: string,
  group: number,
  alt: number,
  timing: string,
) => `U,${ds},e,${src},${dst},${group},${alt},${timing},\n`;

async function inCourseDir<T>(
  courses: string,
  edges: string,
  f: (m: typeof import("./lib.ts")) => Promise<T>,
): Promise<T> {
  const m = await import("./lib.ts");
  const dir = Deno.makeTempDirSync();
  Deno.mkdirSync(`${dir}/data/courses`, { recursive: true });
  Deno.writeFileSync(`${dir}/data/courses/courses.csv.gz`, await gzip(courses));
  Deno.writeFileSync(
    `${dir}/data/courses/prereq_edges.csv.gz`,
    await gzip(edges),
  );
  const cwd = Deno.cwd();
  Deno.chdir(dir);
  try {
    return await f(m);
  } finally {
    Deno.chdir(cwd);
    Deno.removeSync(dir, { recursive: true });
  }
}

Deno.test("readCoursePairs: joins codes to titles, keeps timing before, splits OR groups, quarantines the rest", async () => {
  const courses = COURSE_HEAD + [
    'd1,A100,Algebra,"a, b"',
    "d1,B200,Calculus,",
    "d1,C300,  Real   Analysis ,",
    "d1,D400,Topology,",
    "d1,X1,Software Engineering,",
    "d1,X1,(continuation),",
    "d1,E1,,",
    "d1,F1,Calculus III for Engineers,",
    "d1,G1,Introduction to Topology Lab II,",
    "d1,H1,CEN 271,",
    "d1,J1,Ethics in Islam,",
    "d1,K1,ETHICS IN ISLAM,",
    "d1,L1,Practicum II,",
    "d2,A100,Algebra,",
    "d2,D400,Topology,",
  ].join("\n") + "\n";
  const edges = EDGE_HEAD +
    edgeRow("d1", "A100", "B200", 0, 0, "before") +
    // One OR group: each alternative alone is a pair.
    edgeRow("d1", "A100", "C300", 1, 1, "before") +
    edgeRow("d1", "B200", "C300", 1, 1, "before") +
    edgeRow("d1", "C300", "D400", 0, 0, "concurrent") +
    edgeRow("d1", "B200", "D400", 0, 0, "before_or_concurrent") +
    edgeRow("d1", "Z9", "D400", 0, 0, "before") +
    edgeRow("d1", "X1", "D400", 0, 0, "before") +
    edgeRow("d1", "E1", "D400", 0, 0, "before") +
    // The same titles in another dataset make one pair.
    edgeRow("d2", "A100", "D400", 0, 0, "before") +
    edgeRow("d1", "A100", "D400", 0, 0, "before") +
    // Course wrapping goes, so these name Calculus and Topology.
    edgeRow("d1", "F1", "G1", 0, 0, "before") +
    edgeRow("d1", "B200", "F1", 0, 0, "before") +
    edgeRow("d1", "H1", "D400", 0, 0, "before") +
    edgeRow("d1", "A100", "J1", 0, 0, "before") +
    // A case variant of a kept pair makes no second pair.
    edgeRow("d1", "A100", "K1", 0, 0, "before") +
    // A wrapper word alone names no topic.
    edgeRow("d1", "L1", "D400", 0, 0, "before");
  const r = await inCourseDir(courses, edges, (m) => m.readCoursePairs());
  assertEquals(r.pairs.map((p) => [p.src, p.dst]), [
    ["Algebra", "Calculus"],
    ["Algebra", "Real Analysis"],
    ["Calculus", "Real Analysis"],
    ["Algebra", "Topology"],
    ["Calculus", "Topology"],
    ["Algebra", "Ethics in Islam"],
  ]);
  assertEquals(r.pairs[0].raw, "d1:A100->B200");
  assertEquals(r.dropped.map((d) => [d.raw, d.reason]), [
    ["d1:Z9->D400", "no-course"],
    ["d1:X1->D400", "ambiguous-code"],
    ["d1:E1->D400", "no-title"],
    ["d1:B200->F1", "same-topic"],
    ["d1:H1->D400", "code-title"],
    ["d1:L1->D400", "no-topic"],
  ]);
  assertEquals(r.timingCounts, {
    before: 14,
    concurrent: 1,
    before_or_concurrent: 1,
  });
});

Deno.test("courseTopic: a strip never leaves a dangling connector or cuts a year", async () => {
  const { courseTopic } = await import("./lib.ts");
  assertEquals(
    [
      "Soil Mechanics and Laboratory",
      "History of Europe from 1350 to 1618",
      "Advanced Topics in Digital Fabrication II",
      "Introduction to Programming in C",
    ].map(courseTopic),
    [
      "Soil Mechanics and Laboratory",
      "History of Europe from 1350 to 1618",
      "Digital Fabrication",
      "Programming in C",
    ],
  );
});

Deno.test("readCoursePairs: the order more institutions give wins, and a tie drops both", async () => {
  const courses = COURSE_HEAD + ["d1", "d2", "d3"].flatMap((d) => [
    `${d},A,Algebra,`,
    `${d},B,Calculus,`,
    `${d},C,Physics,`,
    `${d},D,Chemistry,`,
  ]).join("\n") + "\n";
  const row = (inst: string, ds: string, s: string, t: string) =>
    `${inst},${ds},e,${s},${t},0,0,before,\n`;
  const edges = EDGE_HEAD +
    row("U1", "d1", "A", "B") + row("U2", "d2", "A", "B") +
    row("U3", "d3", "B", "A") +
    row("U1", "d1", "C", "D") + row("U2", "d2", "D", "C");
  const r = await inCourseDir(courses, edges, (m) => m.readCoursePairs());
  assertEquals(r.pairs.map((p) => [p.src, p.dst]), [["Algebra", "Calculus"]]);
  assertEquals(r.dropped.map((d) => [d.raw, d.reason]), [
    ["d3:B->A", "minority-order"],
    ["d1:C->D", "contested-order"],
    ["d2:D->C", "contested-order"],
  ]);
});

Deno.test("readCoursePairs: an unknown timing or alternative flag throws with the line", async () => {
  const courses = COURSE_HEAD + "d1,A,Algebra,\nd1,B,Calculus,\n";
  for (
    const [row, want] of [
      [
        edgeRow("d1", "A", "B", 0, 0, "after"),
        "timing as before, concurrent, or before_or_concurrent",
      ],
      [edgeRow("d1", "A", "B", 0, 2, "before"), "is_alternative as 0 or 1"],
    ]
  ) {
    const err = await inCourseDir(
      courses,
      EDGE_HEAD + row,
      async (m) => {
        try {
          await m.readCoursePairs();
        } catch (e) {
          return (e as Error).message;
        }
        return "";
      },
    );
    assert(err.includes("prereq_edges.csv.gz:2") && err.includes(want), err);
  }
});

Deno.test("readCoursePairs: an empty duplicate title is no title, and a missing file names the downloader", async () => {
  const courses = COURSE_HEAD + [
    "d1,A100,Algebra,",
    "d1,A100,,",
    "d1,B200,Calculus,",
    "d1,B200,Analysis,",
  ].join("\n") + "\n";
  const edges = EDGE_HEAD + edgeRow("d1", "A100", "B200", 0, 0, "before");
  const r = await inCourseDir(courses, edges, async (m) => {
    const ok = await m.readCoursePairs();
    Deno.removeSync("data/courses/courses.csv.gz");
    let err = "";
    try {
      await m.readCoursePairs();
    } catch (e) {
      err = (e as Error).message;
    }
    return { ok, err };
  });
  assertEquals(r.ok.pairs, []);
  assertEquals(r.ok.dropped.map((d) => d.reason), ["ambiguous-code"]);
  assert(
    r.err.includes(
      "data/courses/courses.csv.gz: missing. Run: deno run -A data/download.ts",
    ),
    r.err,
  );
});

Deno.test("readCoursePairs: one distinct title beside an empty one joins", async () => {
  const courses = COURSE_HEAD +
    "d1,A100,Algebra,\nd1,A100,,\nd1,B200,Calculus,\n";
  const edges = EDGE_HEAD + edgeRow("d1", "A100", "B200", 0, 0, "before");
  const r = await inCourseDir(courses, edges, (m) => m.readCoursePairs());
  assertEquals(r.pairs.map((p) => [p.src, p.dst]), [["Algebra", "Calculus"]]);
});

Deno.test("readCoursePairs: a truncated gzip names the file to delete, because the downloader skips an existing file", async () => {
  const err = await inCourseDir(
    COURSE_HEAD + "d1,A,Algebra,\n",
    EDGE_HEAD,
    async (m) => {
      Deno.writeFileSync(
        "data/courses/courses.csv.gz",
        new Uint8Array([31, 139, 8]),
      );
      try {
        await m.readCoursePairs();
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    },
  );
  assert(err.includes("rm data/courses/courses.csv.gz;"), err);
});

// Embeddings: one orthogonal axis per group, so a group of rows shares a vector.
Deno.test(
  "dedupe: an alignment edge merges; an O*NET child with its parent's title merges into it; two ESCO concepts, or an ESCO group and any row, never merge; a merged skill names every source and ref of its group; a Lightcast item merges only through its same link; each ESCO row and each O*NET or Lightcast child row takes its parent, and the other broader concepts and O*NET element topics become spine topics",
  early(async () => {
    const skills: [string, string, string, string, number][] = [
      // id, title, sources, tags, vector axis
      ["lc-a", "Sketch a bar model of a story", "learningcommons", "", 3],
      [
        "lc-b",
        "Draw tape diagrams for word problems",
        "learningcommons",
        "",
        3,
      ],
      ["lc-c", "Recite the months of the year", "learningcommons", "", 4],
      ["lc-d", "Name the days of a week", "learningcommons", "", 4],
      // One title from ESCO and O*NET: the merged skill names both sources
      // and holds both refs.
      ["operate-forklifts", "Operate forklifts", "esco", "", 10],
      ["forklifts-operate", "Forklifts operate", "onet", "", 10],
      // Two ESCO skills with one token signature, and an ESCO skill group
      // with the title of an O*NET row: neither pair merges.
      ["sql", "SQL", "esco", "", 11],
      ["sql-2", "SQL", "esco", "", 11],
      ["languages", "Languages", "esco", "esco:group", 12],
      ["languages-2", "Languages", "onet", "", 12],
      // An O*NET DWA with the title of its ESCO parent, linked "child": it
      // merges into the parent, as a "same" item does. A rare tool drops.
      ["review-art", "Review art", "esco", "", 13],
      ["review-art-2", "Review art", "onet", "onet:dwa", 13],
      ["gizmos", "Gizmos", "onet", "onet:tool,onet:tech", 14],
      // The O*NET element Mathematics, a topic of A.
      ["mathematics", "Mathematics", "onet", "onet:knowledge", 15],
      // Lightcast: the same as the DWA row, which it joins; a child of G with
      // the title and vector of an ESCO skill, which it does not join; and a
      // "none" skill with no parent. Claude refused the prompt of a fourth,
      // which drops.
      ["art-critique", "Art critique", "lightcast", "", 16],
      ["review-art-3", "Review art", "lightcast", "", 13],
      ["gadgetry", "Gadgetry", "lightcast", "", 17],
      ["biological-toxins", "Biological toxins", "lightcast", "", 18],
    ];
    const refsOf: Record<string, string> = {
      "operate-forklifts": `esco:${ESCO_A}`,
      "forklifts-operate": "onet:9.9",
      // Stage list matched Lightcast LC4 to B by name.
      sql: `esco:${ESCO_B},lightcast:LC4`,
      "sql-2": `esco:${ESCO_G}`,
      languages: "esco:isced-f/02",
      "review-art": `esco:${ESCO_D}`,
      "review-art-2": "onet:4.A.1.a.1.I01.D01",
      gizmos: "onet:tool/11111111",
      mathematics: "onet:2.C.4.a",
      "art-critique": "lightcast:LC1",
      "review-art-3": "lightcast:LC2",
      gadgetry: "lightcast:LC3",
      "biological-toxins": "lightcast:LC5",
    };
    const emb = new Float32Array(skills.length * 768);
    skills.forEach(([, , , , axis], i) => emb[i * 768 + axis] = 1);
    const { code, stderr, files } = await runIn("dedupe", {
      "build/3_tagged.tsv": [
        "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs",
        ...skills.map(([id, title, sources, tags]) =>
          [id, title, "", sources, tags, "", "", refsOf[id] ?? ""].join("\t")
        ),
      ].join("\n") + "\n",
      "build/2_ids.tsv": skills.map(([id]) => id).join("\n") + "\n",
      "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      "build/1j_lcsh_tree.tsv": "",
      "build/1k_dbpedia_tree.tsv": "",
      // The forklift title of O*NET is the same skill as ESCO's A.
      "build/3d_onet_links.tsv":
        `ref\tlink\ttarget\nonet:9.9\tsame\tesco:${ESCO_A}\nonet:4.A.1.a.1.I01.D01\tchild\tesco:${ESCO_D}\nonet:tool/11111111\trare\t\nesco:${ESCO_A}\ttopic\tonet:2.C.4.a\n`,
      "build/3f_lightcast_links.tsv":
        `ref\tanswer\nlightcast:LC1\tsame onet:4.A.1.a.1.I01.D01\nlightcast:LC2\tchild esco:${ESCO_G}\nlightcast:LC3\tnone\nlightcast:LC4\tsame esco:${ESCO_B}\nlightcast:LC5\trefused\n`,
      // B (sql) has broader concepts A and G, so it takes G, the smaller URI,
      // and A becomes a spine topic. D (review-art) has broader G.
      "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([
        [ESCO_B, ESCO_A, "KnowledgeSkillCompetence"],
        [ESCO_B, ESCO_G, "KnowledgeSkillCompetence"],
        [ESCO_D, ESCO_G, "SkillGroup"],
      ]),
      "build/1m_lc_ids.tsv": "node_id\tskill_id\nm-a\tlc-a\nm-b\tlc-b\n",
      "data/learningcommons/graph.jsonl.gz": await lcExtract([
        lcItem("m-a", "Sketch a bar model of a story"),
        lcItem("m-b", "Draw tape diagrams for word problems"),
        { k: "edge", rel: "hasStandardAlignment", from: "m-a", to: "m-b" },
      ]),
    }, [
      "build/3b_aliases.tsv",
      "build/3b_tagged_deduped.tsv",
      "build/3b_rejected.tsv",
    ]);
    assertEquals(code, 0, stderr);
    assertEquals(
      files["build/3b_rejected.tsv"],
      "ref\treason\nonet:tool/11111111\tonet-rare\nlightcast:LC5\tclaude-refused\n",
    );
    // The alignment pair merges; the unaligned pair with one vector stays
    // apart.
    const pairs = files["build/3b_aliases.tsv"].split("\n").slice(1)
      .filter((l) => l).map((l) => l.split("\t").sort().join("+")).sort();
    assertEquals(pairs, [
      "art-critique+review-art",
      "forklifts-operate+operate-forklifts",
      "lc-a+lc-b",
      "review-art+review-art-2",
    ]);
    const forklift = files["build/3b_tagged_deduped.tsv"].split("\n")
      .map((l) => l.split("\t"))
      .filter(([id]) =>
        id === "operate-forklifts" || id === "forklifts-operate"
      );
    assertEquals(forklift.map((r) => [r[3], r[7]]), [[
      "esco,onet",
      `esco:${ESCO_A},onet:9.9`,
    ]]);
    const ids = files["build/3b_tagged_deduped.tsv"].split("\n").map((l) =>
      l.split("\t")[0]
    );
    assert(ids.includes("review-art") && !ids.includes("review-art-2"), stderr);
    const refsOfRow = (id: string) =>
      files["build/3b_tagged_deduped.tsv"].split("\n").map((l) => l.split("\t"))
        .find((r) => r[0] === id)?.[7];
    assertEquals(
      refsOfRow("review-art"),
      `esco:${ESCO_D},onet:4.A.1.a.1.I01.D01,lightcast:LC1`,
    );
    assert(!ids.includes("gizmos"), "a rare tool keeps its row");
    assert(!ids.includes("biological-toxins"), "a refused skill keeps its row");
    const spine = files["build/3b_tagged_deduped.tsv"].split("\n").slice(1)
      .map((l) => l.split("\t")).filter((r) => r[8] || r[9])
      .map((r) => `${r[0]} [${r[8]}] [${r[9]}]`);
    assertEquals(spine, [
      `${forklift[0][0]} [] [mathematics]`,
      `sql [sql-2] [${forklift[0][0]}]`,
      "review-art [sql-2] []",
      "review-art-3 [sql-2] []",
    ]);
  }),
);

Deno.test(
  "dedupe: an alignment merges at any cosine when its rows name a common grade and the group starts within 2 grades, unless the group would hold two standards of one framework",
  early(async () => {
    // id, title, sources, tags, refs, vector axis
    const rows: [string, string, string, string, string, number][] = [
      // Aligned, cosine 0, one grade: merge.
      ["a-k", "Multiply fractions", "learningcommons", "grade:3", "p1", 0],
      ["a-ny", "Scale by a fraction", "learningcommons", "grade:3", "p2", 1],
      // Aligned, they share grade 6 and start 2 apart: merge.
      ["b-g4", "Ratio tables", "learningcommons", "grade:4,grade:6", "q1", 2],
      ["b-g6", "Unit rates", "learningcommons", "grade:6", "q2", 3],
      // Aligned, no common grade: apart.
      ["c-g1", "Add within 20", "learningcommons", "grade:1", "r1", 4],
      ["c-g2", "Add within 100", "learningcommons", "grade:2", "r2", 5],
      // Aligned, they share grade 6 but start 3 apart: apart.
      ["d-g3", "Area models", "learningcommons", "grade:3,grade:6", "s1", 6],
      ["d-g6", "Surface nets", "learningcommons", "grade:6", "s2", 7],
      // e-3 aligns to two codes of one framework: it takes the first only.
      ["e-1", "Interpret products", "learningcommons", "grade:3", "t1", 8],
      ["e-2", "Interpret quotients", "learningcommons", "grade:3", "t2", 9],
      ["e-3", "Products and quotients", "learningcommons", "grade:3", "t3", 10],
      // Unaligned rows with codes stay apart.
      [
        "f-lc",
        "Fluent addition",
        "learningcommons",
        "grade:2,code:2.OA.B.2",
        "u1",
        11,
      ],
      [
        "g-lc",
        "Odd counts",
        "learningcommons",
        "grade:2,code:2.OA.C.3",
        "u2",
        12,
      ],
      [
        "h-lc",
        "Rectangular grids",
        "learningcommons",
        "grade:2,code:2.OA.C.4",
        "u3",
        14,
      ],
      // i-x aligns to 7.RP.A.2 and its sub-standard 7.RP.A.2.c: it merges
      // with the first, and the second takes that row as parent, as does
      // 2.CE.1c. 5.NF.1b has no row of its parent code, and k-e holds an ESCO
      // concept: neither takes a parent.
      ["i-p", "Ratios", "learningcommons", "grade:7", "v1", 15],
      ["i-c", "Unit rate tables", "learningcommons", "grade:7", "v2", 16],
      ["i-x", "Proportional reasoning", "learningcommons", "grade:7", "v3", 17],
      ["j-p", "Civic duties", "learningcommons", "grade:2", "w1", 18],
      ["j-c", "Voting in class", "learningcommons", "grade:2", "w2", 19],
      ["k-c", "Fraction sums", "learningcommons", "grade:5", "w3", 20],
      ["k-e", "Map reading", "learningcommons", "grade:4", "w4", 21],
      ["k-ep", "Maps", "learningcommons", "grade:4", "w5", 22],
    ];
    const node = (id: string, framework: number, code = "", text = id) => ({
      k: "item",
      id,
      text,
      code,
      type: "Standard",
      grades: ["3"],
      attribution: framework,
    });
    const emb = new Float32Array(rows.length * 768);
    rows.forEach(([, , , , , axis], i) => emb[i * 768 + axis] = 1);
    const { code, stderr, files } = await runIn("dedupe", {
      "build/3_tagged.tsv": [
        "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs",
        ...rows.map(([id, title, sources, tags, ref]) =>
          [
            id,
            title,
            "",
            sources,
            tags,
            "",
            "",
            `learningcommons:${ref}${id === "k-e" ? ",esco:e1" : ""}`,
          ].join("\t")
        ),
      ].join("\n") + "\n",
      "build/2_ids.tsv": rows.map(([id]) => id).join("\n") + "\n",
      "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      "build/1j_lcsh_tree.tsv": "",
      "build/1k_dbpedia_tree.tsv": "",
      "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
      "build/3f_lightcast_links.tsv": "ref\tanswer\n",
      "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([]),
      "build/1m_lc_ids.tsv": [
        "node_id\tskill_id",
        ...rows.filter(([, , , , ref]) => ref).map(([id, , , , ref]) =>
          `${ref}\t${id}`
        ),
      ].join("\n") + "\n",
      "data/learningcommons/graph.jsonl.gz": [
        {
          k: "attributions",
          statements: ["F0", "F1", "Common Core Mathematics standards"],
        },
        ...["p1", "p2", "q1", "q2", "r1", "r2", "s1", "s2", "t3"].map(
          (id) => node(id, 0),
        ),
        node("t1", 1, "3.OA.A.1", "Interpret products of whole numbers."),
        node("t2", 1, "3.OA.A.2", "Interpret whole-number quotients."),
        node("u1", 2, "2.OA.B.2"),
        node("u2", 0, "2.OA.C.3"),
        node("u3", 2, "2.OA.C.4"),
        node("v1", 1, "7.RP.A.2"),
        node("v2", 1, "7.RP.A.2.c"),
        node("v3", 0),
        node("w1", 1, "2.CE.1"),
        node("w2", 1, "2.CE.1c"),
        node("w3", 1, "5.NF.1b"),
        node("w4", 1, "4.G.1a"),
        node("w5", 1, "4.G.1"),
        ...[
          ["p1", "p2"],
          ["q1", "q2"],
          ["r1", "r2"],
          ["s1", "s2"],
          [
            "t3",
            "t1",
          ],
          ["t3", "t2"],
          ["v3", "v1"],
          ["v3", "v2"],
        ].map(([from, to]) => ({
          k: "edge",
          rel: "hasStandardAlignment",
          from,
          to,
        })),
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    }, ["build/3b_aliases.tsv", "build/3b_tagged_deduped.tsv"]);
    assertEquals(code, 0, stderr);
    const pairs = files["build/3b_aliases.tsv"].split("\n").slice(1)
      .filter((l) => l).map((l) => l.split("\t").sort().join("+")).sort();
    assertEquals(pairs, [
      "a-k+a-ny",
      "b-g4+b-g6",
      "e-1+e-3",
      "i-p+i-x",
    ]);
    const parent = Object.fromEntries(
      files["build/3b_tagged_deduped.tsv"].split("\n").slice(1)
        .filter((l) => l).map((l) => l.split("\t")).map((c) => [c[0], c[8]]),
    );
    assertEquals(
      ["i-c", "j-c", "k-c", "k-e"].map((id) => parent[id]),
      ["i-p", "j-p", "", ""],
    );
  }),
);

// A minimal dedupe input: rows of [id, tags, refs], each on its own axis.
const dedupeBuild = async (
  rows: [string, string, string][],
  links: string,
  broader: [string, string, string][],
): Promise<Fixture> => {
  const emb = new Float32Array(rows.length * 768);
  rows.forEach((_, i) => emb[i * 768 + i] = 1);
  return {
    "build/3_tagged.tsv": [
      "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs",
      ...rows.map(([id, tags, refs]) =>
        [id, id, "", refs.split(":")[0], tags, "", "", refs].join("\t")
      ),
    ].join("\n") + "\n",
    "build/2_ids.tsv": rows.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": new Uint8Array(emb.buffer),
    "build/1j_lcsh_tree.tsv": "",
    "build/1k_dbpedia_tree.tsv": "",
    "build/3d_onet_links.tsv": `ref\tlink\ttarget\n${links}`,
    "build/3f_lightcast_links.tsv": "ref\tanswer\n",
    "build/3h_certatlas_links.tsv":
      "ref\ttargets\treason\ncertatlas:e/0\t\tcertatlas-none\n",
    "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv(broader),
    "build/1m_lc_ids.tsv": `node_id\tskill_id\nm\t${rows[0][0]}\n`,
    "data/learningcommons/graph.jsonl.gz": await lcExtract([]),
  };
};

Deno.test(
  "dedupe: two refs of one O*NET row linked same to two ESCO concepts stop the stage",
  early(async () => {
    const { code, stderr } = await runIn(
      "dedupe",
      await dedupeBuild(
        [
          ["keep-records", "", `esco:${ESCO_A}`],
          ["use-spreadsheets", "", `esco:${ESCO_B}`],
          ["record-sales", "onet:task", "onet:100,onet:101"],
        ],
        `onet:100\tsame\tesco:${ESCO_A}\nonet:101\tsame\tesco:${ESCO_B}\n`,
        [],
      ),
      [],
    );
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes(
        `build/3d_onet_links.tsv: expected one ESCO concept per merged group, received onet:101 same esco:${ESCO_B} on row record-sales, whose group already holds esco:${ESCO_A}.`,
      ),
      stderr,
    );
  }),
);

Deno.test(
  "dedupe: a row with two ESCO concepts stops escoParents, and so cannot hang it in a parent cycle",
  early(async () => {
    // Row x holds A and D; A's broader B sits on row y, and B's broader D on
    // row x: parent x → y → x.
    const { code, stderr } = await runIn(
      "dedupe",
      await dedupeBuild(
        [
          ["x", "", `esco:${ESCO_A},esco:${ESCO_D}`],
          ["y", "", `esco:${ESCO_B}`],
        ],
        "",
        [
          [ESCO_A, ESCO_B, "KnowledgeSkillCompetence"],
          [ESCO_B, ESCO_D, "KnowledgeSkillCompetence"],
        ],
      ),
      [],
    );
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes(
        `expected one ESCO concept per row, received esco:${ESCO_A} and esco:${ESCO_D} on row x.`,
      ),
      stderr,
    );
  }),
);

Deno.test("judgeAnswer: a listed option or none; anything else is rejected", () => {
  const c = {
    "same 1": `same esco:${ESCO_A}`,
    "child 1": `child esco:${ESCO_A}`,
    "child A": `child esco:${ESCO_G}`,
  };
  const a = (o: unknown) => judgeAnswer(JSON.stringify(o), c);
  assertEquals(a({ answer: "same 1" }), `same esco:${ESCO_A}`);
  assertEquals(a({ answer: "child A" }), `child esco:${ESCO_G}`);
  assertEquals(a({ answer: "none" }), "none");
  for (
    const bad of [
      { answer: "same 2" },
      { answer: "same A" },
      { answer: "none 1" },
      { answer: "toString" },
      { answer: "same 1", why: "x" },
      { label: "same", candidate: "1" },
    ]
  ) assertEquals(a(bad), "", JSON.stringify(bad));
  assertEquals(judgeAnswer("same 1", c), "");
});

// Stage onet on a bookkeeping clerk: ESCO skills A (keep records), B (use
// spreadsheets), and D (record sales, narrower than A); a DWA, a task linked
// to it, a technology, and a tool that one occupation lists. The cache is
// hand-filled, and SKIP_LLM=1 asks nothing.
const onetBuild = (): Fixture => {
  const rows: [string, string, string, string][] = [
    ["keep-records", "Keep records", "esco:skill/competence", `esco:${ESCO_A}`],
    [
      "use-spreadsheets-software",
      "Use spreadsheets software",
      "esco:skill/competence",
      `esco:${ESCO_B}`,
    ],
    ["record-sales", "Record sales", "esco:skill/competence", `esco:${ESCO_D}`],
    [
      "maintain-records",
      "Maintain financial records",
      "onet:dwa",
      "onet:4.A.3.b.6.I01.D01",
    ],
    // Two tasks of one text: stage list folds them into one row.
    [
      "record-daily-sales",
      "Record daily sales",
      "onet:task,onet:core",
      "onet:100,onet:101",
    ],
    [
      "microsoft-excel",
      "Microsoft Excel",
      "onet:tech",
      "onet:tech/microsoft%20excel",
    ],
    ["gizmos", "Gizmos", "onet:tool,onet:tech", "onet:tool/11111111"],
    ["widgets", "Widgets", "onet:tool", "onet:tool/22222222"],
  ];
  const emb = new Float32Array(rows.length * 768);
  rows.forEach((_, i) => emb[i * 768 + i] = 1);
  const bk = "http://data.europa.eu/esco/occupation/bk";
  const rated = (lines: string) =>
    "O*NET-SOC Code\tElement ID\tElement Name\tScale ID\tData Value\n" + lines;
  return {
    "build/1_skills.tsv": [
      "id\ttitle\tdescription\tsources\ttags\trefs",
      ...rows.map(([id, title, tags, refs]) =>
        [id, title, "", refs.split(":")[0], tags, refs].join("\t")
      ),
      "mathematics\tMathematics\t\tonet\tonet:knowledge\tonet:2.C.4.a",
    ].join("\n") + "\n",
    "build/2_ids.tsv": rows.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": new Uint8Array(emb.buffer),
    // A gone ref's row drops from the cache; a refused row stays.
    "build/3c_onet_map.tsv.gz": [
      `onet:4.A.3.b.6.I01.D01\tchild esco:${ESCO_A}`,
      `onet:100\tsame esco:${ESCO_D}`,
      `onet:tech/microsoft%20excel\tchild esco:${ESCO_B}`,
      "onet:tool/11111111\tnone",
      "onet:tool/22222222\trefused",
      "onet:999\tnone",
    ].join("\n") + "\n",
    "data/onet/Task Statements.txt":
      "O*NET-SOC Code\tTask ID\tTask\tTask Type\n43-3031.00\t100\tRecord daily sales.\tCore\n43-3031.00\t101\tRecord daily sales.\tCore\n",
    "data/onet/Tasks to DWAs.txt":
      "O*NET-SOC Code\tTask ID\tDWA ID\n43-3031.00\t100\t4.A.3.b.6.I01.D01\n",
    "data/onet/Tools Used.txt":
      "O*NET-SOC Code\tExample\tCommodity Code\tCommodity Title\n43-3031.00\tGizmo\t11111111\tGizmos\n43-3031.00\tWidget\t22222222\tWidgets\n",
    "data/onet/Technology Skills.txt":
      "O*NET-SOC Code\tExample\tCommodity Code\tCommodity Title\n43-3031.00\tMicrosoft Excel\t43232110\tSpreadsheet software\n",
    "data/onet/Occupation Data.txt":
      "O*NET-SOC Code\tTitle\tDescription\n43-3031.00\tBookkeeping Clerks\tx\n11-1011.00\tChief Executives\tx\n",
    // Mathematics rates 4 for clerks and 2 for executives: it lifts 1 above
    // its mean. Reading rates 3.5 for both, and lifts 0.
    "data/onet/Knowledge.txt": rated(
      "43-3031.00\t2.C.4.a\tMathematics\tIM\t4.00\n11-1011.00\t2.C.4.a\tMathematics\tIM\t2.00\n43-3031.00\t2.C.1.a\tReading\tIM\t3.50\n11-1011.00\t2.C.1.a\tReading\tIM\t3.50\n",
    ),
    "data/onet/Skills.txt": rated(""),
    "data/onet/Abilities.txt": rated(""),
    "data/esco/onet_crosswalk.tsv.gz":
      `O*NET Id\tESCO or ISCO URI\tType of Match\n43-3031.00\t${bk}\texactMatch\n`,
    "data/esco/occupationSkillRelations_en.csv":
      `occupationUri,relationType,skillUri\n${bk},essential,${ESCO}${ESCO_A}\n${bk},optional,${ESCO}${ESCO_B}\n`,
    "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([
      [ESCO_D, ESCO_A, "KnowledgeSkillCompetence"],
    ]),
  };
};

// The row of tasks 100 and 101 has a cached answer for 100 only: 101 takes
// it, and no prompt goes out.
const onetP = early(async () => {
  const claude = fakeClaude();
  try {
    const out = await runIn(
      "onet",
      onetBuild(),
      ["build/3d_onet_links.tsv", "build/3c_onet_map.tsv.gz"],
      claude.env,
    );
    return { ...out, bodies: claude.bodies };
  } finally {
    await claude.server.shutdown();
  }
});
Deno.test(
  "onet: the cached answers become links, a rare tool, a refused tool, and element topics; a gone ref's answer drops, and a refused one stays; each ref of a row takes the row's one answer, with no prompt",
  async () => {
    const { code, stderr, stdout, files, bodies } = await onetP();
    assertEquals(code, 0, stderr);
    assertEquals(bodies, [], stdout);
    assertEquals(
      files["build/3d_onet_links.tsv"],
      [
        "ref\tlink\ttarget",
        `onet:4.A.3.b.6.I01.D01\tchild\tesco:${ESCO_A}`,
        `onet:100\tsame\tesco:${ESCO_D}`,
        `onet:101\tsame\tesco:${ESCO_D}`,
        `onet:tech/microsoft%20excel\tchild\tesco:${ESCO_B}`,
        "onet:tool/11111111\trare\t",
        "onet:tool/22222222\trefused\t",
        `esco:${ESCO_A}\ttopic\tonet:2.C.4.a`,
        `esco:${ESCO_B}\ttopic\tonet:2.C.4.a`,
        `esco:${ESCO_D}\ttopic\tonet:2.C.4.a`,
      ].join("\n") + "\n",
    );
    assert(!files["build/3c_onet_map.tsv.gz"].includes("onet:999"), stdout);
    assert(
      files["build/3c_onet_map.tsv.gz"].includes(
        "onet:tool/22222222\trefused\n",
      ),
      stdout,
    );
    assert(stdout.includes("task: 1 prompts for 2 refs"), stdout);
  },
);

Deno.test(
  "onet: two refs of one row with two cached answers stop the stage",
  early(async () => {
    const build = onetBuild();
    build["build/3c_onet_map.tsv.gz"] += `onet:101\tchild esco:${ESCO_A}\n`;
    const { code, stderr } = await runIn("onet", build, [], { SKIP_LLM: "1" });
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes(
        `build/3c_onet_map.tsv.gz: expected one answer for the refs of row record-daily-sales, received onet:100 same esco:${ESCO_D}; onet:101 child esco:${ESCO_A}.`,
      ),
      stderr,
    );
  }),
);

Deno.test(
  "onet: under SKIP_LLM=1, a ref with no cached answer stops the stage with the count",
  early(async () => {
    const build = onetBuild();
    build["build/3c_onet_map.tsv.gz"] =
      (build["build/3c_onet_map.tsv.gz"] as string)
        .replace(`onet:100\tsame esco:${ESCO_D}\n`, "");
    const { code, stderr } = await runIn("onet", build, [], { SKIP_LLM: "1" });
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes("received none for 1 (1 task), first task onet:100"),
      stderr,
    );
  }),
);

// Stage lightcast: ESCO skills A (keep records) and B (use spreadsheets
// software), the group isced-f/02 (languages), and the O*NET technology
// Microsoft Excel under B. Lightcast LC3 sits on A's row by name. LC1 and LC2
// share B's axis; LC5 and LC6 are one row.
const lcHash = (title: string) => lightcastHash({ title, description: "" });
const LC2_ROW = new RegExp(`lightcast:LC2\t[0-9a-f]{8} child esco:${ESCO_B}\n`);
const lightcastBuild = async (): Promise<Fixture> => {
  const rows: [string, string, string, string, number][] = [
    [
      "keep-records",
      "Keep records",
      "esco:skill/competence",
      `esco:${ESCO_A},lightcast:LC3`,
      0,
    ],
    [
      "use-spreadsheets-software",
      "Use spreadsheets software",
      "esco:skill/competence",
      `esco:${ESCO_B}`,
      1,
    ],
    ["languages", "Languages", "esco:group", "esco:isced-f/02", 2],
    [
      "microsoft-excel",
      "Microsoft Excel",
      "onet:tech",
      "onet:tech/microsoft%20excel",
      1,
    ],
    [
      "spreadsheets",
      "Spreadsheets",
      "lightcast:Specialized Skill",
      "lightcast:LC1",
      1,
    ],
    [
      "excel-macros",
      "Excel Macros",
      "lightcast:Specialized Skill",
      "lightcast:LC2",
      1,
    ],
    [
      "communication",
      "Communication",
      "lightcast:Common Skill",
      "lightcast:LC5,lightcast:LC6",
      3,
    ],
  ];
  const emb = new Float32Array(rows.length * 768);
  rows.forEach(([, , , , axis], i) => emb[i * 768 + axis] = 1);
  return {
    "build/1_skills.tsv": [
      "id\ttitle\tdescription\tsources\ttags\trefs",
      ...rows.map(([id, title, tags, refs]) =>
        [id, title, "", refs.split(":")[0], tags, refs].join("\t")
      ),
    ].join("\n") + "\n",
    "build/2_ids.tsv": rows.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": new Uint8Array(emb.buffer),
    "build/3d_onet_links.tsv":
      `ref\tlink\ttarget\nonet:tech/microsoft%20excel\tchild\tesco:${ESCO_B}\n`,
    // A gone ref's row drops from the cache.
    "build/3e_lightcast_map.tsv.gz": [
      `lightcast:LC1\t${await lcHash(
        "Spreadsheets",
      )} same onet:tech/microsoft%20excel`,
      `lightcast:LC2\t${await lcHash("Excel Macros")} child esco:${ESCO_B}`,
      `lightcast:LC5\t${await lcHash("Communication")} child esco:isced-f/02`,
      "lightcast:GONE\t00000000 none",
    ].join("\n") + "\n",
    "data/esco/skills_en.csv": `conceptUri,altLabels
http://data.europa.eu/esco/skill/${ESCO_A},
http://data.europa.eu/esco/skill/${ESCO_B},"spreadsheet software
use spreadsheets"
`,
  };
};

Deno.test(
  "lightcast: the cached answers become links, a ref on an ESCO row links same by name, each ref of a row takes the row's one answer, and a gone ref's answer drops",
  early(async () => {
    const { code, stderr, stdout, files } = await runIn(
      "lightcast",
      await lightcastBuild(),
      ["build/3f_lightcast_links.tsv", "build/3e_lightcast_map.tsv.gz"],
      { SKIP_LLM: "1" },
    );
    assertEquals(code, 0, stderr);
    assertEquals(
      files["build/3f_lightcast_links.tsv"],
      [
        "ref\tanswer",
        `lightcast:LC3\tsame esco:${ESCO_A}`,
        "lightcast:LC1\tsame onet:tech/microsoft%20excel",
        `lightcast:LC2\tchild esco:${ESCO_B}`,
        "lightcast:LC5\tchild esco:isced-f/02",
        "lightcast:LC6\tchild esco:isced-f/02",
      ].join("\n") + "\n",
    );
    assert(!files["build/3e_lightcast_map.tsv.gz"].includes("GONE"), stdout);
    assert(
      stdout.includes(
        "[lightcast] 3 prompts for 4 refs, 1271 characters each on average; 1 refs sit on an ESCO row by name",
      ),
      stdout,
    );
  }),
);

// The row whose cached answer carries an old hash asks Claude with ESCO
// skills and their altLabels, the O*NET row under one, and the groups; "same"
// only for the O*NET row, "child" only for a group.
const lightcastAskP = early(async () => {
  const build = await lightcastBuild();
  build["build/3e_lightcast_map.tsv.gz"] =
    (build["build/3e_lightcast_map.tsv.gz"] as string).replace(
      LC2_ROW,
      `lightcast:LC2\t00000000 child esco:${ESCO_B}\n`,
    );
  const claude = fakeClaude();
  try {
    const out = await runIn("lightcast", build, [], claude.env);
    return { ...out, bodies: claude.bodies };
  } finally {
    await claude.server.shutdown();
  }
});
Deno.test("lightcast: a prompt offers ESCO skills, the O*NET rows under them, and skill groups", async () => {
  const { code, stderr, bodies } = await lightcastAskP();
  assert(code !== 0, stderr);
  const reqs = bodies.flatMap((b) =>
    (JSON.parse(b) as {
      requests: {
        params: {
          messages: { content: string }[];
          output_config: {
            effort: string;
            format: { schema: { properties: { answer: { enum: string[] } } } };
          };
        };
      }[];
    }).requests.map((r) => r.params)
  );
  assertEquals(reqs.length, 1, stderr);
  const { messages: _m, output_config: _o, ...rest } = reqs[0];
  assertEquals(rest, { model: "claude-opus-5-5", max_tokens: 4000 });
  assertEquals(reqs[0].output_config.effort, "low");
  assertEquals(
    reqs[0].messages[0].content.split("\n\nSkill (")[1],
    [
      "specialized skill): Excel Macros",
      "",
      "ESCO skills:",
      "1. Use spreadsheets software (also: spreadsheet software; use spreadsheets)",
      "2. Keep records",
      "",
      "O*NET items filed under these ESCO skills:",
      "11. Microsoft Excel (under 1)",
      "",
      "Skill groups:",
      "A. Languages",
    ].join("\n"),
  );
  const options = reqs[0].output_config.format.schema.properties.answer.enum;
  assert(
    ["none", "same 2", "child 2", "same 11", "child A"].every((o) =>
      options.includes(o)
    ) && !options.includes("child 11") && !options.includes("same A"),
    JSON.stringify(options),
  );
});

// The row of LC2 has no cached answer, and Claude refuses its prompt on the
// first ask; `second` is the second ask. The row's first ref is a CSP
// standard, so the answer must key on its Lightcast ref.
const lightcastRefusalP = (second: "end_turn" | "refusal" | "max_tokens") =>
  early(async () => {
    const build = await lightcastBuild();
    build["build/3e_lightcast_map.tsv.gz"] =
      (build["build/3e_lightcast_map.tsv.gz"] as string).replace(LC2_ROW, "");
    build["build/1_skills.tsv"] = (build["build/1_skills.tsv"] as string)
      .replace("\tlightcast:LC2\n", "\tcsp:set1/em1,lightcast:LC2\n");
    const claude = fakeClaude((k) =>
      second === "max_tokens"
        ? { stop_reason: "max_tokens", text: '{"answer":"chi' }
        : k === 1 || second === "refusal"
        ? { stop_reason: "refusal", text: "" }
        : { stop_reason: "end_turn", text: '{"answer":"child 2"}' }
    );
    try {
      const out = await runIn("lightcast", build, [
        "build/3e_lightcast_map.tsv.gz",
        "build/3f_lightcast_links.tsv",
      ], claude.env);
      return { ...out, bodies: claude.bodies };
    } finally {
      await claude.server.shutdown();
    }
  });
const lightcastRefusedOnceP = lightcastRefusalP("end_turn");
const lightcastRefusedTwiceP = lightcastRefusalP("refusal");
const lightcastTruncatedP = lightcastRefusalP("max_tokens");
Deno.test("lightcast: a refused prompt stays open, and the second ask answers it", async () => {
  const { code, stderr, files, bodies } = await lightcastRefusedOnceP();
  assertEquals(code, 0, stderr);
  assertEquals(bodies.length, 2, stderr);
  assert(stderr.includes("refused lightcast:LC2 (ask 1 of 2)"), stderr);
  assert(
    files["build/3e_lightcast_map.tsv.gz"].includes(
      `lightcast:LC2\t${await lcHash("Excel Macros")} child esco:${ESCO_A}\n`,
    ),
    stderr,
  );
});
Deno.test("lightcast: a prompt refused twice caches refused, and its ref links refused", async () => {
  const { code, stderr, files, bodies } = await lightcastRefusedTwiceP();
  assertEquals(code, 0, stderr);
  assertEquals(bodies.length, 2, stderr);
  assert(
    files["build/3e_lightcast_map.tsv.gz"].includes(
      `lightcast:LC2\t${await lcHash("Excel Macros")} refused\n`,
    ),
    stderr,
  );
  assert(
    files["build/3f_lightcast_links.tsv"].includes("lightcast:LC2\trefused\n"),
    stderr,
  );
});

Deno.test("lightcast: a reply cut at max_tokens stops the stage, and its prompt stays uncached", async () => {
  const { code, stderr, files, bodies } = await lightcastTruncatedP();
  assertEquals(code, 1, stderr);
  assertEquals(bodies.length, 1, stderr);
  assert(
    stderr.includes(
      "[lightcast] expected claude-opus-5-5 to end each reply (stop_reason end_turn or refusal), received max_tokens on 1 at max_tokens 4000. First: lightcast:LC2.",
    ),
    stderr,
  );
  assert(
    !files["build/3e_lightcast_map.tsv.gz"].includes("lightcast:LC2"),
    stderr,
  );
});

// A malformed cache row stops the stage: no prune deletes a paid answer it
// cannot read. A Lightcast row with no type tag stops the prompt.
const lightcastBadP = [
  (b: Fixture) => {
    b["build/3e_lightcast_map.tsv.gz"] =
      (b["build/3e_lightcast_map.tsv.gz"] as string).replace(
        LC2_ROW,
        "lightcast:LC2\tsame\n",
      );
  },
  (b: Fixture) => {
    b["build/1_skills.tsv"] = (b["build/1_skills.tsv"] as string).replace(
      "\tlightcast:Specialized Skill\tlightcast:LC2\n",
      "\t\tlightcast:LC2\n",
    );
  },
].map((edit) =>
  early(async () => {
    const build = await lightcastBuild();
    edit(build);
    return runIn("lightcast", build, [], { SKIP_LLM: "1" });
  })
);
Deno.test("lightcast: a malformed cache row, or a row with no Lightcast type tag, stops the stage", async () => {
  const [bad, untyped] = await Promise.all(lightcastBadP.map((p) => p()));
  assertEquals(bad.code, 1, bad.stderr);
  assert(
    bad.stderr.includes(
      'build/3e_lightcast_map.tsv.gz: expected the answer of lightcast:LC2 as the skill text\'s 8-digit hex hash (lightcastHash), a space, and "none", "same" and an ESCO or O*NET ref, or "child" and an ESCO ref, or "refused", received "same". Delete that row, then rerun stage lightcast: it asks again for that ref.',
    ),
    bad.stderr,
  );
  assertEquals(untyped.code, 1, untyped.stderr);
  assert(
    untyped.stderr.includes(
      'build/1_skills.tsv: expected a lightcast:<type> tag on row excel-macros, received "". Run: deno run -A pipeline.ts list',
    ),
    untyped.stderr,
  );
});

// Stage embed pads a short text with its tags, less the tags that say nothing
// about the skill: a Lightcast title with no description pads with itself.
// The cache holds both padded texts, so the run needs no Ollama.
const embedPadP = early(async () => {
  const texts = [
    "Bihari. Skill: Bihari. Bihari.",
    "Count. learningcommons:component grade:K",
  ];
  const cache = new Uint8Array(texts.length * (32 + 768 * 4));
  for (const [k, t] of texts.entries()) {
    const at = k * (32 + 768 * 4);
    cache.set(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)),
      ),
      at,
    );
    cache.set(new Uint8Array(new Float32Array([0, k + 1]).buffer), at + 32);
  }
  return runIn("embed", {
    "build/1_skills.tsv": [
      "id\ttitle\tdescription\tsources\ttags\trefs",
      "bihari\tBihari\t\tlightcast\tlightcast:Specialized Skill,desc:placeholder\tlightcast:KS1",
      "count\tCount\t\tlearningcommons\tlearningcommons:component,grade:K\tlearningcommons:n1",
    ].join("\n") + "\n",
    "build/2_cache.bin": cache,
  }, ["build/2_ids.tsv"]);
});
Deno.test("embed: a short text pads with its tags, and a Lightcast title with no description pads with itself", async () => {
  const { code, stderr, files } = await embedPadP();
  assertEquals(code, 0, stderr);
  assert(stderr.includes("[embed] embedding 2 (0 new)"), stderr);
  assertEquals(files["build/2_ids.tsv"], "bihari\ncount\n");
});

// Stage downward: four ESCO skills, a group, the O*NET elements Mathematics
// and Chemistry, a Lightcast row under one skill, and Learning Commons
// standards in four frameworks: math, ELA, science, and health. Health is no
// known subject: Count objects and Recite a prayer leave the pool, and
// Addition has no ref. The nearest standard with a subject to Mathematics is
// Multiply fractions, so Mathematics bridges to math; Chemistry's is Balance
// equations, so it bridges to science. Calculate dosages has Mathematics as a
// topic, and Keep records inherits it through its parent. The cached answer
// of Calculate dosages carries an old hash, the one of Keep records the hash
// of prompt version 1, and the one of Tolerate stress names a gone standard,
// so the three ask again; Claude refuses Tolerate stress twice. Play with
// blocks is pre-K only and Note keeping has an ESCO concept: no candidates.
// Vectors: [axis, weight] pairs; axis 0 is mathematics, axis 1 is medicine,
// axis 20 is chemistry.
const ESCO_N = "00000000-0000-0000-0000-000000000010";
// tokenSig drops one-digit words, so the fillers differ by a word.
const FILLERS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
type DownwardRow = [string, string, string, string, string, string, [
  number,
  number,
][]];
// The frameworks of the Learning Commons standards, by attribution index.
const DOWNWARD_FRAMEWORKS = [
  "Utah Mathematics standards provided by USBE.",
  "Utah English Language Arts standards provided by USBE.",
  "Utah Science standards provided by USBE.",
  "Utah Health standards provided by USBE.",
];
// A Learning Commons standard: id, title, grade tags, node id, framework.
const lcStd = (
  id: string,
  title: string,
  grades: string,
  node: string,
  vector: [number, number][],
  desc = "",
): DownwardRow => [
  id,
  title,
  desc,
  `learningcommons:standard,${grades}`,
  `learningcommons:${node}`,
  "\t",
  vector,
];
const downwardFramework: Record<string, number> = {};
const downwardRows: DownwardRow[] = [
  // id, title, description, tags, refs, parent and spine topics, vector
  [
    "calculate-dosages",
    "Calculate dosages",
    "Work out drug doses.",
    "esco:skill/competence",
    `esco:${ESCO_A}`,
    "\tmathematics",
    [[1, 1], [0, 0.3]],
  ],
  [
    "keep-records",
    "Keep records",
    "",
    "esco:skill/competence",
    `esco:${ESCO_B}`,
    "calculate-dosages\t",
    [[3, 1], [1, 0.1]],
  ],
  [
    "lift-heavy-loads",
    "Lift heavy loads",
    "",
    "esco:skill/competence",
    `esco:${ESCO_H}`,
    "\t",
    [[4, 1], [1, 0.1]],
  ],
  [
    "tolerate-stress",
    "Tolerate stress",
    "",
    "esco:skill/competence",
    `esco:${ESCO_D}`,
    "\t",
    [[5, 1], [1, 0.1]],
  ],
  ["nursing", "Nursing", "", "esco:group", `esco:${ESCO_G}`, "\t", [[6, 1]]],
  ["mathematics", "Mathematics", "", "onet:knowledge", "onet:2.C.4.a", "\t", [[
    0,
    1,
  ]]],
  ["chemistry", "Chemistry", "", "onet:knowledge", "onet:2.C.4.d", "\t", [[
    20,
    1,
  ]]],
  [
    "dose-app",
    "Dose app",
    "",
    "lightcast:Specialized Skill",
    "lightcast:L1",
    "calculate-dosages\t",
    [[0, 1]],
  ],
  lcStd("multiply-fractions", "Multiply fractions", "grade:05", "m1", [[0, 1]]),
  lcStd(
    "use-ratios",
    "Use ratios",
    "grade:06",
    "n1",
    [[0, 1], [1, 0.5]],
    "Compare two quantities.",
  ),
  // A math standard that restates the skill: first by the skill's embedding,
  // third by the sum of the skill's and the element's.
  lcStd("compute-doses", "Compute medicine doses", "grade:07", "m3", [
    [0, 0.2],
    [1, 1],
  ]),
  lcStd("count-objects", "Count objects", "grade:K", "k1", [[0, 0.5], [1, 1]]),
  lcStd("pay-with-coins", "Pay with coins", "grade:03", "c1", [[1, 1]]),
  lcStd("write-an-essay", "Write an essay", "grade:09,grade:10", "e1", [[
    0,
    0.6,
  ], [1, 0.5]]),
  // The statement of Multiply fractions in another state's set, worded with
  // a stopword: one candidate with it.
  lcStd("multiply-the-fractions", "Multiply the fractions", "grade:05", "m2", [[
    0,
    1,
  ], [2, 0.3]]),
  // Six ELA fillers: the first five fill the 10 slots.
  ...Array.from(
    { length: 6 },
    (_, n): DownwardRow =>
      lcStd(
        `filler-${n + 1}`,
        `Filler ${FILLERS[n]}`,
        "grade:07",
        `f${n + 1}`,
        [[1, 1], [10 + n, 0.1 * (n + 1)]],
      ),
  ),
  lcStd("play-with-blocks", "Play with blocks", "grade:PK", "p1", [[0, 1], [
    1,
    0.5,
  ]]),
  [
    "note-keeping",
    "Note keeping",
    "",
    "esco:knowledge,grade:05",
    `esco:${ESCO_N}`,
    "\t",
    [[8, 1], [1, 0.1]],
  ],
  lcStd("recite-a-prayer", "Recite a prayer", "grade:03", "r1", [[1, 1], [
    5,
    0.05,
  ]]),
  ["addition", "Addition", "", "foundation,grade:K", "", "\t", [[0, 1], [
    1,
    0.3,
  ]]],
  lcStd("balance-equations", "Balance equations", "grade:10", "q1", [[20, 1]]),
];
Object.assign(downwardFramework, {
  m1: 0,
  n1: 0,
  m3: 0,
  c1: 0,
  m2: 0,
  p1: 0,
  q1: 2,
  k1: 3,
  r1: 3,
  e1: 1,
  f1: 1,
  f2: 1,
  f3: 1,
  f4: 1,
  f5: 1,
  f6: 1,
});
const downwardHashOf = (id: string, elements: string[]) => {
  const r = downwardRows.find((x) => x[0] === id)!;
  return downwardHash({ title: r[1], description: r[2], elements });
};
const downwardBuild = async (): Promise<Fixture> => {
  const emb = new Float32Array(downwardRows.length * 768);
  downwardRows.forEach(([, , , , , , v], i) => {
    for (const [axis, w] of v) emb[i * 768 + axis] = w;
  });
  // The hash of prompt version 1: the skill text without DOWNWARD_VERSION.
  const v1 = Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          JSON.stringify(["Keep records", "", ["Mathematics"]]),
        ),
      ),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("").slice(0, 8);
  return {
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      ...downwardRows.map(([id, title, desc, tags, refs, spine]) =>
        [id, title, desc, "foundation", tags, "", "", refs, spine].join("\t")
      ),
    ].join("\n") + "\n",
    "build/2_ids.tsv": downwardRows.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": new Uint8Array(emb.buffer),
    "data/learningcommons/graph.jsonl.gz": await lcExtractOf(
      DOWNWARD_FRAMEWORKS,
      downwardRows.filter((r) => r[4].startsWith("learningcommons:")).map(
        (r) => {
          const node = r[4].slice("learningcommons:".length);
          return {
            ...lcItem(node, r[1]),
            attribution: downwardFramework[node],
          };
        },
      ),
    ),
    "build/3i_downward_map.tsv.gz": [
      `esco:${ESCO_A}\t00000000 tag learningcommons:m1`,
      `esco:${ESCO_B}\t${v1} tag learningcommons:m1`,
      `esco:${ESCO_H}\t${await downwardHashOf("lift-heavy-loads", [])} none`,
      `esco:${ESCO_D}\t${await downwardHashOf(
        "tolerate-stress",
        [],
      )} tag learningcommons:gone`,
      `esco:${ESCO_N}\t${await downwardHashOf("note-keeping", [])} none`,
    ].join("\n") + "\n",
  };
};
const downwardP = early(async () => {
  const claude = fakeClaude((_, prompt) =>
    prompt.includes("Skill: Tolerate stress")
      ? { stop_reason: "refusal", text: "" }
      : { stop_reason: "end_turn", text: '{"tag1":"2","tag2":"1","tag3":"-"}' }
  );
  try {
    const out = await runIn(
      "downward",
      await downwardBuild(),
      ["build/3i_downward_map.tsv.gz", "build/3j_downward_links.tsv"],
      claude.env,
    );
    return { ...out, bodies: claude.bodies };
  } finally {
    await claude.server.shutdown();
  }
});
// Under SKIP_LLM=1 the three skills with no fresh answer link to nothing.
const downwardSkipP = early(async () =>
  runIn("downward", await downwardBuild(), ["build/3j_downward_links.tsv"], {
    SKIP_LLM: "1",
  })
);
Deno.test("downward: a standard with no known subject or no ref leaves the pool; an O*NET element bridges to an academic subject of its nearest standards; tier 1 queries with the skill plus the element, tier 2 with the skill, one candidate per statement, in 10 full slots; a new prompt version, a changed skill, or a gone standard asks again, unless SKIP_LLM=1; links name the picked rows, and whether one sits in a bridged subject", async () => {
  const { code, stderr, stdout, bodies, files } = await downwardP();
  assertEquals(code, 0, stderr);
  for (
    const line of [
      "[downward] pool: 13 of 16 school standards; out: 2 with no known subject, 1 with no ref",
      "[downward] bridge: Mathematics → math (1 of 1)",
      "[downward] bridge: Chemistry → science (1 of 1)",
    ]
  ) assert(stdout.includes(line), `${line}\n${stdout}`);
  const reqs = bodies.flatMap((b) =>
    (JSON.parse(b) as {
      requests: {
        params: {
          model: string;
          thinking: { type: string };
          messages: { content: string }[];
          output_config: {
            format: {
              schema: { properties: Record<string, { enum: string[] }> };
            };
          };
        };
      }[];
    }).requests.map((r) => r.params)
  );
  assert(
    reqs.every((r) =>
      r.model === "claude-haiku-5-5" && r.thinking.type === "disabled"
    ),
    JSON.stringify(reqs[0]),
  );
  const prompt = (skill: string) =>
    reqs.filter((r) => r.messages[0].content.includes(`Skill: ${skill}\n`)).map(
      (r) => r.messages[0].content.split("\n\nSkill: ")[1],
    );
  // Tier 1 by the sum of the skill and Mathematics: Use ratios, Multiply
  // fractions (Multiply the fractions is its statement), then the sibling
  // Compute medicine doses, which the skill alone ranks first.
  assertEquals(prompt("Calculate dosages"), [
    [
      "Calculate dosages",
      "Description: Work out drug doses.",
      "O*NET areas: Mathematics",
      "",
      "Candidates:",
      "1. Use ratios (grade 6) — Compare two quantities.",
      "2. Multiply fractions (grade 5)",
      "3. Compute medicine doses (grade 7)",
      "4. Pay with coins (grade 3)",
      ...Array.from(
        { length: 5 },
        (_, n) => `${n + 5}. Filler ${FILLERS[n]} (grade 7)`,
      ),
      "10. Write an essay (grades 9–10)",
    ].join("\n"),
  ]);
  // Asked again under the new prompt version.
  assertEquals(prompt("Keep records").length, 1, stderr);
  const props = reqs[0].output_config.format.schema.properties;
  assertEquals(Object.keys(props), ["tag1", "tag2", "tag3"]);
  assertEquals(props.tag1.enum.slice(0, 2), ["none", "1"]);
  // Asked: Calculate dosages and Keep records once, and Tolerate stress on
  // both rounds.
  assertEquals(reqs.length, 4, stderr);
  const map = files["build/3i_downward_map.tsv.gz"];
  for (
    const line of [
      `esco:${ESCO_A}\t${await downwardHashOf("calculate-dosages", [
        "Mathematics",
      ])} tag learningcommons:m1 learningcommons:n1\n`,
      `esco:${ESCO_B}\t${await downwardHashOf("keep-records", [
        "Mathematics",
      ])} tag learningcommons:n1 learningcommons:m1\n`,
      `esco:${ESCO_D}\t${await downwardHashOf(
        "tolerate-stress",
        [],
      )} refused\n`,
      `esco:${ESCO_H}\t${await downwardHashOf("lift-heavy-loads", [])} none\n`,
    ]
  ) assert(map.includes(line), `${line}\n${map}`);
  assertEquals(
    files["build/3j_downward_links.tsv"],
    [
      "id\tstandards\treason\tsubject",
      "calculate-dosages\tmultiply-fractions,use-ratios\t\tin",
      "keep-records\tuse-ratios,multiply-fractions\t\tin",
      "lift-heavy-loads\t\tdownward-none\t",
      "tolerate-stress\t\tclaude-refused\t",
      "note-keeping\t\tdownward-none\t",
    ].join("\n") + "\n",
  );
  const skip = await downwardSkipP();
  assertEquals(skip.code, 0, skip.stderr);
  assertEquals(
    skip.files["build/3j_downward_links.tsv"],
    [
      "id\tstandards\treason\tsubject",
      "calculate-dosages\t\tunasked\t",
      "keep-records\t\tunasked\t",
      "lift-heavy-loads\t\tdownward-none\t",
      "tolerate-stress\t\tunasked\t",
      "note-keeping\t\tdownward-none\t",
    ].join("\n") + "\n",
  );
  assert(
    skip.stdout.includes(
      "3 of 5 skills have no fresh answer and link to nothing (unasked)",
    ),
    skip.stdout,
  );
});

Deno.test("pickAnswer: one to three listed picks, or none alone; anything else is rejected", () => {
  const c = { "1": `esco:${ESCO_A}`, "2": "onet:9.9" };
  const a = (o: unknown) => pickAnswer(JSON.stringify(o), c);
  assertEquals(
    a({ tag1: "2", tag2: "1", tag3: "-" }),
    `tag onet:9.9 esco:${ESCO_A}`,
  );
  assertEquals(a({ tag1: "1", tag2: "-", tag3: "1" }), `tag esco:${ESCO_A}`);
  assertEquals(a({ tag1: "none", tag2: "-", tag3: "-" }), "none");
  for (
    const bad of [
      { tag1: "none", tag2: "1", tag3: "-" },
      { tag1: "3", tag2: "-", tag3: "-" },
      { tag1: "1", tag2: "-" },
      { tag1: "1", tag2: "-", tag3: "-", tag4: "2" },
      { tag1: 1, tag2: "-", tag3: "-" },
    ]
  ) assertEquals(a(bad), "", JSON.stringify(bad));
  assertEquals(pickAnswer("not json", c), "");
});

// A tiny difficulty input. Embeddings are orthogonal, so each anchor keeps its
// own value and an unanchored skill gets the default raw 10.
const difficultyBuild = (): Fixture => {
  const skills: [string, string, string][] = [
    ["grade-low", "Grade low", "grade:1"],
    ["grade-high", "Grade high", "grade:12"],
    ["khan-low", "Khan low", ""],
    ["khan-high", "Khan high", ""],
    ["do-the-budget", "Do the budget.", ""],
    ["review-art-or-design-materials", "Review art or design materials.", ""],
    ["pre", "Pre", ""],
    ["dep", "Dep", ""],
    ["a", "A", ""],
    ["b", "B", ""],
    ["c", "C", ""],
    ...Array.from(
      { length: 22 },
      (_, i): [string, string, string] => [`chain-${i}`, `Chain ${i}`, ""],
    ),
  ];
  const emb = new Float32Array(skills.length * 768);
  skills.forEach((_, i) => emb[i * 768 + i] = 1);
  return {
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      ...skills.map(([id, title, tags]) =>
        [id, title, "", "foundation", tags, "", "", "", "", ""].join("\t")
      ),
    ].join("\n") + "\n",
    "build/2_ids.tsv": skills.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": new Uint8Array(emb.buffer),
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\n",
    "build/1e_seed_edges.tsv":
      "src_id\tdst_id\tsource\tconfidence\tholdout\tfallback\npre\tdep\tkhan\t1.00\t0\t0\n",
    "data/khanacademy/khandata.tsv":
      "Code\tData Name\tPrereq(s)\tH-Position\tV-Position\tDisplay Name\tLink to Practice problem\n" +
      "1\tkhan-low\troot\t0\t0\tKhan low\t\n2\tkhan-high\t1\t0\t10\tKhan high\t\n",
  };
};

const withSeeds = (pairs: string[][]): Fixture => ({
  ...difficultyBuild(),
  "build/1e_seed_edges.tsv": seedHeader +
    pairs.map(([a, b]) => `${a}\t${b}\tkhan\t1.00\t0\t0\n`).join(""),
});

Deno.test(
  "difficulty: only grades anchor, not Khan map positions; a workplace skill takes the raw score of the anchor it sits by; a seed cycle is counted",
  early(async () => {
    // do-the-budget, an O*NET task, shares grade-low's vector.
    const build = withSeeds([["a", "b"], ["b", "a"], ["pre", "dep"]]);
    const emb = new Float32Array(
      (build["build/2_embeddings.bin"] as Uint8Array).slice().buffer,
    );
    const budget = 4;
    emb.fill(0, budget * 768, (budget + 1) * 768);
    emb[budget * 768] = 1;
    build["build/2_embeddings.bin"] = new Uint8Array(emb.buffer);
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_difficulty.tsv",
      "build/4_stats.json",
    ]);
    assertEquals(code, 0, stderr);
    const stats = JSON.parse(files["build/4_stats.json"]);
    assertEquals(stats.anchors, { grade: 2, total: 2 });
    assertEquals([stats.seed_pairs, stats.seed_cycle_pairs], [3, 2]);
    const rows = files["build/4_difficulty.tsv"].split("\n");
    assertEquals(rows[0], "id\tdifficulty_raw");
    const raw = new Map(
      rows.slice(1).filter((l) => l).map((l) => l.split("\t")).map((
        [id, r],
      ) => [id, Number(r)]),
    );
    assertEquals(raw.get("do-the-budget"), raw.get("grade-low"));
    // Khan's V-Position follows its prereq order, which status holds out.
    assertEquals(raw.get("khan-low"), raw.get("khan-high"));
    assert(raw.get("grade-low")! < raw.get("grade-high")!);
  }),
);

// Stage list over a temp data dir whose OpenSALT folder holds only `items`.
// Stage list over a temp data dir whose `name` folder holds only `files`.
const listWithData = async (
  name: string,
  files: Record<string, Uint8Array>,
) => {
  const dir = listDir(name);
  for (const [f, bytes] of Object.entries(files)) {
    Deno.writeFileSync(`${dir}/data/${name}/${f}`, bytes);
  }
  const out = await run(["list"], dir, LIST_BOUND_MS);
  Deno.removeSync(dir, { recursive: true });
  return {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
  };
};

Deno.test(
  "list: a null Learning Commons line or a comma in a tag stops the stage with the file and line",
  early(async () => {
    const [nul, comma] = await Promise.all([
      listWithData("learningcommons", {
        "graph.jsonl.gz": await gzip(
          '{"k":"attributions","statements":["x"]}\nnull\n',
        ),
      }),
      listWithData("learningcommons", {
        "graph.jsonl.gz": await lcExtract([
          lcItem("n1", "Add fractions with like denominators", "3.NF.A,1"),
        ]),
      }),
    ]);
    assert(nul.code !== 0, "null line: exit 0");
    assert(
      nul.stderr.includes("graph.jsonl.gz:2: expected a JSON object") &&
        !nul.stderr.includes("Cannot read properties"),
      nul.stderr,
    );
    assert(comma.code !== 0, "comma tag: exit 0");
    assert(
      comma.stderr.includes(
        'expected tags without a comma, received "code:3.NF.A,1"',
      ),
      comma.stderr,
    );
  }),
);

Deno.test(
  "trees: a dump with no slugs stops the stage",
  early(async () => {
    const dir = Deno.makeTempDirSync();
    Deno.mkdirSync(`${dir}/data/lcsh`, { recursive: true });
    Deno.mkdirSync(`${dir}/build`);
    Deno.writeFileSync(
      `${dir}/data/lcsh/subjects.skosrdf.nt.gz`,
      await gzip(
        '<http://id.loc.gov/authorities/subjects/sh1> <http://www.w3.org/2004/02/skos/core#prefLabel> "Algebra"@en .\n' +
          "<http://id.loc.gov/authorities/subjects/sh1> <http://www.w3.org/2004/02/skos/core#broader> <http://id.loc.gov/authorities/subjects/sh2> .\n",
      ),
    );
    const out = await run(["trees"], dir, 10_000);
    Deno.removeSync(dir, { recursive: true });
    const stderr = new TextDecoder().decode(out.stderr);
    const expected =
      "gunzip -c data/lcsh/subjects.skosrdf.nt.gz: expected at least 1 slug with an ancestor, received 0";
    assert(out.code !== 0 && stderr.includes(expected), stderr);
  }),
);

// Read while stage list runs: skills_en.csv repeats 21 concepts, so count each
// URI once. The skill pillar is a DAG of known concepts, and each file that
// names a concept gives its preferredLabel.
const [escoConcepts, escoBreaks] = (() => {
  const csv = (f: string) => readCsv(`data/esco/${f}.csv`);
  const label = new Map<string, string>();
  const bad: string[] = [];
  const byUri = (rows: string[][], what: string) => {
    const [u, l] = ["conceptUri", "preferredLabel"].map((c) =>
      col(rows, c, what)
    );
    const m = new Map<string, string>();
    for (const r of rows.slice(1)) {
      if (m.has(r[u]) && m.get(r[u]) !== r[l]) {
        bad.push(`${what}: ${r[u]} has two labels`);
      }
      m.set(r[u], r[l]);
    }
    return m;
  };
  const skills = byUri(csv("skills_en"), "skills_en");
  const groupRows = csv("skillGroups_en");
  const groups = byUri(groupRows, "skillGroups_en");
  for (const m of [skills, groups]) for (const [u, l] of m) label.set(u, l);
  const up = new Map<string, string[]>();
  const broader = csv("broaderRelationsSkillPillar_en");
  const [cu, cl, bu, bl] = [
    "conceptUri",
    "conceptLabel",
    "broaderUri",
    "broaderLabel",
  ]
    .map((c) => col(broader, c, "broaderRelationsSkillPillar_en"));
  for (const r of broader.slice(1)) {
    if (r[cu] === r[bu]) bad.push(`broader: ${r[cu]} under itself`);
    if (label.get(r[cu]) !== r[cl] || label.get(r[bu]) !== r[bl]) {
      bad.push(
        `broader: ${r[cl]} -> ${r[bl]} names an unknown or relabelled concept`,
      );
    }
    up.set(r[cu], [...up.get(r[cu]) ?? [], r[bu]]);
  }
  for (const c of stronglyConnected(up)) {
    bad.push(`broader: a cycle through ${c.map((u) => label.get(u))}`);
  }
  for (const [u, l] of skills) {
    if (!up.has(u)) bad.push(`skills_en: ${l} has no broader concept`);
  }
  const code = new Map(
    groupRows.slice(1).map((r) => [
      r[col(groupRows, "conceptUri", "")],
      r[col(groupRows, "code", "")],
    ]),
  );
  const hier = parseCsv(
    Deno.readTextFileSync("data/esco/skillsHierarchy_en.csv"),
    { fieldsPerRecord: -1 },
  );
  for (const r of hier.slice(1)) {
    let prev = "";
    for (const n of [0, 1, 2, 3]) {
      const at = (c: string) => r[hier[0].indexOf(`Level ${n} ${c}`)];
      const u = at("URI");
      if (!u) continue;
      if (
        groups.get(u) !== at("preferred term") || code.get(u) !== at("code")
      ) {
        bad.push(
          `skillsHierarchy: ${
            at("preferred term")
          } disagrees with skillGroups_en`,
        );
      }
      if (prev && !up.get(u)?.includes(prev)) {
        bad.push(
          `skillsHierarchy: ${
            at("preferred term")
          } has no broader link to its level ${n - 1}`,
        );
      }
      prev = u;
    }
  }
  const occupations = byUri(csv("occupations_en"), "occupations_en");
  const onetCodes = new Set(
    readTsv("data/onet/Occupation Data.txt").slice(1).map((r) => r[0]),
  );
  for (const [uri, codes] of readCrosswalk()) {
    if (!occupations.has(uri)) bad.push(`crosswalk: ${uri} is no occupation`);
    for (const c of codes) {
      if (!onetCodes.has(c)) bad.push(`crosswalk: ${c} is no O*NET code`);
    }
  }
  return [label.size, bad];
})();
Deno.test("ESCO: the skill pillar is a DAG of known concepts, each skill has a broader concept, every file agrees on labels, and the O*NET crosswalk names known occupations", () => {
  assertEquals(escoBreaks.slice(0, 5), [], `${escoBreaks.length} breaks`);
});
// Read while stage list runs: the O*NET files that no stage list reader
// checks come from the release of the rest.
const onetBreaks = (() => {
  const T = (f: string) => readTsv(`data/onet/${f}.txt`);
  const bad: string[] = [];
  const release = readText("data/onet/Read Me.txt").match(
    /O\*NET (\d+\.\d+) Database/g,
  );
  if (new Set(release).size !== 1) bad.push(`Read Me releases ${release}`);
  const occ = new Set(T("Occupation Data").slice(1).map((r) => r[0]));
  const taskOcc = new Map(
    T("Task Statements").slice(1).map((r) => [r[1], r[0]]),
  );
  const dwas = new Set(T("DWA Reference").slice(1).map((r) => r[2]));
  for (const [code, task, dwa] of T("Tasks to DWAs").slice(1)) {
    if (!occ.has(code) || taskOcc.get(task) !== code || !dwas.has(dwa)) {
      bad.push(`Tasks to DWAs ${code} ${task} ${dwa}`);
    }
  }
  const unspsc = new Map(
    T("UNSPSC Reference").slice(1).map((r) => [r[0], r[1]]),
  );
  for (const f of ["Tools Used", "Technology Skills"]) {
    for (const [, , code, title] of T(f).slice(1)) {
      if (unspsc.get(code) !== title) bad.push(`${f} ${code} ${title}`);
    }
  }
  return bad;
})();
Deno.test("O*NET: Tasks to DWAs, UNSPSC titles, and the Read Me agree with one release", () => {
  assertEquals(onetBreaks.slice(0, 5), [], `${onetBreaks.length} breaks`);
});
const list = await listP;
if (!list.success) {
  throw new Error(
    `pipeline.ts list exited ${list.code} after ${
      ((performance.now() - t0) / 1000).toFixed(1)
    } s (bound ${LIST_BOUND_MS / 1000} s):\n${
      new TextDecoder().decode(list.stderr).slice(-2000)
    }`,
  );
}
const [header, ...rows] = Deno.readTextFileSync(`${LIST}/build/1_skills.tsv`)
  .split(
    "\n",
  )
  .filter((l) => l.length).map((l) => l.split("\t"));

Deno.test("expertScores: precision counts annotated edges only, recall follows the closure", () => {
  const graph = new Map([
    ["a", []],
    ["b", ["a"]],
    ["c", ["b"]],
    ["z", ["a"]],
    ["q", ["b"]], // an edge with no annotation
  ]);
  const pair = (pre: string, dep: string, positive: boolean) => ({
    pre,
    dep,
    positive,
  });
  const r = expertScores(graph, [
    pair("a", "b", false), // a repeat: the positive one wins
    pair("a", "b", true), // edge, hit
    pair("a", "c", true), // two edges apart: recall only
    pair("b", "c", true), // edge, hit
    pair("a", "z", false), // edge, miss
    pair("c", "a", true), // reversed: recall miss
    pair("a", "a", true), // self pair: skipped
  ]);
  assertEquals(r, { positives: 4, predicted: 3, hits: 2, recovered: 3 });
});

Deno.test(
  "status: expert pairs the graph misses score 0 on precision and recall",
  early(async () => {
    const build = {
      ...goodBuild(),
      ...lbFixture(["2,1,1", "3,2,1", "3,1,1", "1,2,0"]),
      // Reversed: Exercise_B is the dependent here, so no edge matches.
      ...junyiFixture([
        "counting,addition_1,7",
        "addition_1,calculus,6",
        "counting,multiplication,8",
        "addition_1,counting,2",
      ]),
    };
    const { code, score } = await runIn("status", build);
    assertEquals(code, 1);
    for (
      const name of [
        "Expert prereq edges have precision above the floor.",
        "Expert prereq pairs have recall above the floor.",
        "Junyi crowd prereq edges have precision above the floor.",
        "Junyi crowd prereq pairs have recall above the floor.",
      ]
    ) assertEquals(score(name), 0, name);
    assertEquals(
      score("Enough expert prereq pairs resolve to skills to grade them."),
      1,
    );
  }),
);

// The cached embedding of "counting objects" points along counting's, so the
// fallback matches it without Ollama.
Deno.test(
  "status: an expert label resolves by embedding, and stdout stays one JSON object",
  early(async () => {
    const vec = new Float32Array(768);
    vec[0] = 1;
    const rec = new Uint8Array(32 + 768 * 4);
    rec.set(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode("counting objects"),
        ),
      ),
    );
    rec.set(new Uint8Array(vec.buffer), 32);
    const rec2 = rec.slice();
    rec2.set(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode("addition objects"),
        ),
      ),
    );
    const build = {
      ...goodBuild(),
      // Without the fallback, 1 positive resolves, under EXPERT_MIN_POSITIVES.
      ...junyiFixture([
        "addition_1,counting_objects,7",
        "multiplication,counting_objects,7",
        "calculus,addition_1,7",
        // Its nearest skill, counting (all fixture vectors are one), shares no
        // token, so it drops though addition shares one.
        "calculus,addition_objects,3",
      ]),
      "build/2_cache.bin": new Uint8Array([...rec, ...rec2]),
    };
    const { score, stderr, stdout } = await runIn("status", build);
    assert(stderr.includes("fallback matched 1/2 "), stderr);
    const report: Record<string, { "0": number }> = JSON.parse(stdout);
    assertEquals(
      Object.keys(report).filter((n) => report[n]["0"] < 1),
      [],
      stderr,
    );
    assertEquals(
      score("Enough junyi crowd prereq pairs resolve to skills to grade them."),
      1,
    );
  }),
);

Deno.test(
  "status: a missing LectureBank clone or Junyi file scores 0 and names the fix",
  early(async () => {
    const build = goodBuild();
    for (const k of Object.keys({ ...lbFixture(), ...junyiFixture() })) {
      delete build[k];
    }
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1);
    for (const who of ["expert", "junyi crowd"]) {
      assertEquals(
        score(`Enough ${who} prereq pairs resolve to skills to grade them.`),
        0,
        who,
      );
    }
    assert(stderr.includes("Run: deno run -A data/download.ts"), stderr);
    assert(stderr.includes("open dataset 1198"), stderr);
  }),
);

Deno.test("resumableClaude: a cached target sends nothing; an uncached one needs the key", async () => {
  const { resumableClaude } = await import("./lib.ts");
  const dir = Deno.makeTempDirSync();
  const cache = `${dir}/c.tsv`;
  Deno.writeTextFileSync(cache, "a\tanswer\n");
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  Deno.env.delete("ANTHROPIC_API_KEY");
  try {
    await resumableClaude("t", cache, [{ id: "a" }], (t) => t.id);
    assertEquals(Deno.readTextFileSync(cache), "a\tanswer\n");
    // A cached row is cleaned again: a refusal drops, a self-correction keeps
    // its revision.
    const old = `${dir}/old.tsv`;
    Deno.writeTextFileSync(
      old,
      "a\tanswer\nb\tI can’t help with that.\nc\tA long draft. Wait, that's over 100 characters. Revised: A short answer.\n",
    );
    await resumableClaude("t", old, [{ id: "a" }, { id: "c" }], (t) => t.id);
    assertEquals(
      Deno.readTextFileSync(old),
      "a\tanswer\nc\tA short answer.\n",
    );
    // A gzip cache keeps its rows across two appends.
    const { appendRows, loadTsvCache } = await import("./lib.ts");
    appendRows(`${cache}.gz`, "a\tanswer\n");
    appendRows(`${cache}.gz`, "b\tother\n");
    assertEquals([...loadTsvCache(`${cache}.gz`)], [["a", "answer"], [
      "b",
      "other",
    ]]);
    await resumableClaude("t", `${cache}.gz`, [{ id: "b" }], (t) => t.id);
    // A torn gzip names its path and the fix.
    Deno.writeTextFileSync(`${cache}.gz`, "a\tanswer\n");
    const torn = await resumableClaude("t", `${cache}.gz`, [{ id: "b" }], (
      t,
    ) => t.id).then(() => undefined, (e: Error) => e.message);
    assert(
      torn?.includes("c.tsv.gz: expected a gzip file, received 9 bytes"),
      torn,
    );
    const err = await resumableClaude("t", cache, [{ id: "a" }, { id: "b" }], (
      t,
    ) => t.id).then(() => undefined, (e: Error) => e.message);
    assert(err?.includes("expected ANTHROPIC_API_KEY"), err);
  } finally {
    if (key) Deno.env.set("ANTHROPIC_API_KEY", key);
  }
});

Deno.test("resolveConcept: a plural or -ing form finds its skill, a fold two skills share finds none, a hierarchy row yields, and a merged name finds its row", () => {
  const idx = skillIndex(
    [
      { id: "hidden-markov-model", title: "Hidden Markov Model", tags: "" },
      { id: "order-fractions", title: "Order fractions", tags: "" },
      { id: "paint", title: "Paint", tags: "" },
      { id: "painting", title: "Painting", tags: "" },
      // One title on an O*NET element, an ESCO concept, and an ESCO group.
      { id: "physics-2", title: "Physics", tags: "onet:knowledge" },
      { id: "physics", title: "Physics", tags: "esco:knowledge" },
      { id: "physics-3", title: "Physics", tags: "esco:group" },
      { id: "drawing-2", title: "Drawing", tags: "onet:ability" },
      { id: "draw", title: "Draw", tags: "" },
      { id: "laws", title: "Laws", tags: "esco:group" },
      { id: "law", title: "Law", tags: "esco:group" },
      // Stage dedupe merged the Lightcast row "Financial Accounting" into it.
      { id: "accounting-techniques", title: "Accounting techniques", tags: "" },
    ],
    new Map([
      ["financial-accounting", "accounting-techniques"],
      ["cost-estimates", "accounting-techniques"],
      ["gone-canonical", "not-a-row"],
    ]),
  );
  assertEquals(
    [
      "Hidden Markov Models",
      "ordering fractions",
      "Paints",
      "painted",
      "Physics",
      "Draws",
      "Lawing",
      "Financial Accounting",
      "cost estimate",
      "Gone canonical",
    ].map((l) => resolveConcept(l, idx)),
    [
      "hidden-markov-model",
      "order-fractions",
      null,
      null,
      "physics",
      "draw",
      null,
      "accounting-techniques",
      "accounting-techniques",
      null,
    ],
  );
});

Deno.test(
  "status: a build where every skill has no class scores 0, an empty build stops, and a prereq cycle stops the depth conditions",
  early(async () => {
    const statsOf = (skills: number, unclassified: number) => ({
      ...goodBuild(),
      "build/7_stats.json": JSON.stringify({ skills, unclassified }),
    });
    const cyclic = goodBuild();
    cyclic["skills.tsv"] = (cyclic["skills.tsv"] as string).replace(
      "\ncounting\tcounting\tcounting\t\t1\t\t",
      "\ncounting\tcounting\tcounting\t\t1\tcalculus\t",
    );
    assert(cyclic["skills.tsv"] !== goodBuild()["skills.tsv"]);
    const [all, empty, cycle] = await Promise.all([
      runIn("status", statsOf(7, 7)),
      runIn("status", statsOf(0, 0)),
      runIn("status", cyclic),
    ]);
    assertEquals(all.score("Under 100 skills have no class."), 0, all.stderr);
    assertEquals(empty.code, 1, empty.stderr);
    assert(
      empty.stderr.includes(
        "build/7_stats.json: expected at least one skill, received 0",
      ),
      empty.stderr,
    );
    assertEquals(cycle.code, 1, cycle.stderr);
    assert(
      cycle.stderr.includes("expected topoOrder to place each of the") &&
        cycle.stderr.includes("counting"),
      cycle.stderr,
    );
  }),
);

Deno.test(
  "seed-edges: a self-labelled or empty pair and a Khan cycle drop go to quarantine and count in the source total; Oak threads are parked",
  early(async () => {
    const khan = Deno.readTextFileSync("data/khanacademy/khandata.tsv");
    const codes = khan.split("\n").slice(1).map((l) => l.split("\t")[0])
      .filter((c) => /^\d+$/.test(c));
    const empty = "";
    const { code, stderr, stdout, files } = await runIn("seed-edges", {
      "build/3b_tagged_deduped.tsv": TAGGED_HEAD + "\n" +
        taggedRows(["limit", "derivative", "integral"]) +
        codes.map((c) =>
          `k${c}\tKhan exercise ${c}\t\tkhan\t\t\t\tkhan:${c}\t\t\n`
        ).join(""),
      "build/3b_aliases.tsv": "dropped_id\tcanonical_id\n",
      "build/1m_lc_ids.tsv": "node_id\tskill_id\nn1\tlimit\n",
      "data/learningcommons/graph.jsonl.gz": await lcExtract([]),
      "data/khanacademy/khandata.tsv": khan,
      // Limit_(calculus) folds to Limit: a self-labelled pair. "(none)" folds
      // to nothing.
      "data/al-cpl/data/data_mining.preqs":
        "Derivative,Limit\nLimit,Limit_(calculus)\nIntegral,(none)\n",
      "data/al-cpl/data/geometry.preqs": empty,
      "data/al-cpl/data/physics.preqs": empty,
      "data/al-cpl/data/precalculus.preqs": empty,
      "data/metacademy/Metacademy-prerequisite-pairs-transformed-to-wikipedia.csv":
        "MA preq,MA concept\nderivative,integral\n",
      "data/courses/courses.csv.gz": await gzip(
        "dataset,code,title,description\n",
      ),
      "data/courses/prereq_edges.csv.gz": await gzip(
        "institution,dataset,edition,source_prereq,target_course,group_index,is_alternative,timing,min_grade\n",
      ),
      "data/_foundations.json": '{"foundations":[],"seed_edges":[]}',
    }, ["build/1e_unresolved.tsv"]);
    assertEquals(code, 0, stderr);
    const q = files["build/1e_unresolved.tsv"].split("\n");
    assertEquals(
      q.filter((l) => l.includes("self-or-empty-label")),
      [
        "Limit_(calculus)\tLimit\talcpl_data_mining\tLimit,Limit_(calculus)\tself-or-empty-label\tself-or-empty-label",
        "(none)\tIntegral\talcpl_data_mining\tIntegral,(none)\tself-or-empty-label\tself-or-empty-label",
      ],
    );
    assertEquals(
      q.filter((l) => l.includes("cycle-drop")).map((l) => l.split("\t")[3])
        .sort(),
      [
        "find-limits-using-trig-identities->limits-of-piecewise-functions",
        "recognizing_slope->secants-and-average-rate-of-change",
      ],
    );
    // Each drop counts in its source total; Oak threads add no source.
    assert(stdout.includes("alcpl_data_mining 1/3"), stdout);
    const khanCount = stdout.match(/khan (\d+)\/(\d+)/);
    assert(khanCount && +khanCount[2] - +khanCount[1] === 2, stdout);
    assert(!stdout.includes("oak_thread"), stdout);
  }),
);

// The audit viewer runs for real under deno serve on a three-skill fixture.
const AUDIT = new URL("./audit.ts", import.meta.url).pathname;
const auditP = early(async () => {
  const dir = Deno.makeTempDirSync({ prefix: "audit-" });
  addEventListener("unload", () => Deno.removeSync(dir, { recursive: true }));
  Deno.mkdirSync(`${dir}/build`);
  Deno.mkdirSync(`${dir}/data`);
  const row = (id: string, band: number, prereqs: string) =>
    `${id}\t${id}\t${id}\tAbout ${id}.\t${band}\t${prereqs}\t\t\t\t\tesco\t\t\n`;
  Deno.writeTextFileSync(
    `${dir}/skills.tsv`,
    "id\ttitle\tdisplay_title\tdescription\tdifficulty\tprereqs\toccupations\ttopics\tgrade_start\tgrade_end\tsources\tparent\trefs\n" +
      row("alpha", 1, "") + row("beta", 2, "alpha") + row("gamma", 3, "beta"),
  );
  Deno.writeTextFileSync(
    `${dir}/build/6_edges.tsv`,
    "skill_id\tprereq_id\tsource\nbeta\talpha\tpick\ngamma\tbeta\tsnap\n",
  );
  Deno.writeTextFileSync(
    `${dir}/data/_gold_edges.tsv`,
    "prereq\tskill\tlabel\twhy\nbeta\tgamma\t1\tGamma builds on beta.\nbeta\talpha\t0\tReversed.\n",
  );
  const proc = new Deno.Command(Deno.execPath(), {
    args: [
      "serve",
      "--cached-only",
      "--config",
      CONFIG,
      "--port=0",
      "--allow-read",
      "--allow-write=data/_gold_edges.tsv",
      AUDIT,
    ],
    cwd: dir,
    signal: AbortSignal.timeout(20_000),
    stdout: "null",
    stderr: "piped",
  }).spawn();
  // deno serve names its port on stderr once the server listens.
  let log = "";
  const reader = proc.stderr.pipeThrough(new TextDecoderStream()).getReader();
  for (let n = 0; !/:(\d+)\//.test(log); n++) {
    const { value, done } = await reader.read();
    if (done || n > 100) throw new Error(`audit: no listen line: ${log}`);
    log += value;
  }
  // Unread stderr would fill its pipe and stall the server.
  reader.cancel();
  return { dir, proc, base: `http://localhost:${log.match(/:(\d+)\//)![1]}` };
});

Deno.test("audit: pages render, a verdict appends to the gold file, a second one for the pair is refused", async () => {
  const { dir, proc, base } = await auditP();
  try {
    const get = async (path: string) => {
      const r = await fetch(base + path, { redirect: "manual" });
      return {
        status: r.status,
        body: await r.text(),
        to: r.headers.get("location"),
      };
    };
    const home = await get("/");
    assert(home.body.includes("3 skills, 2 edges, 1 roots."), home.body);
    const beta = await get("/skill/beta");
    assertEquals(beta.status, 200);
    // The gold row shows on its edge; the unjudged edge gets a form.
    assert(beta.body.includes("prereq Gamma builds on beta."), beta.body);
    assert(beta.body.includes('name="prereq" value="alpha"'), beta.body);
    assert(beta.body.includes("depth 1"), beta.body);
    const sample = await get("/sample?source=snap");
    assertEquals(sample.status, 302);
    assert((await get(sample.to!)).body.includes("/skill/gamma"));
    assertEquals((await get("/skill/nope")).status, 404);
    // A reversed negative agrees with the edge; it leaves the form.
    assert(
      beta.body.includes('class="yes">reversed: not prereq Reversed.'),
      beta.body,
    );
    const post = (why: string, origin = base) =>
      fetch(base + "/verdict", {
        method: "POST",
        redirect: "manual",
        headers: { origin },
        body: new URLSearchParams({
          prereq: "alpha",
          skill: "beta",
          label: "0",
          why,
          back: "/skill/beta",
        }),
      }).then(async (r) => ({ status: r.status, body: await r.text() }));
    assertEquals((await post("Elsewhere.", "http://evil.example")).status, 403);
    assertEquals((await post("Not needed.")).status, 303);
    const again = await post("Twice.");
    assertEquals(again.status, 409, again.body);
    assertEquals(
      Deno.readTextFileSync(`${dir}/data/_gold_edges.tsv`).split("\n").slice(
        -2,
      ),
      ["alpha\tbeta\t0\tNot needed.", ""],
    );
    assert((await get("/skill/beta")).body.includes("not prereq Not needed."));
  } finally {
    proc.kill();
    await proc.status;
  }
});
