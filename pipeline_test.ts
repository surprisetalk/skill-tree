import { assert, assertEquals, assertGreater } from "@std/assert";
import { parse as parseCsv } from "@std/csv";
import { certLinks, judgeAnswer, pickAnswer } from "./graph.ts";
import { unseenHeld } from "./sources.ts";
import {
  certatlasHash,
  cleanDef,
  col,
  downwardHash,
  expertScores,
  heldOut,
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
// Stage list reads every CSP set, and the gunzip alone takes most of a minute.
// So each list run here sees a fixed sample of CSP sets, in a temp dir, so it
// cannot overwrite the real build/. Stage status grades the full output. `own`
// names a data folder that the caller fills; such a run sees one CSP set,
// enough for the zero-row guard, and the SMALL copies below.
const CSP_SAMPLE = 200;
const HEAD_ROWS = 200;
const HEAD_BYTES = 100_000;
// REVIEW: An error-case run reads small copies of Learning Commons, BNCC, ESCO, O*NET, and OpenSALT, made once per test process in a shared temp
// folder. It asserts on one source only. Alternative: link the full files. They
// cost about 5.5 s of CPU per run (72k standards through deno-dom, and the big
// ESCO and O*NET tables), and OpenSALT about 1.5 s more (107 MB of JSON through
// deno-dom). Lightcast stays whole: it carries the 20,000-row floor of stage
// list at 0.1 s of CPU.
const SMALL = [
  "learningcommons",
  "bncc",
  "esco",
  "onet",
  "opensalt",
];
const SMALL_ROWS = 300;
// OpenSALT: the index and the smallest packages, enough for its zero-row guard.
const SMALL_OPENSALT = 3;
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
    const salt = [...Deno.readDirSync("data/opensalt")]
      .filter((e) => e.name.endsWith(".json") && e.name !== "index.json")
      .map((e) => ({
        name: e.name,
        size: Deno.statSync(`data/opensalt/${e.name}`).size,
      }))
      .sort((a, b) => a.size - b.size || (a.name < b.name ? -1 : 1))
      .slice(0, SMALL_OPENSALT).map((e) => e.name);
    for (const f of ["index.json", ...salt]) {
      Deno.symlinkSync(
        `${Deno.cwd()}/data/opensalt/${f}`,
        `${dir}/opensalt/${f}`,
      );
    }
    // Items come first in the export and edges last, so no edge dangles.
    const sh = (cmd: string) => {
      const r = new Deno.Command("sh", {
        args: ["-c", cmd],
        stderr: "piped",
      }).outputSync();
      assertEquals(r.code, 0, new TextDecoder().decode(r.stderr));
    };
    sh(
      `gzip -dc data/learningcommons/graph.jsonl.gz | head -n ${
        SMALL_ROWS + 1
      } | gzip -c > ${dir}/learningcommons/graph.jsonl.gz`,
    );
    const head = (path: string, key: string | null) => {
      const doc = JSON.parse(
        new TextDecoder().decode(
          new Deno.Command("gzip", { args: ["-dc", path], stdout: "piped" })
            .outputSync().stdout,
        ),
      );
      if (key) doc[key] = doc[key].slice(0, 20);
      else doc.splice(5);
      const out = `${dir}/${path.slice("data/".length, -".gz".length)}`;
      Deno.writeTextFileSync(out, JSON.stringify(doc));
      sh(`gzip -f ${out}`);
    };
    for (
      const [f, k] of [
        ["educacao-infantil", "objetivos"],
        ["ensino-fundamental", "habilidades"],
        ["ensino-medio", "habilidades"],
      ]
    ) head(`data/bncc/${f}.json.gz`, k);
    return dir;
  };
})();
const listDir = (own = ""): string => {
  const dir = Deno.makeTempDirSync({ prefix: "list-" });
  Deno.mkdirSync(`${dir}/build`);
  Deno.mkdirSync(`${dir}/data/csp`, { recursive: true });
  if (own) Deno.mkdirSync(`${dir}/data/${own}`, { recursive: true });
  for (const d of Deno.readDirSync("data")) {
    if (d.name === "csp" || d.name === own) continue;
    if (own && SMALL.includes(d.name)) {
      Deno.symlinkSync(`${small()}/${d.name}`, `${dir}/data/${d.name}`);
    } else {
      Deno.symlinkSync(`${Deno.cwd()}/data/${d.name}`, `${dir}/data/${d.name}`);
    }
  }
  const sets = [...Deno.readDirSync("data/csp")].map((e) => e.name)
    .filter((n) => n.endsWith(".json.gz")).sort()
    .slice(0, own ? 1 : CSP_SAMPLE);
  for (const f of sets) {
    Deno.symlinkSync(`${Deno.cwd()}/data/csp/${f}`, `${dir}/data/csp/${f}`);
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

Deno.test("list: OpenSALT markup is parsed away", () => {
  const TAG_RE = /<\/?[a-z][^>]*>/i;
  const opensalt = rows.filter((c) => c[3].includes("opensalt"));
  const tagged = opensalt.filter((c) => TAG_RE.test(c[1] + c[2]));
  assertEquals(tagged.length, 0, `tag left in ${tagged[0]?.[0]}`);
});

Deno.test("list: OpenSALT grades come from the item or an ancestor", () => {
  const tags = (id: string) => rows.find((c) => c[0] === id)?.[4].split(",");
  // AP CSP grades its parent topic, not the essential knowledge item.
  assert(
    tags("a-sequence-of-bits-may-represent-instructions-or-data")?.includes(
      "grade:08",
    ),
  );
  assert(tags("warehouse-operations")?.includes("opensalt:ungraded-framework"));
  assert(
    rows.some((c) => c[4].includes("opensalt:ungraded-framework")),
    "no row from an ungraded framework",
  );
});

Deno.test("list stats: every source contributes, and dedupe merged rows", () => {
  const s = JSON.parse(Deno.readTextFileSync(`${LIST}/build/1_stats.json`));
  for (
    const src of [
      "esco",
      "onet",
      "lightcast",
      "opensalt",
      "digcomp",
      "bncc",
      "oak",
      "skillsengland",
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
  // skills.tsv only, for the job zone, grade order, and K–12 conditions: the
  // occupations rise in job zone with the band (cell-division 8 zone 3,
  // the JavaScript skill 11 zone 4, calculus 15 zone 5 by the crosswalk).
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
    // Lightcast KS1 sits on A's row: stage list matched its name.
    counting: ["calculus", `esco:${ESCO_A},lightcast:KS1`, "cell-division"],
    addition: ["counting", `esco:${ESCO_B},csp:set1/s1`, ""],
    // A DWA that stage onet put under B (child).
    multiplication: ["addition", "onet:4.A.1.a.1.I01.D01", ""],
    // The O*NET element Mathematics, a topic of counting (A).
    "cell-division": ["", "onet:2.A.1.e", ""],
    // Cert Atlas objectives 0 to 8 of exam x tag D; 9 has no Latin letter.
    "calculate-derivatives": [
      "calculus",
      `esco:${ESCO_D},${objectives(0, 9)}`,
      "addition",
    ],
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
      "id\ttitle\tdescription\tsources\ttags\trefs\naddition\tAddition\t\topensalt\tgrade:1\tcsp:set1/s1\nlicensure\tLicensure\t\topensalt\topensalt:ungraded-framework\t\n",
    "build/1n_rejected.tsv":
      "ref\treason\nopensalt:i1\tpure-verb\nonet:100\tsupplemental-task\ndigcomp:lo1\tno-latin-letter\n",
    "build/7_rejected.tsv": "ref\treason\n",
    // A tool and a technology that few occupations list drop as rare.
    "build/3d_onet_links.tsv":
      `ref\tlink\ttarget\nonet:tool/11111111\trare\t\nonet:tech/microsoft%20excel\trare\t\nonet:4.A.1.a.1.I01.D01\tchild\tesco:${ESCO_B}\n`,
    "build/3b_rejected.tsv":
      "ref\treason\nonet:tool/11111111\tonet-rare\nonet:tech/microsoft%20excel\tonet-rare\ncertatlas:x/9\tno-latin-letter\n",
    // The judge caches: Claude answered every prompt.
    "build/3c_onet_map.tsv.gz":
      `onet:4.A.1.a.1.I01.D01\tchild esco:${ESCO_B}\n`,
    "build/3e_lightcast_map.tsv.gz":
      "lightcast:L0\tsame onet:4.A.1.a.1.I01.D01\n",
    "build/3g_certatlas_map.tsv.gz": objectives(0, 9).split(",").map((r) =>
      `${r}\t0000abcd tag esco:${ESCO_D}\n`
    ).join(""),
    "build/3i_downward_map.tsv.gz": [ESCO_G, ESCO_A, ESCO_B, ESCO_D].map((u) =>
      `esco:${u}\t0000abcd tag onet:4.A.1.a.1.I01.D01\n`
    ).join(""),
    "build/3h_certatlas_links.tsv": [
      "ref\ttargets\treason",
      ...objectives(0, 9).split(",").map((r) => `${r}\tesco:${ESCO_D}\t`),
      "certatlas:x/9\t\tno-latin-letter",
    ].join("\n") + "\n",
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
    "data/digcomp/digcomp3.jsonld": digcompOutcomes(["lo1"]),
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
    "data/certatlas/exams.json.gz": certExams(10),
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
      "id\tdifficulty\tdifficulty_raw\tanchored",
      ...skills.map(([id, band]) => `${id}\t${band}\t${band}\t0`),
    ].join("\n") + "\n",
    "build/4_stats.json": JSON.stringify({
      kendall_tau_vs_anchor: 0.8,
      grade_anchored_skills: 10,
      grade_band_inversions: 0,
      seed_pairs: 100,
      seed_cycle_pairs: 0,
      seed_anchor_conflicts: 0,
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
        csp: 1,
        learningcommons: 0,
        opensalt: 1,
        oak: 0,
        bncc: 0,
        skillsengland: 0,
        digcomp: 1,
      },
    }),
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition\ncell-division\tnone\n",
    "build/5d_testable.tsv.gz": skills.map(([id]) => `${id}\ttask\n`).join("") +
      "accounting-records\tarea\n",
    // Fixture bands: addition 2 (K-1 is bands 2-3), calculus 15 (11-13 is 13-15).
    "data/_sanity.tsv":
      "id\tsubject\tgrade_from\tgrade_to\twhy\naddition\tmath\tK\t1\tx\ncalculus\tmath\t11\t13\tx\n",
    ...lbFixture(),
    ...junyiFixture(),
    // A path, a direct edge; a reversed pair, an unrelated pair. The last
    // runs from a school standard to an ESCO skill: a downward link.
    "data/_gold_edges.tsv":
      "prereq\tskill\tlabel\twhy\naddition\tcalculus\t1\tx\ncounting\taddition\t1\tx\ncalculus\tcounting\t0\tx\ncell division\tmultiplication\t0\tx\nmultiplication\tcalculate derivatives\t1\tx\n",
    "data/esco/onet_crosswalk.tsv.gz":
      "O*NET Id\tESCO or ISCO URI\tType of Match\n15-2021.00\thttp://data.europa.eu/esco/occupation/m\texactMatch\n",
    "data/esco/occupations_en.csv":
      "conceptType,conceptUri,preferredLabel\nOccupation,http://data.europa.eu/esco/occupation/m,mathematician\n",
    "data/onet/Occupation Data.txt":
      "O*NET-SOC Code\tTitle\tDescription\n15-1252.00\tSoftware Developers\tx\n19-4021.00\tBiological Technicians\tx\n15-2021.00\tMathematicians\tx\n",
    "data/onet/Job Zones.txt": jobZones([4, 3, 5]),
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
const digcompOutcomes = (ids: string[]) =>
  JSON.stringify({
    "@graph": ids.map((id) => ({ "@type": "LearningOutcome", "@id": id })),
  });
// Refs certatlas:x/<from> to certatlas:x/<to - 1>, comma-joined.
const objectives = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `certatlas:x/${from + i}`)
    .join(",");
// Exam x of Cert Atlas with n objectives in one domain.
const certExams = (n: number) =>
  JSON.stringify([{
    id: "x",
    name: "X",
    body: "B",
    domains: [{
      name: "d",
      objectives: Array.from({ length: n }, () => ({ title: "t", sub: [] })),
    }],
  }]);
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
const jobZones = (z: number[]) =>
  "O*NET-SOC Code\tJob Zone\tDate\tDomain Source\n" +
  ["15-1252.00", "19-4021.00", "15-2021.00"].map((c, i) =>
    `${c}\t${z[i]}\t08/2023\tAnalyst\n`
  ).join("");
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
    // Job zone falls as the band rises.
    build["data/onet/Job Zones.txt"] = jobZones([2, 3, 1]);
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
    // calculus. The CSP standard of addition lands nowhere.
    build["data/esco/skills_en.csv"] +=
      `KnowledgeSkillCompetence,${ESCO}00000000-0000-0000-0000-00000000000d,x\n`;
    build["data/onet/Skills.txt"] = onetRated(2);
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string)
        .replace(",csp:set1/s1\tcounting\t", "\t\t")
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
        )
        // Objectives 5 to 7 move from D to counting, and 8 sits on both:
        // two rows for its one target.
        .replace(objectives(0, 9), `${objectives(0, 5)},certatlas:x/8`)
        .replace(
          `\tesco:${ESCO_A},lightcast:KS1\t`,
          `\tesco:${ESCO_A},lightcast:KS1,${objectives(5, 9)}\t`,
        );
    // Exam x has 12 objectives: 10 and 11 land nowhere.
    build["data/certatlas/exams.json.gz"] = certExams(12);
    // Every link but KS1's is gone: the 100 gold rows find none.
    build["build/3f_lightcast_links.tsv"] =
      `ref\tanswer\nlightcast:KS1\tsame esco:${ESCO_A}\n`;
    // Claude refused KS3, 1 of the 2 Lightcast prompts; its row dropped.
    build["build/3e_lightcast_map.tsv.gz"] += "lightcast:KS3\trefused\n";
    build["build/3b_rejected.tsv"] += "lightcast:KS3\tclaude-refused\n";
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string).replace(
        "cell-division\tcell-division\t\tfoundation\t\t",
        "cell-division\tcell-division\t\tfoundation\tgrade:02\t",
      );
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const expected: [string, number][] = [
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
      ["Difficulty rises with O*NET job zone: Spearman ρ above 0.3.", 0],
      [
        "At least 95% of Learning Commons standard alignments land on one row, or on a parent and its child.",
        2 / 3 / 0.95,
      ],
      // 7 rows: multiplication's parent is a ghost.
      ["`parent` forms a forest.", 1 - 1 / 7],
      // 26 distinct refs: lightcast:KS1 sits on two rows, and certatlas:x/8
      // on two rows for one target.
      ["Each source ref sits on one row.", 1 - 2 / 26],
      ["No merged row joins rows that start more than 2 grades apart.", 0],
      [
        "No row holds two Learning Commons standards of one framework with two codes and two statements.",
        0,
      ],
      [
        "Every one of the Cert Atlas objectives lands on a row or on a rejection with a reason.",
        10 / 12,
      ],
      // 9 of 12 tag a row.
      ["At least 90% of Cert Atlas objectives tag a row.", (0.75 - 0.5) / 0.4],
      // Under the root calculus, branch D gets objectives 0 to 4 and 8, and
      // branch counting 5 to 8: D is home, and 6 of 9 reach it.
      [
        "At least 80% of tagged Cert Atlas objectives sit under the home ESCO branch of their exam.",
        (6 / 9 - 0.5) / 0.3,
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
        "Every one of the standards (CSP, Learning Commons, OpenSALT, Oak, BNCC, Skills England) lands on a row or on a rejection with a reason.",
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
    // Stage list read 3 BNCC objectives, and its rows and rejections hold
    // none of them.
    build["build/1_stats.json"] = (build["build/1_stats.json"] as string)
      .replace('"bncc":0', '"bncc":3');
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
    // A group H, a tool, and a DigComp outcome land nowhere.
    build["data/esco/skillGroups_en.csv"] += `SkillGroup,${ESCO}${ESCO_H},h\n`;
    build["data/onet/Tools Used.txt"] +=
      "15-2021.00\tSlide rule\t22222222\tSlide rules\n";
    build["data/digcomp/digcomp3.jsonld"] = digcompOutcomes(["lo1", "lo2"]);
    // No Lightcast row is labelled yet.
    build["data/_gold_lightcast.tsv"] =
      "lightcast_id\tesco_uri_or_none\trelation\twhy\n";
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const expected: [string, number][] = [
      [
        "Every one of the standards (CSP, Learning Commons, OpenSALT, Oak, BNCC, Skills England) lands on a row or on a rejection with a reason.",
        2 / 5,
      ],
      [
        "An O*NET element topic of each essential ESCO skill rates importance 3+ for 80% of crosswalk occupation pairs.",
        0,
      ],
      // 18 distinct refs on 3b_tagged_deduped.tsv rows.
      [
        "Every ref on a 3b_tagged_deduped.tsv row lands on a skills.tsv row or a rejection of stage finalize.",
        1 - 1 / 18,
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
        "Every one of the DigComp outcomes lands on a row or on a rejection with a reason.",
        1 / 2,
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
        "build/3h_certatlas_links.tsv",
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
      build["build/4_difficulty.tsv"] += "keep-records\t5\t5\t0\n";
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
      ["loop-b", 6, "loop-a"],
      ["self", 6, "self,ghost"],
    ];
    build["skills.tsv"] += defects.map(([id, band, pre]) =>
      [id, id, id, "", band, pre, "", "", "", "", "foundation", "", ""].join(
        "\t",
      )
    ).join("\n") + "\n";
    build["build/4_difficulty.tsv"] += defects.map(([id, band]) =>
      `${id}\t${band}\t${band}\t0\n`
    ).join("") + "welding\t12\t12\t0\n";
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
    // The chain lift dropped calculus ← cell-division. Stage finalize dropped
    // french-i ← loop-a on purpose: loop-a is class area, yet still a row.
    build["build/6_edges.tsv"] +=
      "calculus\tcell-division\tpick\nfrench-i\tloop-a\tpick\n";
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
    // 12 edges: loop-a, loop-b, self, and ghost are bad.
    assertEquals(
      score("The prereq graph is a DAG, and every prereq names another skill."),
      1 - 4 / 12,
    );
    assertEquals(
      score("No language skill has another language as a prereq."),
      1 - 1 / 12,
    );
    assertEquals(
      score("Under 10% of postproc edges drop in the chain lift."),
      1 - (1 / 7 - 0.1) / 0.9,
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
      score(
        "At least 95% of occupational skills reach a skill in band 2 or below.",
      ),
      0,
    );
    assertEquals(
      score("At least 95% of occupational skills reach a K–12 skill."),
      0,
    );
  }),
);

Deno.test(
  "status: a sanity skill outside its expected band scores below 1",
  early(async () => {
    const build = goodBuild();
    build["data/_sanity.tsv"] += "cell-division\tscience\tK\t1\tx\n";
    const { code, score } = await runIn("status", build);
    assertEquals(code, 1);
    // cell-division sits in band 8: 2 of 3 fit, and the floor is 80%.
    assertEquals(
      score("At least 80% of the sanity skills sit in their expected band."),
      2 / 3 / 0.8,
    );
  }),
);

Deno.test(
  "status: a prereq pick no easier than its skill scores below 1",
  early(async () => {
    const build = goodBuild();
    build["build/5_prereqs.tsv.gz"] += "counting\taddition\n";
    const { code, score } = await runIn("status", build);
    assertEquals(code, 1);
    // 4 rows, 1 stale.
    assertEquals(
      score(
        "Every 5_prereqs.tsv row names skills of the current difficulty stage, each pick easier than its skill.",
      ),
      1 - 1 / 4,
    );
  }),
);

Deno.test(
  "status: seed pairs that contradict the anchors or sit in a cycle score below 1",
  early(async () => {
    // Every skill keeps its fixture band as an anchor. calculus (15) before
    // multiplication (4) conflicts. calculus before cell-division conflicts
    // too, but cell-division is of class area, so the pair is left out: 1 of 2.
    const conflictBuild = goodBuild();
    conflictBuild["build/4_difficulty.tsv"] =
      (conflictBuild["build/4_difficulty.tsv"] as string).replace(
        /\t0\n/g,
        "\t1\n",
      );
    conflictBuild["build/1e_seed_edges.tsv"] +=
      "calculus\tmultiplication\tkhan\t1.00\t0\t0\n" +
      // A second source of one pair counts once.
      "calculus\tmultiplication\tcourses\t1.00\t0\t0\n" +
      "calculus\tcell-division\tkhan\t1.00\t0\t0\n";
    conflictBuild["build/5d_testable.tsv.gz"] =
      (conflictBuild["build/5d_testable.tsv.gz"] as string).replace(
        "cell-division\ttask",
        "cell-division\tarea",
      );
    const cycleBuild = goodBuild();
    cycleBuild["build/4_stats.json"] =
      (cycleBuild["build/4_stats.json"] as string)
        .replace(`"seed_cycle_pairs":0`, `"seed_cycle_pairs":50`);
    const [conflicts, cycles] = await Promise.all([
      runIn("status", conflictBuild),
      runIn("status", cycleBuild),
    ]);
    assertEquals(conflicts.code, 1);
    assertEquals(cycles.code, 1);
    assertEquals(
      conflicts.score(
        "Under 1% of seed pairs fail to fit bands 1–20 around the anchors.",
      ),
      (0.5 - 1) / (0.01 - 1),
    );
    assertEquals(
      cycles.score("Under 1% of seed pairs sit inside a cycle."),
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
      score("Difficulty agrees with grade anchors: Kendall τ above 0.5."),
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
        "build/4_difficulty.tsv",
        "id\tdifficulty\tdifficulty_raw\tanchored\na\t1\tx\t0\n",
        'build/4_difficulty.tsv:2: expected difficulty_raw as a finite number, received "x"',
      ],
      [
        "build/4_difficulty.tsv",
        "id\tdifficulty\tdifficulty_raw\tanchored\na\t1\t 7\t0\n",
        'build/4_difficulty.tsv:2: expected difficulty_raw as a finite number, received " 7"',
      ],
      [
        "build/4_difficulty.tsv",
        "id\tdifficulty\tdifficulty_raw\tanchored\na\t1\t0x10\t0\n",
        'build/4_difficulty.tsv:2: expected difficulty_raw as a finite number, received "0x10"',
      ],
      [
        "build/5_prereqs.tsv.gz",
        "addition\n",
        "build/5_prereqs.tsv.gz:1: expected 2 tab-separated fields, received 1",
      ],
    ] as const;
    await Promise.all(cases.map(async ([path, body, expected]) => {
      const build = goodBuild();
      build[path] = body;
      if (path === "skills.tsv") delete build["build/4_difficulty.tsv"];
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
// Oak with no units: stage postproc reads Oak's prior-knowledge statements.
const OAK_EMPTY = await gzip('{"sequences":{},"units":[]}');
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
      "id\tdifficulty\tdifficulty_raw\tanchored",
      ...ids.map((id, i) => `${id}\t${i + 1}\t${i + 1}\t0`),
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
    "data/oak/index.json.gz": OAK_EMPTY,
    "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([]),
    "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
    "build/3h_certatlas_links.tsv":
      "ref\ttargets\treason\ncertatlas:e/0\t\tcertatlas-none\n",
    "build/3j_downward_links.tsv":
      "id\tstandards\treason\tsubject\ncounting\t\tdownward-none\t\n",
    "build/8_prereq_sample.tsv": "id\tsources\naddition\tgold\n",
  };
};

// ESCO skills A (counting), B (addition, class area), and D
// (multiplication), and groups G (numeracy) and H (literacy), with no class,
// with the parents and spine topics of stage dedupe. accounting-records is
// class other, and cruft-x is an orphan with no description or topic. Cert
// Atlas objective e_x/0 tags counting and accounting-records, and e_x/1 both
// dropped rows. The exam id e_x is no slug; its topic is.
Deno.test(
  "finalize: each ESCO row, O*NET element row, and parent row stays and keeps its parent and spine topics; an O*NET child row keeps its parent; a dropped row's refs land on a rejection once, unless a kept row holds them; a tagged row takes its exam as a topic; a row credits the source of each ref; an ESCO group named as its child shows as a field",
  early(async () => {
    const build = finalBuild();
    const rows: [string, string, string, string, string, string][] = [
      [
        "counting",
        "grade:1",
        "arithmetic",
        `esco:${ESCO_A},certatlas:e_x/0,lightcast:KC1`,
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
        "oak:acc,certatlas:e_x/0,certatlas:e_x/1",
        "",
        "",
      ],
      ["cruft-x", "", "", "bncc:EF01,certatlas:e_x/1", "", ""],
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
      "numeracy\t1\t1\t0\nliteracy\t1\t1\t0\naccounting-records\t1\t1\t0\ncruft-x\t1\t1\t0\nmaintain-records\t1\t1\t0\nmathematics\t1\t1\t0\nratios\t1\t1\t0\nunit-rates\t1\t1\t0\nphysics-2\t1\t1\t0\nphysics\t1\t1\t0\n";
    build["build/5d_testable.tsv.gz"] =
      "counting\ttask\naddition\tarea\nmultiplication\ttask\naccounting-records\tother\ncruft-x\ttask\nmaintain-records\ttask\nmathematics\tarea\nratios\tother\nunit-rates\ttask\nphysics\ttask\n";
    build["build/3h_certatlas_links.tsv"] =
      `ref\ttargets\treason\ncertatlas:e_x/0\tesco:${ESCO_A},onet:9.9\t\ncertatlas:e_x/1\tonet:9.9\t\n`;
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
        `counting [] [mathematics,e-x] [certatlas,esco,lightcast] [numeracy] [esco:${ESCO_A},certatlas:e_x/0,lightcast:KC1]`,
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
      "ref\treason\noak:acc\tclass-other\ncertatlas:e_x/1\tclass-other\nbncc:EF01\torphan-cruft\n",
    );
  }),
);

// A ref that no Cert Atlas link names is no tag ref: on two dropped rows, it
// lands on two rejections, and the write stops.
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
// A repeated key keeps one row; a cache with no fresh row goes away.
// Raw difficulty: counting 1, addition 2, multiplication 3. A row whose pick
// is no easier than its skill, or that names a merged id, is stale too, as is
// a row whose skill's candidate pool changed. Addition's pool is [counting].
const staleCases = [
  ["addition\tcounting\naddition\tcounting\n", ["counting"]],
  ["addition\tghost\n", ["counting"]],
  ["addition\tcounting\ncounting\taddition\n", ["counting"]],
  ["addition\tcounting\noldadd\tcounting\n", ["counting"]],
  // Counting has no easier skill, so its pool is empty: its row stays.
  ["addition\tcounting\ncounting\tnone\n", ["counting"]],
  // Addition is the sample. Its pool changed, so its row drops and only it
  // asks, and multiplication keeps its stale row and pool hash.
  ["addition\tcounting\nmultiplication\tcounting\n", [
    "counting",
    "multiplication",
  ], "multiplication\tffffffffffff\n"],
  // With the sample fresh, the stale rest asks.
  ["addition\tcounting\nmultiplication\tcounting\n", [
    "counting",
  ], "multiplication\tffffffffffff\n"],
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
// dependent. Addition and multiplication share band 2, and multiplication's
// raw sits 0.2 below addition's, within RAW_DELTA: each is easier than the
// other. Multiplication has two sources and no topic, so its topic pool is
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
      "id\tdifficulty\tdifficulty_raw\tanchored\ncounting\t1\t1\t0\naddition\t2\t2\t0\nmultiplication\t2\t1.8\t0\nsubtraction\t1\t1\t0\n",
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
Deno.test("prereq: no area or other skill is a candidate or a dependent; a same-band skill within RAW_DELTA enters through a cosine slot", async () => {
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
  ) => { stop_reason: "end_turn" | "refusal"; text: string },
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
  const [dup, none, drifted, merged, empty, sampled, rest] = await Promise.all(
    staleCases.map((c) => c()),
  );
  assertEquals(
    sampled.files["build/5_prereqs.tsv.gz"],
    "multiplication\tcounting\n",
    sampled.stderr,
  );
  assertEquals(
    sampled.files["build/5_prereq_pools.tsv.gz"],
    `addition\t${await poolHash(["counting"])}\nmultiplication\tffffffffffff\n`,
  );
  assertEquals(rest.files["build/5_prereqs.tsv.gz"], "addition\tcounting\n");
  for (
    const [out, lines] of [
      [sampled, [
        "[prereq] 2 of 3 skills have a changed candidate pool, 1 of the 1 sample skills",
        "[prereq] sample run: only the sample skills ask. Grade them: sh chain.sh snap. Then sh chain.sh prereq asks the other 1 skills.",
        "[prereq] targets=1 todo=1 prompts",
      ]],
      [rest, [
        "[prereq] 1 of 3 skills have a changed candidate pool, 0 of the 1 sample skills",
        "[prereq] targets=2 todo=1 prompts",
      ]],
    ] as const
  ) {
    for (const l of lines) assert(out.stdout.includes(l), out.stdout);
  }
  assertEquals(
    empty.files["build/5_prereqs.tsv.gz"],
    "addition\tcounting\ncounting\tnone\n",
    empty.stderr,
  );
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
// takes through `parent`. keep-tally (band 1) links a harder standard,
// measure-dose (grade 9) a grade 1 one past the grade gap, and read-scales a
// standard whose Khan seed needs read-scales: a cycle. In band 4, sum-coins
// picks count-money 0.3 above it in raw score, within RAW_DELTA; sort-coins
// picks it 0.6 above, past RAW_DELTA.
const reduceP = early(() => {
  const b = finalBuild();
  const extra: [string, string, string, number, number?][] = [
    ["count-money", "", "", 4],
    ["tally-coins", "", "count-money", 5],
    ["keep-tally", "", "", 1],
    ["measure-dose", "grade:9", "", 6],
    ["read-scales", "", "", 4],
    ["sum-coins", "", "", 4, 3.7],
    ["sort-coins", "", "", 4, 3.4],
  ];
  b["build/3b_tagged_deduped.tsv"] += extra.map(([id, tags, parent]) =>
    `${id}\t${id}\tThe skill ${id}.\tesco\t${tags}\t\tarithmetic\t\t${parent}\t\n`
  ).join("");
  b["build/4_difficulty.tsv"] += extra.map(([id, , , band, raw]) =>
    `${id}\t${band}\t${raw ?? band}\t0\n`
  ).join("");
  b["build/3j_downward_links.tsv"] += [
    "count-money\tmultiplication\t\tin",
    "keep-tally\tmultiplication\t\tin",
    "measure-dose\taddition\t\t",
    "read-scales\tmultiplication\t\tout",
  ].join("\n") + "\n";
  return runIn("postproc", {
    ...b,
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition,counting\nsum-coins\tcount-money\nsort-coins\tcount-money\n",
    "build/1e_seed_edges.tsv": seedHeader +
      "read-scales\tmultiplication\tkhan\t1.00\t0\t0\n",
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: keeps direct prereqs only, with every closure unchanged; a downward link, own or through parent, is an edge under the band, grade, and DAG guards; a same-band pick keeps a prereq at most RAW_DELTA above it in raw score", async () => {
  const out = await reduceP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\ncount-money\tmultiplication\tdownward\nmultiplication\taddition\tpick\nmultiplication\tread-scales\tkhan\nsum-coins\tcount-money\tpick\ntally-coins\tmultiplication\tdownward\n",
  );
  for (
    const line of [
      "[postproc] downward: 5 links (1 through parent); dropped 1 band-inverted, 0 raw-inverted, 1 past the grade gap; added 3",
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

// Multiplication is Oak unit "u", whose prior statement "Counting" snaps to
// counting. Addition is a level-2 Skills England statement, and its pick
// counting a level-6 one: that edge drops.
const oakSeP = early(async () => {
  const b = finalBuild();
  b["build/3b_tagged_deduped.tsv"] =
    (b["build/3b_tagged_deduped.tsv"] as string)
      .replace(
        "counting.\tfoundation\tgrade:1",
        "counting.\tfoundation\tskillsengland:level:6",
      )
      .replace(
        "addition.\tfoundation\tgrade:1",
        "addition.\tfoundation\tskillsengland:level:2",
      )
      .replace(
        "multiplication.\tfoundation\tgrade:1",
        "multiplication.\tfoundation\toak:u",
      );
  return runIn("postproc", {
    ...b,
    "build/5_prereqs.tsv.gz": "addition\tcounting\n",
    "build/5c_snap.tsv.gz": "counting\tcounting\n",
    "data/oak/index.json.gz": await gzip('{"sequences":{},"units":["u"]}'),
    "data/oak/units/u.json.gz": await gzip(JSON.stringify({
      unitSlug: "u",
      unitTitle: "Times tables",
      description: "",
      year: 3,
      priorKnowledgeRequirements: ["Counting"],
    })),
  }, ["build/6_edges.tsv"]);
});
Deno.test("postproc: an Oak prior statement is a named prereq; a higher Skills England level is no prereq", async () => {
  const out = await oakSeP();
  assertEquals(out.code, 0, out.stderr);
  assertEquals(
    out.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\nmultiplication\tcounting\tsnap\n",
  );
});

// Bands: counting 1, addition 2, multiplication 3. Both seeds put a harder
// prereq first: the Khan one stays, the course-catalog one drops.
const courseP = early(() =>
  runIn("postproc", {
    ...finalBuild(),
    "build/5_prereqs.tsv.gz": "addition\tnone\n",
    "build/1e_seed_edges.tsv": seedHeader +
      "addition\tcounting\tkhan\t1.00\t0\t0\n" +
      "multiplication\tcounting\tcourses\t1.00\t0\t0\n",
  }, ["build/6_edges.tsv"])
);
Deno.test("postproc: an inverted course seed drops; an inverted expert seed stays", async () => {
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
    `${id}\t1\t0.5\t0\n`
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

// Claude names Calculus (band 4) as a prereq of addition (band 2). Unanchored,
// addition keeps the band-inverted edge, and stage finalize lifts it. Anchored,
// it does not. Counting-drills has no pick, so the orphan fix gives it counting.
const namedP = [0, 1].map((anchored) =>
  early(() => {
    const b = finalBuild();
    b["build/3b_tagged_deduped.tsv"] += [
      "calculus",
      "latin",
      "french-i",
      "counting-drills",
    ].map((id) =>
      `${id}\t${id}\tThe skill ${id}.\tfoundation\tgrade:1\t\tarithmetic,mathematics\t\t\t\n`
    ).join("");
    b["build/4_difficulty.tsv"] =
      (b["build/4_difficulty.tsv"] as string).replace(
        "addition\t2\t2\t0",
        `addition\t2\t2\t${anchored}`,
      ) +
      "calculus\t4\t4\t0\nlatin\t1\t1\t0\nfrench-i\t3\t3\t0\ncounting-drills\t5\t5\t0\n";
    return runIn("postproc", {
      ...b,
      "build/5_prereqs.tsv.gz":
        "addition\tcounting\nmultiplication\taddition\n",
      "build/5b_expand.tsv.gz":
        "addition\tCalculus; Ghost Skill\nfrench-i\tLatin\n",
      "build/5c_snap.tsv.gz":
        "calculus\tcalculus\nghost-skill\tnone\nlatin\tlatin\n",
      "build/1e_seed_edges.tsv": seedHeader,
    }, ["build/6_edges.tsv"]);
  })
);
Deno.test("postproc: a named prereq of an unanchored skill skips the easier guard; a cross-language one drops", async () => {
  const [free, anchored] = await Promise.all(namedP.map((p) => p()));
  assertEquals(free.code, 0, free.stderr);
  assertEquals(
    free.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcalculus\tsnap\naddition\tcounting\tpick\ncounting-drills\tcounting\torphan\nmultiplication\taddition\tpick\n",
  );
  assertEquals(anchored.code, 0, anchored.stderr);
  assertEquals(
    anchored.files["build/6_edges.tsv"],
    "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\ncounting-drills\tcounting\torphan\nmultiplication\taddition\tpick\n",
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
      "id\tdifficulty\tdifficulty_raw\tanchored",
      "counting\t1\t1\t0",
      "addition\t2\t2\t0",
      "far\t9\t9\t0",
      ...ids.map((id) => `${id}\t3\t3\t0`),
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
      base["build/4_difficulty.tsv"] += `${id}\t1\t1\t0\n`;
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
      [
        "build/4_difficulty.tsv",
        "counting\t1\t1\t0\n",
        'build/4_difficulty.tsv:5: expected unique id, received a second "counting"',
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
    build["build/4_difficulty.tsv"] += "accounting-records\t1\t1\t0\n";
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
    many["build/4_difficulty.tsv"] += extra.map((id) => `${id}\t1\t1\t0\n`)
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
  }),
);

// With every seed, or every postproc edge, through an area skill, the
// condition has nothing to grade and says so.
Deno.test(
  "status: exclusions that leave no edges or seeds stop with a message",
  early(async () => {
    const seedless = goodBuild();
    seedless["build/5d_testable.tsv.gz"] = "counting\tarea\n";
    const edgeless = goodBuild();
    edgeless["build/5d_testable.tsv.gz"] = "counting\tarea\naddition\tarea\n" +
      "multiplication\tarea\ncalculus\tarea\n";
    const cases: [Fixture, string][] = [
      [
        seedless,
        "expected seed edges outside skills of class area or other, received none: build/5d_testable.tsv.gz puts an end of each of the 1 seed edges in build/1e_seed_edges.tsv in class area or other.",
      ],
      [
        edgeless,
        "expected postproc edges outside skills of class area or other, received none: build/5d_testable.tsv.gz puts an end of each of the 6 edges in build/6_edges.tsv in class area or other.",
      ],
    ];
    await Promise.all(cases.map(async ([build, expected]) => {
      const { code, stderr } = await runIn("status", build, []);
      assert(code !== 0 && stderr.includes(expected), `${expected}: ${stderr}`);
    }));
  }),
);

// counting ← addition ← multiplication. Unanchored, each skill sits a band
// above its prereq. An anchored multiplication caps the chain below it. A lift
// past LIFT_CAP (4) drops the edge, unless the edge is a seed.
Deno.test(
  "finalize: the chain lift orders bands under anchors and the cap, or drops the edge",
  early(async () => {
    const lift = async (rows: string, seeds = "") => {
      const build = finalBuild();
      build["build/4_difficulty.tsv"] =
        "id\tdifficulty\tdifficulty_raw\tanchored\n" + rows;
      build["build/1e_seed_edges.tsv"] += seeds;
      const { code, stderr, files } = await runIn("finalize", build);
      assertEquals(code, 0, stderr);
      // Each row ends with its sources, an empty parent, and no refs.
      assert(
        files["skills.tsv"].split("\n").slice(1).every((l) =>
          !l || l.endsWith("\tfoundation\t\t")
        ),
        files["skills.tsv"],
      );
      return files["skills.tsv"].split("\n").slice(1).filter((l) => l)
        .map((l) => l.split("\t")).map((c) => `${c[0]} ${c[4]} ${c[5]}`)
        .sort();
    };
    const u = (c: number, a: number, m: string) =>
      `counting\t${c}\t${c}\t0\naddition\t${a}\t${a}\t0\nmultiplication\t${m}\n`;
    assertEquals(await lift(u(5, 5, "5\t5\t0")), [
      "addition 6 counting",
      "counting 5 ",
      "multiplication 7 addition",
    ]);
    assertEquals(await lift(u(5, 5, "6\t6\t1")), [
      "addition 5 counting",
      "counting 5 ",
      "multiplication 6 addition",
    ]);
    assertEquals(await lift(u(10, 5, "5\t5\t0")), [
      "addition 5 ",
      "counting 10 ",
      "multiplication 6 addition",
    ]);
    assertEquals(
      await lift(
        u(10, 5, "5\t5\t0"),
        "counting\taddition\tkhan\t1.00\t0\t0\n",
      ),
      ["addition 9 counting", "counting 10 ", "multiplication 9 addition"],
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
    build["build/4_difficulty.tsv"] += "calculus\t4\t4\t0\n";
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
        "finalize",
        "4_difficulty",
        withFiles(finalBuild(), {
          "build/4_difficulty.tsv":
            "id\tdifficulty\tdifficulty_raw\tanchored\ncounting\t1\t1\t0\naddition\t2\t2\t0\nmultiplication\t21\t3\t0\n",
        }),
        'build/4_difficulty.tsv:4: expected difficulty as an integer 1–20, received "21". Run: deno run -A pipeline.ts difficulty',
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
        "status",
        "5_prereqs",
        withFiles(goodBuild(), {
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
      [
        "finalize",
        "4_difficulty ids",
        withFiles(finalBuild(), {
          "build/4_difficulty.tsv": finalBuild()["build/4_difficulty.tsv"] +
            "ghost\t4\t4\t0\n",
        }),
        'build/4_difficulty.tsv:5: expected a skill id, received "ghost". Run: deno run -A pipeline.ts difficulty',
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

Deno.test("list: DigComp outcomes carry the source, area, competence, and level tags", () => {
  const dc = rows.filter((c) => c[3].includes("digcomp"));
  // 523 LearningOutcome nodes; dedupe may merge a few.
  assertGreater(dc.length, 480, "too few DigComp rows");
  const tagsOf = (c: string[]) => c[4].split(",");
  for (const c of dc.filter((c) => tagsOf(c).includes("digcomp:outcome"))) {
    const t = tagsOf(c);
    assert(t.some((x) => x.startsWith("digcomp:area:")), `${c[0]}: no area`);
    assert(
      t.some((x) => x.startsWith("digcomp:competence:")),
      `${c[0]}: no competence`,
    );
    assert(
      t.some((x) =>
        /^digcomp:level:(basic|intermediate|advanced|highly-advanced)$/.test(x)
      ),
      `${c[0]}: no level`,
    );
  }
  // A title whose slug overflows gets a summary, and its text moves to the
  // description.
  assert(
    dc.some((c) =>
      [c[1], c[2]].some((f) =>
        f.startsWith(
          "Acknowledge the benefits of using different digital search tools",
        )
      )
    ),
    "LO1.1.01 missing",
  );
});

Deno.test("list: an OpenSALT Khan item carries the exercise slug that khandata.tsv names", () => {
  const row = rows.find((c) => c[1] === "Subtract tenths like 0.9-0.7");
  assert(
    row?.[4].split(",").includes(
      "khan:subtracting-decimals-without-the-standard-algorithm-1",
    ),
    `tags: ${row?.[4]}`,
  );
});

Deno.test("list: BNCC objectives carry the source, subject, and the grades of their code", () => {
  const bncc = rows.filter((c) => c[3].includes("bncc"));
  // 1,580 objectives; dedupe may merge a few.
  assertGreater(bncc.length, 1400, "too few BNCC rows");
  const grades = (code: string) => {
    const t = rows.find((c) => c[4].split(",").includes(`code:${code}`))?.[4]
      .split(",") ?? [];
    assert(t.some((x) => x.startsWith("bncc:subject:")), `${code}: no subject`);
    return t.filter((x) => x.startsWith("grade:")).sort();
  };
  assertEquals(grades("EF67LP08"), ["grade:6", "grade:7"]);
  assertEquals(grades("EI01CG01"), ["grade:PK"]);
  assertEquals(grades("EM13MAT101"), ["grade:10", "grade:11", "grade:12"]);
});

Deno.test("list: an Oak unit carries its slug and its US grade; a Skills England statement carries its occupation and level", () => {
  const tags = (title: string, src: string) =>
    rows.find((c) => c[1] === title && c[3].includes(src))?.[4].split(",");
  const unit = tags("Counting to and from 20", "oak");
  assert(unit?.includes("oak:counting-to-and-from-20"), `tags: ${unit}`);
  // Year 1 in England is US kindergarten.
  assert(unit?.includes("grade:K"), `tags: ${unit}`);
  // A short title: stage enrich renames a long one from the summary cache.
  const k = tags("Reconcile financial data", "skillsengland");
  assert(k?.includes("occupation:assistant-accountant"), `tags: ${k}`);
  assert(k?.includes("skillsengland:level:3"), `tags: ${k}`);
  // "Domestic and sexual abuse support worker - Independent domestic violence
  // advisor IDVA" passes the 80-character cap; its option alone fits.
  const o = tags(
    "Risk assessment and safety planning procedures",
    "skillsengland",
  );
  assert(
    o?.includes("occupation:independent-domestic-violence-advisor-idva"),
    `tags: ${o}`,
  );
});

Deno.test("list: Cert Atlas adds no row; its file keeps no dropped vendor", () => {
  assertEquals(rows.filter((c) => c[3].includes("certatlas")), []);
  // The downloader filters on vendor_slug; the file keeps only certifying_body
  // as `body`. "AWS - American Welding Society" is a kept exam, not Amazon.
  const exams = JSON.parse(
    new TextDecoder().decode(
      new Deno.Command("gzip", {
        args: ["-dc", "data/certatlas/exams.json.gz"],
        stdout: "piped",
      }).outputSync().stdout,
    ),
  ) as { body: string }[];
  const dropped = exams.filter((e) =>
    /^(microsoft|aws|amazon web services)$/i.test(e.body)
  );
  assertEquals(dropped.length, 0, "an exam of a dropped vendor");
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
// framework, clean to one text.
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
    ]),
  );
  Deno.writeTextFileSync(
    `${dir}/build/1c_summarize.tsv`,
    "solve-word-problems-within-20\tSolving word problems with sums\nsolve-word-problems-within-100\tSolving word problems with sums\n",
    { append: true },
  );
  // Four CSP sets: one statement at grades 1 and 4, and two statements at
  // grades 1 and 2 whose summaries collide (above).
  const sets: [string, string, string][] = [
    ["SETA", "01", "Stages of the water cycle and their causes"],
    ["SETB", "04", "Stages of the water cycle and their causes"],
    ["SETC", "01", "Solve word problems within 20"],
    ["SETD", "02", "Solve word problems within 100"],
  ];
  for (const [id, grade, text] of sets) {
    Deno.writeFileSync(
      `${dir}/data/csp/${id}.json.gz`,
      await gzip(JSON.stringify({
        id,
        educationLevels: [grade],
        standards: { a: { id: `ST${id}`, description: text } },
      })),
    );
  }
  Deno.writeTextFileSync(
    `${dir}/build/1h_csp_english.tsv`,
    sets.map(([id]) => `${id}\tyes\n`).join(""),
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
  const rowOf = (set: string) => {
    const r = skills.split("\n").map((l) => l.split("\t")).filter((c) =>
      c[5]?.split(",").some((x) => x.startsWith(`csp:${set}/`))
    );
    assertEquals(r.length, 1, `rows of set ${set}`);
    return r[0][0];
  };
  assertEquals(rowOf("SETA"), rowOf("SETB"));
  assert(rowOf("SETC") !== rowOf("SETD"), "grades 1 and 2, two statements");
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
  "dedupe: a shared code:* tag across OpenSALT and Learning Commons or CSP makes a candidate that the cosine test decides; an alignment edge merges; standards that start at different grades never merge; two ESCO concepts, or an ESCO group and any row, never merge; a merged skill names every source and ref of its group; a Lightcast item merges only through its same link; each ESCO row and each O*NET or Lightcast child row takes its parent, and the other broader concepts and O*NET element topics become spine topics",
  early(async () => {
    const skills: [string, string, string, string, number][] = [
      // id, title, sources, tags, vector axis
      [
        "os-code",
        "Combine fractions sharing a denominator",
        "opensalt",
        "code:3.NF.A.1",
        0,
      ],
      [
        "lc-code",
        "Add fractions with like denominators",
        "learningcommons",
        "code:3.NF.A.1",
        0,
      ],
      ["os-far", "Estimate sums of decimals", "opensalt", "code:4.NBT.B.4", 1],
      [
        "lc-far",
        "Order the planets by size",
        "learningcommons",
        "code:4.NBT.B.4",
        2,
      ],
      ["lc-a", "Sketch a bar model of a story", "learningcommons", "", 3],
      [
        "lc-b",
        "Draw tape diagrams for word problems",
        "learningcommons",
        "",
        3,
      ],
      [
        "os-g1",
        "Solve word problems within 20",
        "opensalt",
        "code:OA.2,grade:01,grade:02",
        5,
      ],
      [
        "lc-g2",
        "Solve word problems within 100",
        "learningcommons",
        "code:OA.2,grade:02",
        5,
      ],
      ["lc-c", "Recite the months of the year", "learningcommons", "", 4],
      ["lc-d", "Name the days of a week", "learningcommons", "", 4],
      // CSP x OpenSALT: same code and cosine 1 merge. A code reused for
      // another standard ("6.12", orthogonal vectors) does not.
      [
        "csp-skip",
        "Skip-count by 5s",
        "csp",
        "csp,grade:02,code:2.NBT.A.2",
        6,
      ],
      [
        "os-skip",
        "Count forward in fives",
        "opensalt",
        "grade:02,code:2.NBT.A.2",
        6,
      ],
      ["csp-tax", "Explain federal taxes", "csp", "csp,code:6.12", 8],
      ["os-wind", "Wind energy", "opensalt", "code:6.12", 9],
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
      // An O*NET DWA with the title and vector of an ESCO skill, linked
      // "child": the two stay apart. A rare tool drops.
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
      // Objective e/0 tags D and the DWA row, which art-critique joins; e/1
      // tags nothing. Certification C1 names exam e: it tags D.
      "build/3h_certatlas_links.tsv": [
        "ref\ttargets\treason",
        `certatlas:e/0\tesco:${ESCO_D},onet:4.A.1.a.1.I01.D01\t`,
        "certatlas:e/1\t\tcertatlas-none",
        `lightcast:C1\tesco:${ESCO_D}\t`,
      ].join("\n") + "\n",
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
      "ref\treason\nonet:tool/11111111\tonet-rare\nlightcast:LC5\tclaude-refused\ncertatlas:e/1\tcertatlas-none\n",
    );
    // The code pair and the alignment pair merge. The pair with a far vector and
    // the unaligned pair with one vector stay apart, and so does the code pair
    // of grades 1–2 and grade 2: they share grade 2 but start apart.
    const pairs = files["build/3b_aliases.tsv"].split("\n").slice(1)
      .filter((l) => l).map((l) => l.split("\t").sort().join("+")).sort();
    assertEquals(pairs, [
      "art-critique+review-art-2",
      "csp-skip+os-skip",
      "forklifts-operate+operate-forklifts",
      "lc-a+lc-b",
      "lc-code+os-code",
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
    assert(ids.includes("review-art") && ids.includes("review-art-2"), stderr);
    const refsOfRow = (id: string) =>
      files["build/3b_tagged_deduped.tsv"].split("\n").map((l) => l.split("\t"))
        .find((r) => r[0] === id)?.[7];
    assertEquals(
      refsOfRow("review-art"),
      `esco:${ESCO_D},certatlas:e/0,lightcast:C1`,
    );
    assertEquals(
      refsOfRow("review-art-2"),
      "onet:4.A.1.a.1.I01.D01,lightcast:LC1,certatlas:e/0",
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
      "review-art-2 [review-art] []",
      "review-art-3 [sql-2] []",
    ]);
  }),
);

Deno.test(
  "dedupe: an alignment merges at any cosine when its rows name a common grade and the group starts within 2 grades, unless the group would hold two standards of one framework; a CSP row merges with a Learning Commons row on a Common Core code",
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
      // CSP x Learning Commons on a Common Core code at cosine 1: merge. On
      // another framework's code, or at cosine 0: apart.
      ["f-csp", "Mental sums", "csp", "grade:2,code:2.OA.B.2", "", 11],
      [
        "f-lc",
        "Fluent addition",
        "learningcommons",
        "grade:2,code:2.OA.B.2",
        "u1",
        11,
      ],
      ["g-csp", "Even groups", "csp", "grade:2,code:2.OA.C.3", "", 12],
      [
        "g-lc",
        "Odd counts",
        "learningcommons",
        "grade:2,code:2.OA.C.3",
        "u2",
        12,
      ],
      ["h-csp", "Arrays", "csp", "grade:2,code:2.OA.C.4", "", 13],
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
            ref
              ? `learningcommons:${ref}${id === "k-e" ? ",esco:e1" : ""}`
              : `csp:s/${id}`,
          ].join("\t")
        ),
      ].join("\n") + "\n",
      "build/2_ids.tsv": rows.map(([id]) => id).join("\n") + "\n",
      "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      "build/1j_lcsh_tree.tsv": "",
      "build/1k_dbpedia_tree.tsv": "",
      "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
      "build/3f_lightcast_links.tsv": "ref\tanswer\n",
      "build/3h_certatlas_links.tsv":
        "ref\ttargets\treason\ncertatlas:e/0\t\tcertatlas-none\n",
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
      "f-csp+f-lc",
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

// A Cert Atlas tag of an O*NET item that stage onet linked "same", not
// "child", or of a ref on no row, stops the stage.
const dedupeTagP = [
  `certatlas:e/0\tonet:100\t\n`,
  `certatlas:e/0\tesco:${ESCO_G}\t\n`,
].map((tag) =>
  early(async () => {
    const build = await dedupeBuild(
      [
        ["keep-records", "", `esco:${ESCO_A}`],
        ["record-sales", "onet:task", "onet:100"],
      ],
      `onet:100\tsame\tesco:${ESCO_A}\n`,
      [],
    );
    build["build/3h_certatlas_links.tsv"] = `ref\ttargets\treason\n${tag}`;
    return runIn("dedupe", build, []);
  })
);
Deno.test("dedupe: a Cert Atlas tag of an O*NET item with no child link, or of a ref on no row, stops the stage", async () => {
  const [same, gone] = await Promise.all(dedupeTagP.map((p) => p()));
  assertEquals(same.code, 1, same.stderr);
  assert(
    same.stderr.includes(
      `build/3h_certatlas_links.tsv: expected the O*NET target onet:100 of certatlas:e/0 to have a "child" link in build/3d_onet_links.tsv, received same. Stage onet ran after stage certatlas: Run: deno run -A pipeline.ts certatlas`,
    ),
    same.stderr,
  );
  assertEquals(gone.code, 1, gone.stderr);
  assert(
    gone.stderr.includes(
      `build/3h_certatlas_links.tsv: expected a row for esco:${ESCO_G}, a target of certatlas:e/0, received none. Stage dedupe drops a row only when each of its refs is a rare O*NET tool or technology (onet-rare) or names a prompt that Claude refused (claude-refused); the files come from different runs: Run: deno run -A pipeline.ts certatlas`,
    ),
    gone.stderr,
  );
});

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
const lightcastBuild = (): Fixture => {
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
      "lightcast:LC1\tsame onet:tech/microsoft%20excel",
      `lightcast:LC2\tchild esco:${ESCO_B}`,
      "lightcast:LC5\tchild esco:isced-f/02",
      "lightcast:GONE\tnone",
    ].join("\n") + "\n",
  };
};

Deno.test(
  "lightcast: the cached answers become links, a ref on an ESCO row links same by name, each ref of a row takes the row's one answer, and a gone ref's answer drops",
  early(async () => {
    const { code, stderr, stdout, files } = await runIn(
      "lightcast",
      lightcastBuild(),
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
        "[lightcast] 3 prompts for 4 refs, 896 characters each on average; 1 refs sit on an ESCO row by name",
      ),
      stdout,
    );
  }),
);

// The row with no cached answer asks Claude with ESCO skills, the O*NET row
// under one, and the groups; "same" only for the O*NET row, "child" only for a
// group.
const lightcastAskP = early(async () => {
  const build = lightcastBuild();
  build["build/3e_lightcast_map.tsv.gz"] =
    (build["build/3e_lightcast_map.tsv.gz"] as string).replace(
      `lightcast:LC2\tchild esco:${ESCO_B}\n`,
      "",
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
            format: { schema: { properties: { answer: { enum: string[] } } } };
          };
        };
      }[];
    }).requests.map((r) => r.params)
  );
  assertEquals(reqs.length, 1, stderr);
  assertEquals(
    reqs[0].messages[0].content.split("\n\nSkill (")[1],
    [
      "specialized skill): Excel Macros",
      "",
      "ESCO skills:",
      "1. Use spreadsheets software",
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
const lightcastRefusalP = (second: "end_turn" | "refusal") =>
  early(async () => {
    const build = lightcastBuild();
    build["build/3e_lightcast_map.tsv.gz"] =
      (build["build/3e_lightcast_map.tsv.gz"] as string).replace(
        `lightcast:LC2\tchild esco:${ESCO_B}\n`,
        "",
      );
    build["build/1_skills.tsv"] = (build["build/1_skills.tsv"] as string)
      .replace("\tlightcast:LC2\n", "\tcsp:set1/em1,lightcast:LC2\n");
    const claude = fakeClaude((k) =>
      k === 1 || second === "refusal"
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
Deno.test("lightcast: a refused prompt stays open, and the second ask answers it", async () => {
  const { code, stderr, files, bodies } = await lightcastRefusedOnceP();
  assertEquals(code, 0, stderr);
  assertEquals(bodies.length, 2, stderr);
  assert(stderr.includes("refused lightcast:LC2 (ask 1 of 2)"), stderr);
  assert(
    files["build/3e_lightcast_map.tsv.gz"].includes(
      `lightcast:LC2\tchild esco:${ESCO_A}\n`,
    ),
    stderr,
  );
});
Deno.test("lightcast: a prompt refused twice caches refused, and its ref links refused", async () => {
  const { code, stderr, files, bodies } = await lightcastRefusedTwiceP();
  assertEquals(code, 0, stderr);
  assertEquals(bodies.length, 2, stderr);
  assert(
    files["build/3e_lightcast_map.tsv.gz"].includes("lightcast:LC2\trefused\n"),
    stderr,
  );
  assert(
    files["build/3f_lightcast_links.tsv"].includes("lightcast:LC2\trefused\n"),
    stderr,
  );
});

// A malformed cache row stops the stage: no prune deletes a paid answer it
// cannot read. A Lightcast row with no type tag stops the prompt.
const lightcastBadP = [
  (b: Fixture) => {
    b["build/3e_lightcast_map.tsv.gz"] =
      (b["build/3e_lightcast_map.tsv.gz"] as string).replace(
        `lightcast:LC2\tchild esco:${ESCO_B}\n`,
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
  early(() => {
    const build = lightcastBuild();
    edit(build);
    return runIn("lightcast", build, [], { SKIP_LLM: "1" });
  })
);
Deno.test("lightcast: a malformed cache row, or a row with no Lightcast type tag, stops the stage", async () => {
  const [bad, untyped] = await Promise.all(lightcastBadP.map((p) => p()));
  assertEquals(bad.code, 1, bad.stderr);
  assert(
    bad.stderr.includes(
      'build/3e_lightcast_map.tsv.gz: expected the answer of lightcast:LC2 as "none", "same" and an ESCO or O*NET ref, or "child" and an ESCO ref, or "refused", received "same". Delete that row, then rerun stage lightcast: it asks again for that ref.',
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

// Stage certatlas: the rows of lightcastBuild, with the Lightcast links that
// put LC2 (Excel Macros) under B and LC5 and LC6 (Communication) under the
// group isced-f/02. Exam CompTIA A+ Core 1 has four objectives: 0 reads like
// spreadsheets (B's axis), 1 like records (A's), 2 has no Latin letter, and 3
// reads like communication. Its cached embeddings need no Ollama. Each cached
// answer carries its objective's hash. The Lightcast certifications: C1 names
// the CompTIA exam; C2's acronym and words name two Adobe exams; C3 names the
// Illustrator exam, which has no objective; C4 names none.
const CERT_EXAM = "comptia-a-plus-core-1";
const certObjectives: [string, string[], number][] = [
  ["Use spreadsheets", ["Write Excel macros"], 1],
  ["Keep records", [], 0],
  ["記録を保つ", [], 0],
  ["Talk to users", [], 3],
];
const certObjectiveHashes = () =>
  Promise.all(
    certObjectives.map(([title, sub]) =>
      certatlasHash(CERT_EXAM, { title, sub })
    ),
  );
const certatlasBuild = async (): Promise<Fixture> => {
  const build = lightcastBuild();
  delete build["build/3e_lightcast_map.tsv.gz"];
  const exam = (id: string, name: string, objectives: object[]) => ({
    id,
    name,
    body: name.split(" ")[0],
    domains: [{ name: "Software", objectives }],
  });
  const recs = await Promise.all(
    certObjectives.filter(([t]) => /[a-z]/i.test(t)).map(
      async ([title, sub, axis]) => {
        const text = `${title}\nCompTIA A+ Core 1 (CompTIA), Software. ${
          sub.join("; ")
        }`;
        const rec = new Uint8Array(32 + 768 * 4);
        rec.set(
          new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(text),
            ),
          ),
        );
        const v = new Float32Array(768);
        v[axis] = 1;
        rec.set(new Uint8Array(v.buffer), 32);
        return rec;
      },
    ),
  );
  const cache = new Uint8Array(recs.length * recs[0].length);
  recs.forEach((r, i) => cache.set(r, i * r.length));
  const h = await certObjectiveHashes();
  return {
    ...build,
    "build/2_cache.bin": cache,
    "build/3f_lightcast_links.tsv": [
      "ref\tanswer",
      `lightcast:LC3\tsame esco:${ESCO_A}`,
      "lightcast:LC1\tsame onet:tech/microsoft%20excel",
      `lightcast:LC2\tchild esco:${ESCO_B}`,
      "lightcast:LC5\tchild esco:isced-f/02",
      "lightcast:LC6\tchild esco:isced-f/02",
    ].join("\n") + "\n",
    "data/certatlas/exams.json.gz": JSON.stringify([
      exam(
        CERT_EXAM,
        "CompTIA A+ Core 1",
        certObjectives.map(([title, sub]) => ({ title, sub })),
      ),
      exam("adobe-photoshop-acp", "Adobe Photoshop (ACP)", []),
      exam("adobe-illustrator-acp", "Adobe Illustrator (ACP)", []),
    ]),
    "data/lightcast/skills.json": JSON.stringify({
      data: [
        {
          id: "C1",
          name: "CompTIA A+ Core 1 Certification",
          type: { name: "Certification" },
        },
        {
          id: "C2",
          name: "Adobe Photoshop and Illustrator (ACP)",
          type: { name: "Certification" },
        },
        {
          id: "C3",
          name: "Adobe Illustrator Certification",
          type: { name: "Certification" },
        },
        {
          id: "C4",
          name: "Forklift Certification",
          type: { name: "Certification" },
        },
        {
          id: "LC1",
          name: "Spreadsheets",
          type: { name: "Specialized Skill" },
        },
      ],
    }),
    // Objective 9 is gone, so its answer drops.
    "build/3g_certatlas_map.tsv.gz": [
      `certatlas:${CERT_EXAM}/0\t${h[0]} tag esco:${ESCO_B} lightcast:LC2`,
      `certatlas:${CERT_EXAM}/1\t${h[1]} none`,
      `certatlas:${CERT_EXAM}/3\t${h[3]} refused`,
      `certatlas:${CERT_EXAM}/9\t${h[0]} none`,
    ].join("\n") + "\n",
  };
};

Deno.test(
  "certatlas: cached answers become tags and rejections, a certification that names one exam takes its tags, and a gone objective's answer drops",
  early(async () => {
    const { code, stderr, stdout, files } = await runIn(
      "certatlas",
      await certatlasBuild(),
      ["build/3h_certatlas_links.tsv", "build/3g_certatlas_map.tsv.gz"],
      { SKIP_LLM: "1" },
    );
    assertEquals(code, 0, stderr);
    assertEquals(
      files["build/3h_certatlas_links.tsv"],
      [
        "ref\ttargets\treason",
        `certatlas:${CERT_EXAM}/0\tesco:${ESCO_B},lightcast:LC2\t`,
        `certatlas:${CERT_EXAM}/1\t\tcertatlas-none`,
        `certatlas:${CERT_EXAM}/2\t\tno-latin-letter`,
        `certatlas:${CERT_EXAM}/3\t\tclaude-refused`,
        `lightcast:C1\tesco:${ESCO_B},lightcast:LC2\t`,
      ].join("\n") + "\n",
    );
    assert(!files["build/3g_certatlas_map.tsv.gz"].includes("/9\t"), stdout);
    assert(
      stdout.includes(
        "[certatlas] 3 prompts for 4 objectives of 3 exams,",
      ) && stdout.includes("; 5 candidate rows") &&
        stdout.includes(
          "Lightcast certifications: 1 tag the rows of their one exam, 1 name one exam that tagged nothing, 1 name several exams, 1 name none →",
        ),
      stdout,
    );
  }),
);

// The cached answer of objective 0 carries the hash of an older text, so it
// drops: Claude sees the exam, the objective, and the candidates, and picks
// two. Objective 3 has no cached answer, and Claude refuses it twice.
const certatlasAskP = early(async () => {
  const build = await certatlasBuild();
  const h = await certObjectiveHashes();
  build["build/3g_certatlas_map.tsv.gz"] =
    (build["build/3g_certatlas_map.tsv.gz"] as string).replace(
      `certatlas:${CERT_EXAM}/0\t${h[0]} `,
      `certatlas:${CERT_EXAM}/0\t${h[1]} `,
    ).replace(`certatlas:${CERT_EXAM}/3\t${h[3]} refused\n`, "");
  const claude = fakeClaude((_, prompt) =>
    prompt.includes("Objective: Talk to users")
      ? { stop_reason: "refusal", text: "" }
      : { stop_reason: "end_turn", text: '{"tag1":"3","tag2":"1","tag3":"3"}' }
  );
  try {
    const out = await runIn(
      "certatlas",
      build,
      ["build/3g_certatlas_map.tsv.gz"],
      claude.env,
    );
    return { ...out, bodies: claude.bodies };
  } finally {
    await claude.server.shutdown();
  }
});
Deno.test("certatlas: an answer to a changed objective drops; a prompt offers ESCO skills and the child rows under the spine; a reply caches up to three picks, and a refusal caches refused, each with the objective's hash", async () => {
  const { code, stderr, stdout, bodies, files } = await certatlasAskP();
  assertEquals(code, 0, stderr);
  assert(stdout.includes("a changed objective"), stdout);
  const reqs = bodies.flatMap((b) =>
    (JSON.parse(b) as {
      requests: {
        params: {
          messages: { content: string }[];
          output_config: {
            format: {
              schema: { properties: Record<string, { enum: string[] }> };
            };
          };
        };
      }[];
    }).requests.map((r) => r.params)
  ).filter((r) =>
    r.messages[0].content.includes("Objective: Use spreadsheets")
  );
  assertEquals(reqs.length, 1, stderr);
  assertEquals(
    reqs[0].messages[0].content.split("\n\nExam: ")[1],
    [
      "CompTIA A+ Core 1 (CompTIA)",
      "Domain: Software",
      "Objective: Use spreadsheets",
      "Details: Write Excel macros",
      "",
      "Candidates:",
      "1. Use spreadsheets software",
      "2. Microsoft Excel (under Use spreadsheets software)",
      "3. Excel Macros (under Use spreadsheets software)",
      "4. Keep records",
      "5. Communication (under Languages)",
    ].join("\n"),
  );
  const props = reqs[0].output_config.format.schema.properties;
  assertEquals(Object.keys(props), ["tag1", "tag2", "tag3"]);
  assertEquals(props.tag1.enum.slice(0, 2), ["none", "1"]);
  assertEquals(props.tag3.enum.slice(0, 2), ["-", "1"]);
  const h = await certObjectiveHashes();
  assert(
    files["build/3g_certatlas_map.tsv.gz"].includes(
      `certatlas:${CERT_EXAM}/0\t${h[0]} tag lightcast:LC2 esco:${ESCO_B}\n`,
    ) &&
      files["build/3g_certatlas_map.tsv.gz"].includes(
        `certatlas:${CERT_EXAM}/3\t${h[3]} refused\n`,
      ),
    stderr,
  );
});

// A child row whose parent has no row stops the prompt; a Lightcast skill
// with no type name stops the read of the certifications.
const certatlasBadP = [
  (b: Fixture) => {
    b["build/3f_lightcast_links.tsv"] =
      (b["build/3f_lightcast_links.tsv"] as string)
        .replace(
          `lightcast:LC2\tchild esco:${ESCO_B}`,
          `lightcast:LC2\tchild esco:${ESCO_G}`,
        );
  },
  (b: Fixture) => {
    b["data/lightcast/skills.json"] = JSON.stringify({
      data: [{ id: "C9", name: "Typeless" }],
    });
  },
].map((edit) =>
  early(async () => {
    const build = await certatlasBuild();
    edit(build);
    return runIn("certatlas", build, [], { SKIP_LLM: "1" });
  })
);
Deno.test("certatlas: a child row with no parent row, or a Lightcast skill with no type name, stops the stage", async () => {
  const [orphan, typeless] = await Promise.all(certatlasBadP.map((p) => p()));
  assertEquals(orphan.code, 1, orphan.stderr);
  assert(
    orphan.stderr.includes(
      `build/3f_lightcast_links.tsv: expected a row of build/1_skills.tsv for esco:${ESCO_G}, the parent of lightcast:LC2, received none. The files come from different runs: Run: deno run -A pipeline.ts lightcast`,
    ),
    orphan.stderr,
  );
  assertEquals(typeless.code, 1, typeless.stderr);
  assert(
    typeless.stderr.includes(
      'data/lightcast/skills.json: expected each skill with a type name, received {"id":"C9","name":"Typeless"}. Re-download it: deno run -A data/download.ts',
    ),
    typeless.stderr,
  );
});

// Stage downward: four ESCO skills, a group, the O*NET elements Mathematics
// and Persuasion, a Lightcast row under one skill, and school standards. The
// nearest standard with a subject to Mathematics is Multiply fractions (CSP
// Math), so Mathematics bridges to math; the nearest to Persuasion is a health
// standard, so Persuasion bridges to none. Calculate dosages has Mathematics
// as a topic, and Keep records inherits it through its parent. Give
// medication safely (CSP Career Education) and Prepare prescriptions (an
// OpenSALT CTE framework) are CTE; Recite a prayer (CSP subject "Religion")
// and Count objects (an Oak unit with no subject) have no known subject;
// Addition has no ref: none is a candidate. The cached answer of Calculate
// dosages carries an old hash, the one of Keep records the hash of prompt
// version 1, and the one of Tolerate stress names a gone standard, so the
// three ask again; Claude refuses Tolerate stress twice. Play with blocks is
// pre-K only and Note keeping has an ESCO concept: no candidates. Set titles:
// Balance equations sits in Quebec's domain "Mathematics, Science and
// Technology" and is chemistry, so the O*NET element Chemistry bridges to
// science; Cook a meal is an Ontario food course (CTE) in "Social Science and
// Humanities"; Share toys is a "Social Emotional" early-learning set with no
// known subject. Vectors: [axis, weight] pairs; axis 0 is mathematics, axis 1
// is medicine, axis 20 is chemistry.
const ESCO_N = "00000000-0000-0000-0000-000000000010";
// tokenSig drops one-digit words, so the fillers differ by a word.
const FILLERS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
type DownwardRow = [string, string, string, string, string, string, [
  number,
  number,
][]];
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
  ["persuasion", "Persuasion", "", "onet:skill", "onet:2.B.3.a", "\t", [[
    7,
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
  [
    "multiply-fractions",
    "Multiply fractions",
    "",
    "csp,grade:05",
    "csp:SM/m1",
    "\t",
    [[0, 1]],
  ],
  [
    "use-ratios",
    "Use ratios",
    "Compare two quantities.",
    "learningcommons:standard,grade:06",
    "learningcommons:n1",
    "\t",
    [[0, 1], [1, 0.5]],
  ],
  // A math standard that restates the skill: first by the skill's embedding,
  // third by the sum of the skill's and the element's.
  [
    "compute-doses",
    "Compute medicine doses",
    "",
    "csp,grade:07",
    "csp:SM/m3",
    "\t",
    [[0, 0.2], [1, 1]],
  ],
  [
    "count-objects",
    "Count objects",
    "",
    "oak:count-objects,grade:K",
    "oak:count-objects",
    "\t",
    [[0, 0.5], [1, 1]],
  ],
  [
    "pay-with-coins",
    "Pay with coins",
    "",
    "bncc:objective,bncc:subject:mathematics,grade:03",
    "bncc:EF03MA01",
    "\t",
    [[1, 1]],
  ],
  [
    "write-an-essay",
    "Write an essay",
    "",
    "csp,grade:09,grade:10",
    "csp:SE/e1",
    "\t",
    [[0, 0.6], [1, 0.5]],
  ],
  // The statement of Multiply fractions in another state's set, worded with
  // a stopword: one candidate with it.
  [
    "multiply-the-fractions",
    "Multiply the fractions",
    "",
    "csp,grade:05",
    "csp:SM/m2",
    "\t",
    [[0, 1], [2, 0.3]],
  ],
  // Six fillers in a set with no normalizedSubject, whose subject reads
  // "English Language Arts": the first five fill the 10 slots.
  ...Array.from({ length: 6 }, (_, n): DownwardRow => [
    `filler-${n + 1}`,
    `Filler ${FILLERS[n]}`,
    "",
    "csp,grade:07",
    `csp:SX/f${n + 1}`,
    "\t",
    [[1, 1], [10 + n, 0.1 * (n + 1)]],
  ]),
  [
    "play-with-blocks",
    "Play with blocks",
    "",
    "csp,grade:PK",
    "csp:SM/p1",
    "\t",
    [[0, 1], [1, 0.5]],
  ],
  [
    "note-keeping",
    "Note keeping",
    "",
    "esco:knowledge,grade:05",
    `esco:${ESCO_N}`,
    "\t",
    [[8, 1], [1, 0.1]],
  ],
  [
    "give-medication-safely",
    "Give medication safely",
    "",
    "csp,grade:11",
    "csp:SC/c1",
    "\t",
    [[1, 1]],
  ],
  [
    "prepare-prescriptions",
    "Prepare prescriptions",
    "",
    "opensalt,grade:10",
    "opensalt:os-1",
    "\t",
    [[1, 1], [0, 0.05]],
  ],
  [
    "refuse-peer-pressure",
    "Refuse peer pressure",
    "",
    "csp,grade:06",
    "csp:SH/h1",
    "\t",
    [[7, 1]],
  ],
  [
    "recite-a-prayer",
    "Recite a prayer",
    "",
    "csp,grade:03",
    "csp:SR/r1",
    "\t",
    [[1, 1], [5, 0.05]],
  ],
  ["addition", "Addition", "", "foundation,grade:K", "", "\t", [[0, 1], [
    1,
    0.3,
  ]]],
  [
    "balance-equations",
    "Balance equations",
    "",
    "csp,grade:10",
    "csp:SQ/q1",
    "\t",
    [[20, 1]],
  ],
  ["cook-a-meal", "Cook a meal", "", "csp,grade:10", "csp:SF/o1", "\t", [[
    21,
    1,
  ]]],
  ["share-toys", "Share toys", "", "csp,grade:K", "csp:SS/s1", "\t", [[
    22,
    1,
  ]]],
];
const downwardHashOf = (id: string, elements: string[]) => {
  const r = downwardRows.find((x) => x[0] === id)!;
  return downwardHash({ title: r[1], description: r[2], elements });
};
const downwardBuild = async (): Promise<Fixture> => {
  const emb = new Float32Array(downwardRows.length * 768);
  downwardRows.forEach(([, , , , , , v], i) => {
    for (const [axis, w] of v) emb[i * 768 + axis] = w;
  });
  const set = (
    id: string,
    normalizedSubject: string | null,
    subject = "",
    title = "Grade 5",
  ) =>
    JSON.stringify({
      id,
      normalizedSubject,
      subject,
      title,
      document: { title: "State standards" },
      standards: {},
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
    "data/csp/SM.json.gz": set("SM", "Math"),
    "data/csp/SE.json.gz": set("SE", "English"),
    "data/csp/SX.json.gz": set("SX", null, "English Language Arts (2021-)"),
    "data/csp/SC.json.gz": set("SC", "Career Education"),
    "data/csp/SH.json.gz": set("SH", "Health"),
    "data/csp/SR.json.gz": set("SR", null, "Religion"),
    "data/csp/SQ.json.gz": set(
      "SQ",
      null,
      "Mathematics, Science and Technology",
      "Secondary – Cycle 2 – Progression of Learning - Chemistry (2011)",
    ),
    "data/csp/SF.json.gz": set(
      "SF",
      null,
      "Social Science and Humanities",
      "Grade 10 - Food and Nutrition HFN2O (2013)",
    ),
    "data/csp/SS.json.gz": set(
      "SS",
      null,
      "Early Learning (2018-)",
      "Social Emotional Development",
    ),
    "data/opensalt/nc.json": JSON.stringify({
      CFDocument: { title: "North Carolina CTE Standards" },
      CFItems: [{ identifier: "os-1" }],
    }),
    "data/learningcommons/graph.jsonl.gz": await lcExtractOf(
      ["Knowledge Graph is provided by Learning Commons under the CC BY-4.0 license. Utah Mathematics standards provided by Utah State Board of Education."],
      [lcItem("n1", "Use ratios")],
    ),
    "data/oak/index.json.gz": OAK_EMPTY,
    "build/3i_downward_map.tsv.gz": [
      `esco:${ESCO_A}\t00000000 tag csp:SM/m1`,
      `esco:${ESCO_B}\t${v1} tag csp:SM/m1`,
      `esco:${ESCO_H}\t${await downwardHashOf("lift-heavy-loads", [])} none`,
      `esco:${ESCO_D}\t${await downwardHashOf(
        "tolerate-stress",
        [],
      )} tag csp:SM/gone`,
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
Deno.test('downward: CTE, unknown-subject, and refless standards leave the pool; a set title decodes past a mixed domain, a food course code, and a bare "social"; an O*NET element bridges to an academic subject of its nearest standards, or to none; tier 1 queries with the skill plus the element, tier 2 with the skill, one candidate per statement, in 10 full slots; a new prompt version, a changed skill, or a gone standard asks again; links name the picked rows, and whether one sits in a bridged subject', async () => {
  const { code, stderr, stdout, bodies, files } = await downwardP();
  assertEquals(code, 0, stderr);
  for (
    const line of [
      "[downward] pool: 14 of 21 school standards; out: 3 CTE only, 3 with no known subject, 1 with no ref",
      "[downward] bridge: Mathematics → math (1 of 1)",
      "[downward] bridge: Persuasion → none",
      "[downward] bridge: Chemistry → science (1 of 1)",
    ]
  ) assert(stdout.includes(line), `${line}\n${stdout}`);
  const reqs = bodies.flatMap((b) =>
    (JSON.parse(b) as {
      requests: {
        params: {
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
      ])} tag csp:SM/m1 learningcommons:n1\n`,
      `esco:${ESCO_B}\t${await downwardHashOf("keep-records", [
        "Mathematics",
      ])} tag learningcommons:n1 csp:SM/m1\n`,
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

Deno.test("certLinks: a certification links to the one exam whose whole name or specific part its name matches, or whose acronym its acronym matches", () => {
  const exams = [
    {
      id: "aacn-cfrn",
      name: "CFRN — Certified Flight Registered Nurse",
      body: "AACN",
    },
    {
      id: "ccrn-adult",
      name: "CCRN — Adult Critical Care Registered Nurse",
      body: "AACN",
    },
    {
      id: "psi-contractor-hvac",
      name: "PSI Contractor License Exam — HVAC",
      body: "NASCLA",
    },
    {
      id: "nha-ccma",
      name: "CCMA (Certified Clinical Medical Assistant) Exam — NHA",
      body: "NHA",
    },
    {
      id: "sap-ea",
      name: "SAP Certified Professional — SAP Enterprise Architect",
      body: "SAP",
    },
    { id: "cisco-ccna-200-301", name: "CCNA", body: "Cisco" },
    { id: "rics-apc-pm", name: "APC — Project Management", body: "RICS" },
    { id: "comptia-linux", name: "CompTIA Linux+", body: "CompTIA" },
    { id: "iicrc-crt", name: "Color Repair Technician (CRT)", body: "IICRC" },
    {
      id: "bicsi-rcdd",
      name: "BICSI Registered Communications Distribution Designer (RCDD)",
      body: "BICSI",
    },
  ];
  const certs = [
    { ref: "lightcast:A", name: "Certified Flight Registered Nurse (CFRN)" },
    { ref: "lightcast:B", name: "Acute Care Nursing Certification (CCRN)" },
    { ref: "lightcast:C", name: "HVAC Certification" },
    { ref: "lightcast:D", name: "NHA Certified" },
    { ref: "lightcast:E", name: "SAP Certified Professional" },
    {
      ref: "lightcast:F",
      name: "Cisco Certified Network Associate (CCNA) Wireless",
    },
    { ref: "lightcast:G", name: "Project Management Certification" },
    { ref: "lightcast:H", name: "CompTIA Linux+" },
    { ref: "lightcast:I", name: "Communications Distribution Designer (RCDD)" },
    { ref: "lightcast:J", name: "Certified Respiratory Therapist (CRT)" },
  ];
  assertEquals(
    certLinks(certs, exams).map((c) => [c.ref, c.exams]),
    [
      ["lightcast:A", ["aacn-cfrn"]],
      ["lightcast:B", []],
      ["lightcast:C", []],
      ["lightcast:D", []],
      ["lightcast:E", []],
      ["lightcast:F", []],
      ["lightcast:G", []],
      ["lightcast:H", ["comptia-linux"]],
      ["lightcast:I", ["bicsi-rcdd"]],
      ["lightcast:J", []],
    ],
  );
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
    ["dig", "Dig", "digcomp:level:advanced"],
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

// Column `i` of build/4_difficulty.tsv by skill id: 1 is the band, 2 the raw.
const difficultyCol = (files: Record<string, string>, i: number) =>
  new Map(
    files["build/4_difficulty.tsv"].split("\n").slice(1).filter((l) => l)
      .map((l) => l.split("\t")).map((c) => [c[0], Number(c[i])]),
  );

Deno.test(
  "difficulty: a seed prereq sits in a lower band, and only grades and Khan anchor",
  early(async () => {
    const { code, stderr, files } = await runIn(
      "difficulty",
      difficultyBuild(),
      [
        "build/4_difficulty.tsv",
        "build/4_stats.json",
      ],
    );
    assertEquals(code, 0, stderr);
    // A job zone and a DigComp level ("dig") anchor nothing.
    assertEquals(JSON.parse(files["build/4_stats.json"]).anchors, {
      grade: 2,
      khan: 2,
      total: 4,
    });
    const band = difficultyCol(files, 1);
    assert(
      band.get("pre")! < band.get("dep")!,
      `seed prereq band ${band.get("pre")} is not below dependent band ${
        band.get("dep")
      }`,
    );
  }),
);

Deno.test(
  "difficulty: an anchored skill sits in its anchor's band, whatever its neighbors",
  early(async () => {
    // Two twin pairs: each pair shares one vector, and the grades run in
    // opposite id order. kNN blends a pair, and PAV pools one of them.
    const twins = [["twin-a", "1"], ["twin-b", "12"], ["twin-c", "12"], [
      "twin-d",
      "1",
    ]];
    const build = difficultyBuild();
    const old = new Float32Array(
      (build["build/2_embeddings.bin"] as Uint8Array).slice().buffer,
    );
    const n = old.length / 768;
    const emb = new Float32Array((n + 4) * 768);
    emb.set(old);
    twins.forEach((_, k) => emb[(n + k) * 768 + 700 + (k >> 1)] = 1);
    build["build/2_embeddings.bin"] = new Uint8Array(emb.buffer);
    build["build/2_ids.tsv"] += twins.map(([id]) => id).join("\n") + "\n";
    build["build/3b_tagged_deduped.tsv"] += twins.map(([id, g]) =>
      [id, id, "", "foundation", `grade:${g}`, "", "", "", "", ""].join("\t")
    ).join("\n") + "\n";
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_difficulty.tsv",
    ]);
    assertEquals(code, 0, stderr);
    const band = difficultyCol(files, 1);
    // Grade 1 is difficulty 2, band 3; grade 12 is 13, band 14.
    assertEquals(
      twins.map(([id]) =>
        band.get(id)
      ),
      [3, 14, 14, 3],
    );
  }),
);

Deno.test(
  "difficulty: a workplace skill takes its band from the school anchors near it",
  early(async () => {
    // do-the-budget, an O*NET task of job zone 3, shares grade-low's vector.
    const build = difficultyBuild();
    const emb = new Float32Array(
      (build["build/2_embeddings.bin"] as Uint8Array).slice().buffer,
    );
    const budget = 4;
    emb.fill(0, budget * 768, (budget + 1) * 768);
    emb[budget * 768] = 1;
    build["build/2_embeddings.bin"] = new Uint8Array(emb.buffer);
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_difficulty.tsv",
    ]);
    assertEquals(code, 0, stderr);
    const band = difficultyCol(files, 1);
    assertEquals(band.get("do-the-budget"), 3);
    // grade-low keeps its own band: grade 1 is band 3.
    assertEquals(band.get("grade-low"), 3);
  }),
);

Deno.test(
  "difficulty: a skill tagged K to 12 sets no anchor",
  early(async () => {
    const build = difficultyBuild();
    const old = new Uint8Array(build["build/2_embeddings.bin"] as Uint8Array);
    const emb = new Float32Array(old.length / 4 + 768);
    emb.set(new Float32Array(old.slice().buffer));
    emb[emb.length - 1] = 1;
    build["build/2_embeddings.bin"] = new Uint8Array(emb.buffer);
    build["build/2_ids.tsv"] += "every-grade\n";
    build["build/3b_tagged_deduped.tsv"] +=
      "every-grade\tEvery grade\t\tfoundation\tgrade:K,grade:6,grade:12\t\t\t\t\t\n";
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_difficulty.tsv",
      "build/4_stats.json",
    ]);
    assertEquals(code, 0, stderr);
    const stats = JSON.parse(files["build/4_stats.json"]);
    // Only grade-low and grade-high anchor on a grade.
    assertEquals([stats.anchors.grade, stats.grade_anchored_skills], [2, 2]);
    assert(difficultyCol(files, 1).get("every-grade")! > 2);
  }),
);

Deno.test(
  "difficulty: an expert seed claims its bands before a course seed",
  early(async () => {
    // The course pair wants a below grade-low (band 3); the Khan pair wants a
    // above grade-high (band 14). Only one fits, and the course pair yields.
    const { code, stderr, files } = await runIn("difficulty", {
      ...difficultyBuild(),
      "build/1e_seed_edges.tsv": seedHeader +
        "a\tgrade-low\tcourses\t1.00\t0\t0\ngrade-high\ta\tkhan\t1.00\t0\t0\n",
    }, ["build/4_difficulty.tsv", "build/4_stats.json"]);
    assertEquals(code, 0, stderr);
    assertGreater(difficultyCol(files, 1).get("a")!, 14);
    assertEquals(
      JSON.parse(files["build/4_stats.json"]).seed_anchor_conflicts_by_source,
      { courses: 1 },
    );
    assertEquals(
      JSON.parse(files["build/4_stats.json"]).seed_anchor_conflict_samples,
      { courses: ["a(~11) > grade-low(3)"] },
    );
  }),
);

const withSeeds = (pairs: string[][]): Fixture => ({
  ...difficultyBuild(),
  "build/1e_seed_edges.tsv": seedHeader +
    pairs.map(([a, b]) => `${a}\t${b}\tkhan\t1.00\t0\t0\n`).join(""),
});

Deno.test(
  "difficulty: a seed chain is ordered in any seed order",
  early(async () => {
    await Promise.all(
      [[["a", "b"], ["b", "c"]], [["b", "c"], ["a", "b"]]].map(
        async (pairs) => {
          const { code, stderr, files } = await runIn(
            "difficulty",
            withSeeds(pairs),
            ["build/4_difficulty.tsv"],
          );
          assertEquals(code, 0, stderr);
          const band = difficultyCol(files, 1);
          assert(
            band.get("a")! < band.get("b")! && band.get("b")! < band.get("c")!,
            `chain bands a=${band.get("a")} b=${band.get("b")} c=${
              band.get("c")
            }`,
          );
        },
      ),
    );
  }),
);

Deno.test(
  "difficulty: an unanchored seed chain of 22 skills drops one pair, not all",
  early(async () => {
    const ids = Array.from({ length: 22 }, (_, i) => `chain-${i}`);
    const { code, stderr, files } = await runIn(
      "difficulty",
      withSeeds(ids.slice(1).map((d, i) => [ids[i], d])),
      ["build/4_difficulty.tsv", "build/4_stats.json"],
    );
    assertEquals(code, 0, stderr);
    assertEquals(
      JSON.parse(files["build/4_stats.json"]).seed_anchor_conflicts,
      1,
    );
    const band = difficultyCol(files, 1);
    const inverted = ids.slice(1).filter((d, i) =>
      i !== 19 && band.get(ids[i])! >= band.get(d)!
    );
    assertEquals(inverted, []);
  }),
);

Deno.test(
  "difficulty: a seed pair of two anchors in one band is a tie, not a conflict",
  early(async () => {
    const build = withSeeds([["grade-low", "a"]]);
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string)
        .replace("a\tA\t\tfoundation\t\t", "a\tA\t\tfoundation\tgrade:1\t");
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_stats.json",
    ]);
    assertEquals(code, 0, stderr);
    const s = JSON.parse(files["build/4_stats.json"]);
    assertEquals([s.seed_anchor_ties, s.seed_anchor_conflicts], [1, 0]);
  }),
);

Deno.test(
  "difficulty: a failed seed pair whose dependent's grades reach the prereq's anchor is a tie",
  early(async () => {
    // a anchors at K (band 1) below grade-low (band 2), but its grade 2 tag
    // reaches band 3.
    const build = withSeeds([["grade-low", "a"]]);
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string)
        .replace(
          "a\tA\t\tfoundation\t\t",
          "a\tA\t\tfoundation\tgrade:K,grade:2\t",
        );
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_stats.json",
    ]);
    assertEquals(code, 0, stderr);
    const s = JSON.parse(files["build/4_stats.json"]);
    assertEquals([s.seed_anchor_ties, s.seed_anchor_conflicts], [1, 0]);
  }),
);

Deno.test(
  "difficulty: a seed dependent anchored at the lowest band drops the pair",
  early(async () => {
    const build = withSeeds([["pre", "dep"]]);
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string)
        .replace(
          "dep\tDep\t\tfoundation\t\t",
          "dep\tDep\t\tfoundation\tgrade:PK\t",
        );
    const { code, stderr, files } = await runIn("difficulty", build, [
      "build/4_difficulty.tsv",
      "build/4_stats.json",
    ]);
    assertEquals(code, 0, stderr);
    assertEquals(difficultyCol(files, 1).get("dep"), 1);
    assertEquals(
      JSON.parse(files["build/4_stats.json"]).seed_anchor_conflicts,
      1,
    );
  }),
);

Deno.test(
  "difficulty: a seed self-loop or unknown id stops the stage",
  early(async () => {
    await Promise.all(
      [[["a", "a"]], [["a", "ghost"]]].map(async (pairs) => {
        const { code, stderr } = await runIn(
          "difficulty",
          withSeeds(pairs),
          [],
        );
        assert(code !== 0, `seeds ${JSON.stringify(pairs)} exit 0`);
        assert(
          /self-loop|not in build\/3b_tagged_deduped/.test(stderr),
          stderr,
        );
      }),
    );
  }),
);

Deno.test(
  "difficulty: a seed cycle is skipped and counted, and a seed never moves an anchored skill",
  early(async () => {
    const outs = ["build/4_difficulty.tsv", "build/4_stats.json"];
    const [cycle, conflict, none, chain, anchoredChain] = await Promise.all([
      runIn("difficulty", withSeeds([["a", "b"], ["b", "a"]]), outs),
      runIn("difficulty", withSeeds([["grade-high", "grade-low"]]), outs),
      runIn("difficulty", withSeeds([]), outs),
      runIn(
        "difficulty",
        withSeeds([["grade-high", "a"], ["a", "grade-low"]]),
        outs,
      ),
      runIn("difficulty", withSeeds([["grade-high", "a"], ["a", "b"]]), outs),
    ]);
    assertEquals(anchoredChain.code, 0, anchoredChain.stderr);
    const band = difficultyCol(anchoredChain.files, 1);
    assert(
      band.get("grade-high")! < band.get("a")! &&
        band.get("a")! < band.get("b")!,
      `chain bands grade-high=${band.get("grade-high")} a=${band.get("a")} b=${
        band.get("b")
      }`,
    );
    assertEquals(
      difficultyCol(anchoredChain.files, 2).get("a"),
      difficultyCol(none.files, 2).get("a"),
      "a seed moved a raw value",
    );
    // The first pair fits, so only the second pair drops.
    assertEquals(chain.code, 0, chain.stderr);
    assertEquals(
      JSON.parse(chain.files["build/4_stats.json"]).seed_anchor_conflicts,
      1,
    );
    assertEquals(cycle.code, 0, cycle.stderr);
    const stats = (r: typeof cycle) =>
      JSON.parse(r.files["build/4_stats.json"]);
    assertEquals(stats(cycle).seed_cycle_pairs, 2);
    assertEquals(conflict.code, 0, conflict.stderr);
    assertEquals(stats(conflict).seed_anchor_conflicts, 1);
    assertEquals(stats(conflict).seed_pairs, 1);
    assertEquals(stats(chain).seed_pairs, 2);
    assertEquals(
      difficultyCol(chain.files, 2).get("a"),
      difficultyCol(none.files, 2).get("a"),
      "a dropped seed pair moved a raw value",
    );
    assertEquals(stats(none).seed_anchor_conflicts, 0);
    assertEquals(stats(none).seed_cycle_pairs, 0);
    const [moved, kept] = [conflict, none].map((r) =>
      difficultyCol(r.files, 1)
    );
    assertEquals(moved.get("grade-high"), kept.get("grade-high"));
    assertEquals(moved.get("grade-low"), kept.get("grade-low"));
  }),
);

// Stage list over a temp data dir whose OpenSALT folder holds only `items`.
const listOpensalt = async (items: Record<string, string>[]) => {
  const dir = listDir("opensalt");
  Deno.writeTextFileSync(
    `${dir}/data/opensalt/a.json`,
    // Each CFItem has an identifier, its ref.
    JSON.stringify({
      CFDocument: { title: "T" },
      CFItems: items.map((it, i) => ({ identifier: `i${i}`, ...it })),
    }),
  );
  const out = await run(["list"], dir, LIST_BOUND_MS);
  const stdout = new TextDecoder().decode(out.stdout);
  const stderr = new TextDecoder().decode(out.stderr);
  const rows = out.success
    ? Deno.readTextFileSync(`${dir}/build/1_skills.tsv`).split("\n").filter((
      l,
    ) => l).map((l) => l.split("\t"))
    : [];
  const titles = rows.map((c) => c[1]);
  const ids = rows.map((c) => c[0]);
  Deno.removeSync(dir, { recursive: true });
  return { code: out.code, stdout, stderr, titles, ids };
};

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
  "list: an empty CSP folder stops the stage and names csp",
  early(async () => {
    const dir = listDir("csp");
    for (const f of Deno.readDirSync(`${dir}/data/csp`)) {
      Deno.removeSync(`${dir}/data/csp/${f.name}`);
    }
    const out = await run(["list"], dir, LIST_BOUND_MS);
    const stderr = new TextDecoder().decode(out.stderr);
    Deno.removeSync(dir, { recursive: true });
    assert(out.code !== 0, "exit 0 with no CSP rows");
    assert(stderr.includes("received 0 from csp"), stderr);
  }),
);

Deno.test(
  "list: a CSP set that is not English takes its translations, and a missing one stops the stage",
  early(async () => {
    const set = await gzip(JSON.stringify({
      id: "SETFR",
      educationLevels: ["09"],
      standards: {
        a: { id: "STA", description: "Décrire les façons d'obtenir une cote" },
        b: { id: "STB", description: "Expliquer le rôle des banques" },
      },
    }));
    const runWith = async (translations: string) => {
      const dir = listDir("csp");
      for (const f of Deno.readDirSync(`${dir}/data/csp`)) {
        Deno.removeSync(`${dir}/data/csp/${f.name}`);
      }
      Deno.writeFileSync(`${dir}/data/csp/SETFR.json.gz`, set);
      Deno.writeTextFileSync(`${dir}/build/1h_csp_english.tsv`, "SETFR\tno\n");
      Deno.writeTextFileSync(`${dir}/build/1i_csp_translate.tsv`, translations);
      const out = await run(["list"], dir, LIST_BOUND_MS);
      const titles = out.success
        ? Deno.readTextFileSync(`${dir}/build/1_skills.tsv`).split("\n").map((
          l,
        ) => l.split("\t")).filter((c) => c[3] === "csp").map((c) => c[1])
        : [];
      Deno.removeSync(dir, { recursive: true });
      return {
        code: out.code,
        stderr: new TextDecoder().decode(out.stderr) +
          new TextDecoder().decode(out.stdout).split("\n").filter((l) =>
            l.includes("csp:")
          ).join("\n"),
        titles,
      };
    };
    const [good, missing] = await Promise.all([
      runWith(
        "STA\tCompare three ways to get a credit rating\nSTB\tCompare the roles of banks and credit unions\n",
      ),
      runWith("STA\tCompare three ways to get a credit rating\n"),
    ]);
    assertEquals(good.code, 0, good.stderr);
    assertEquals(good.titles.sort(), [
      "Compare the roles of banks and credit unions",
      "Compare three ways to get a credit rating",
    ]);
    assert(missing.code !== 0, "exit 0 with a missing translation");
    assert(
      missing.stderr.includes("CSP standard STB of set SETFR") &&
        missing.stderr.includes("expected an English translation"),
      missing.stderr,
    );
  }),
);

const exam = (over: Record<string, unknown> = {}, objective: unknown = {
  title: "Security controls",
  sub: [],
}) => ({
  id: "x1",
  name: "X1",
  body: "Body",
  domains: [{ name: "D", objectives: [objective] }],
  ...over,
});

Deno.test(
  "certatlas: a bad Cert Atlas file stops the stage and names the exam",
  early(async () => {
    const cases: [string, Uint8Array | Promise<Uint8Array>, string[]][] = [
      ["not json", gzip("{"), ["certatlas/exams.json.gz", "expected JSON"]],
      [
        "domains not an array",
        gzip(JSON.stringify([exam({ domains: "none" })])),
        ["exam x1 domains", "expected an array", '"none"'],
      ],
      [
        "objective title not a string",
        gzip(JSON.stringify([exam({}, { title: 7, sub: [] })])),
        ["exam x1 domains[0] objectives[0] title", "non-empty string"],
      ],
      [
        "sub not strings",
        gzip(JSON.stringify([exam({}, { title: "T one", sub: [3] })])),
        ["objectives[0] sub[0]", "non-empty string"],
      ],
      [
        "id with a slash",
        gzip(JSON.stringify([exam({ id: "x/1" })])),
        ["exam 0 id", "expected distinct ids with no space", '"x/1"'],
      ],
    ];
    await Promise.all(cases.map(async ([name, bytes, wants]) => {
      const r = await runIn("certatlas", {
        "data/certatlas/exams.json.gz": await bytes,
      });
      assert(r.code !== 0, `${name}: exit 0`);
      for (const w of wants) {
        assert(r.stderr.includes(w), `${name}: no "${w}" in ${r.stderr}`);
      }
      assert(!r.stderr.includes("TypeError"), `${name}: ${r.stderr}`);
    }));
  }),
);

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

// Straße and Strasse differ as titles but fold to one 80-char slug.
const LONG =
  "Explain careful classroom experiments compare observed predicted results";

Deno.test(
  "list: OpenSALT blocks split words, non-Latin titles fold or drop, a script stops the stage",
  early(async () => {
    const [ok, bad] = await Promise.all([
      listOpensalt([
        {
          fullStatement:
            "<p>Add fractions</p><p>with unlike denominators correctly</p>",
        },
        { fullStatement: "Spell Straße correctly in writing" },
        { fullStatement: "Spell Søren correctly in writing" },
        { fullStatement: "Spell Łódź correctly in writing" },
        { fullStatement: "Spell Iğdır ılık correctly in writing" },
        { fullStatement: "日本語の 標準を学ぶ ことができる" },
        { fullStatement: "日本語の 別の標準を学ぶ ことができる" },
        { fullStatement: `${LONG} Straße` },
        { fullStatement: `${LONG} Strasse` },
        { fullStatement: "I can I can examine effects of viruses on health" },
        { fullStatement: "TEI2.J.10.f: identify food hazards for infants" },
      ]),
      listOpensalt([{
        identifier: "x1",
        fullStatement: "Solve <script>alert(1)</script>equations well",
      }]),
    ]);
    assertEquals(ok.code, 0, ok.stderr);
    assert(
      ok.titles.includes("Add fractions with unlike denominators correctly"),
      `blocks glued: ${JSON.stringify(ok.titles)}`,
    );
    for (
      const t of [
        "Examine effects of viruses on health",
        "Identify food hazards for infants",
      ]
    ) assert(ok.titles.includes(t), `lead kept: ${JSON.stringify(ok.titles)}`);
    for (const w of ["strasse", "soren", "lodz", "igdir-ilik"]) {
      assert(
        ok.ids.includes(`spell-${w}-correctly-in-writing`),
        `no id for ${w}`,
      );
    }
    assert(
      /dropped 2 titles with an empty key/.test(ok.stdout),
      `no drop count in stdout: ${ok.stdout.slice(-400)}`,
    );
    const long = ok.ids.filter((_, i) => ok.titles[i].startsWith(LONG));
    assertEquals(long.length, 2, `long ids: ${JSON.stringify(long)}`);
    assertEquals(new Set(long).size, 2, `long ids collide: ${long}`);
    for (const id of long) {
      assert(
        id.length <= 80 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id),
        `bad long id (expected at most 80 chars, a slug): ${id}`,
      );
    }
    assertEquals(bad.code, 1);
    assert(
      /a\.json item x1: expected statement markup, received a <script> element/
        .test(bad.stderr),
      bad.stderr.slice(-400),
    );
  }),
);

Deno.test(
  "difficulty: a seed prereq in a high topic still lands below its dependent",
  early(async () => {
    const S: [string, number, string, string][] = [
      ["khan-low", 0, "", ""],
      ["khan-high", 1, "", ""],
      ["h1", 2, "grade:12", "hi"],
      ["h2", 3, "grade:12", "hi"],
      ["h3", 4, "grade:12", "hi"],
      ["l1", 5, "grade:K", "lo"],
      ["l2", 6, "grade:K", "lo"],
      ["l3", 7, "grade:K", "lo"],
      ["p", 2, "", "hi"],
      ["d", 2, "", "lo"],
      ["do-the-budget", 2, "", ""],
    ];
    const emb = new Float32Array(S.length * 768);
    S.forEach((s, i) => emb[i * 768 + s[1]] = 1);
    const { code, stderr, files } = await runIn("difficulty", {
      ...difficultyBuild(),
      "build/3b_tagged_deduped.tsv": [
        TAGGED_HEAD,
        ...S.map(([id, , tags, top]) =>
          [
            id,
            id === "do-the-budget" ? "Do the budget." : id.replace(/-/g, " "),
            "",
            "opensalt",
            tags,
            "",
            top,
            "",
            "",
            "",
          ].join("\t")
        ),
      ].join("\n") + "\n",
      "build/2_ids.tsv": S.map((s) => s[0]).join("\n") + "\n",
      "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      "build/1e_seed_edges.tsv": seedHeader + "p\td\tkhan\t1.00\t0\t0\n",
    }, ["build/4_difficulty.tsv"]);
    assertEquals(code, 0, stderr);
    const band = difficultyCol(files, 1);
    assert(
      band.get("p")! < band.get("d")!,
      `p band ${band.get("p")} is not below d band ${band.get("d")}`,
    );
  }),
);

Deno.test(
  "difficulty: a seed never raises a grade-anchored dependent",
  early(async () => {
    // Shared embeddings make kNN smoothing pull grade-low and grade-high together.
    const same = (pairs: string[][]) => {
      const build = withSeeds(pairs);
      const n = (build["build/2_ids.tsv"] as string).trim().split("\n").length;
      const emb = new Float32Array(768 * n);
      for (let i = 0; i < n; i++) emb[i * 768 + (i === 1 ? 0 : i)] = 1;
      build["build/2_embeddings.bin"] = new Uint8Array(emb.buffer);
      return build;
    };
    const outs = ["build/4_difficulty.tsv"];
    const [seeded, none] = await Promise.all([
      runIn("difficulty", same([["grade-low", "grade-high"]]), outs),
      runIn("difficulty", same([]), outs),
    ]);
    assertEquals(seeded.code, 0, seeded.stderr);
    for (const col of [1, 2]) {
      assertEquals(
        difficultyCol(seeded.files, col).get("grade-high"),
        difficultyCol(none.files, col).get("grade-high"),
      );
    }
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

Deno.test("digcompSeedEdges: each level of a competence is a prereq of the next; a level tag alone throws", async () => {
  const { digcompSeedEdges } = await import("./sources.ts");
  const t = (comp: string, level: string) =>
    `digcomp:outcome,digcomp:competence:${comp},digcomp:level:${level}`;
  const edges = digcompSeedEdges([
    { id: "a1", tags: t("search", "basic") },
    { id: "a2", tags: t("search", "basic") },
    { id: "b1", tags: t("search", "intermediate") },
    { id: "c1", tags: t("search", "highly-advanced") },
    { id: "x1", tags: t("privacy", "basic") },
    { id: "x2", tags: t("privacy", "intermediate") },
    // A merge at two levels sits at the lower one.
    { id: "x3", tags: `${t("privacy", "advanced")},digcomp:level:basic` },
    { id: "plain", tags: "grade:3" },
  ]);
  // No advanced outcome of "search": intermediate and highly advanced stay
  // apart, as DigComp orders only adjacent levels.
  assertEquals(edges.map((e) => `${e.src}>${e.dst}`), [
    "a1>b1",
    "a2>b1",
    "x1>x2",
    "x3>x2",
  ]);
  let msg = "";
  try {
    digcompSeedEdges([{ id: "y", tags: "digcomp:level:basic" }]);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(msg.includes("digcomp:competence:*"), msg);
});

Deno.test("oakThreadPairs: a unit precedes the next unit of each of its threads; options pair each way", async () => {
  const { oakThreadPairs } = await import("./sources.ts");
  const pairs = oakThreadPairs([
    [
      { slugs: ["a"], threads: ["number"] },
      { slugs: ["b"], threads: ["shape"] },
      { slugs: ["c1", "c2"], threads: ["number", "shape"] },
      { slugs: ["d"], threads: [] },
      { slugs: ["e"], threads: ["number"] },
    ],
    // A second track repeats a→c1: one pair.
    [{ slugs: ["a"], threads: ["number"] }, {
      slugs: ["c1"],
      threads: ["number"],
    }],
  ]);
  assertEquals(pairs.map((p) => `${p.src}>${p.dst}`).sort(), [
    "a>c1",
    "a>c2",
    "b>c1",
    "b>c2",
    "c1>e",
    "c2>e",
  ]);
});

Deno.test("oakJudgedPairs: a pair Claude accepted stays, a rejected one drops, an unjudged one or an accepted backward one throws", async () => {
  const { oakJudgedPairs } = await import("./sources.ts");
  const pairs = [{ src: "a", dst: "b" }, { src: "b", dst: "c" }];
  const years = new Map([["a", 3], ["b", 3], ["c", 2]]);
  assertEquals(
    oakJudgedPairs(pairs, new Map([["a>b", "yes"], ["b>c", "no"]]), years),
    [{ src: "a", dst: "b" }],
  );
  const msg = (judged: [string, string][]) => {
    try {
      oakJudgedPairs(pairs, new Map(judged), years);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  const unjudged = msg([["a>b", "yes"]]);
  assert(
    unjudged.includes("Oak thread pair b>c") &&
      unjudged.includes("stage enrich"),
    unjudged,
  );
  const backward = msg([["a>b", "yes"], ["b>c", "yes"]]);
  assert(backward.includes("received year 3 before year 2"), backward);
});

Deno.test(
  "readOak: every subject yields a track, and each thread pair names a known unit",
  early(async () => {
    const { readOak, oakThreadPairs } = await import("./sources.ts");
    const { units, tracks } = readOak();
    const slugs = new Set(units.map((u) => u.slug));
    const placed = new Set(tracks.flat().flatMap((p) => p.slugs));
    // Every unit sits in some track.
    assertEquals([...slugs].filter((s) => !placed.has(s)), []);
    const pairs = oakThreadPairs(tracks);
    assertGreater(pairs.length, 2000, "too few thread pairs");
    assertEquals(
      pairs.filter((p) => !slugs.has(p.src) || !slugs.has(p.dst)),
      [],
    );
  }),
);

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
