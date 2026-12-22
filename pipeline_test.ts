import { assert, assertEquals, assertGreater } from "@std/assert";
import { parse as parseCsv } from "@std/csv";
import { judgeAnswer, pickAnswer } from "./graph.ts";
import { unseenHeld } from "./sources.ts";
import {
  appendRows,
  cleanDef,
  col,
  downwardHash,
  heldOut,
  listDefects,
  loadTsvCache,
  parseTable,
  poolHash,
  readCrosswalk,
  readCsv,
  readText,
  readTsv,
  resolveConcept,
  resumableClaude,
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
      // fake and goes to the server of runClaude.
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
// O*NET stays whole: its 22,535 rows carry the 20,000-row floor of stage list.
const SMALL = ["learningcommons", "esco"];
const SMALL_ROWS = 300;
const small = (() => {
  let dir = "";
  return (): string => {
    if (dir) return dir;
    dir = Deno.makeTempDirSync({ prefix: "small-" });
    addEventListener("unload", () => Deno.removeSync(dir, { recursive: true }));
    for (const d of SMALL) Deno.mkdirSync(`${dir}/${d}`);
    // ESCO: the header plus HEAD_ROWS records of each big file.
    for (const f of Deno.readDirSync("data/esco")) {
      const from = `${Deno.cwd()}/data/esco/${f.name}`;
      const to = `${dir}/esco/${f.name}`;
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
const seedHeader = "src_id\tdst_id\tsource\tholdout\n";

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
  for (const why of ["long-title", "scaffolding-type"]) {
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

// "^add-(multi)" once seeded addition → add-multimedia, and "place-values?"
// would match "replace-values".
Deno.test("foundations: each dependent_pattern match on a list id starts and ends at a hyphen or at an end of the id", () => {
  const f = JSON.parse(Deno.readTextFileSync("data/_foundations.json")) as {
    seed_edges: { dependent_pattern?: string }[];
  };
  assertGreater(rows.length, 20000, "too few rows");
  const bad = f.seed_edges.flatMap(({ dependent_pattern: p }) => {
    if (!p) return [];
    const re = new RegExp(p);
    return rows.flatMap(([id]) => {
      const m = re.exec(id);
      if (!m) return [];
      const prev = id[m.index - 1], next = id[m.index + m[0].length];
      const starts = prev === undefined || prev === "-" || m[0][0] === "-";
      const ends = next === undefined || next === "-" || m[0].endsWith("-");
      return starts && ends ? [] : [`${p} → ${id}`];
    });
  });
  assertEquals(bad, []);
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

Deno.test("list stats: every source contributes, and dedupe merged rows", () => {
  const s = JSON.parse(Deno.readTextFileSync(`${LIST}/build/1_stats.json`));
  for (
    const src of [
      "esco",
      "onet",
      "learningcommons",
      "foundation",
    ]
  ) {
    assertGreater(s.per_source[src], 0, `${src} has 0 rows`);
  }
  assertGreater(s.dedupe_collisions, 0, "no dedupe collisions");
});

// Metadata, question, and scaffolding title prefixes.
// deriveDisplay falls back to code:* tags, so a short one becomes a display title.
// Mojibake is UTF-8 read as Windows-1252: a lead byte (Â, Ã, â) followed by a char
// from the 0x80–0xBF continuation range as cp1252 shows it. A lone Â is a mangled
// no-break space after the pipeline collapses whitespace.
Deno.test("list: no bad title prefix, pointer to another standard, emphasis, short code:* tag, or double-encoded UTF-8", () => {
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

// A small build that passes every status check but the four that need 100
// verdicts; `judged` adds those. Each test mutates a copy.
type Fixture = Record<string, string | Uint8Array>;
const gzip = async (text: string) =>
  new Uint8Array(
    await new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
// n embeddings on one axis, so every pair has cosine 1.
const oneAxis = (n: number) => {
  const emb = new Float32Array(n * 768);
  for (let i = 0; i < n; i++) emb[i * 768] = i + 1;
  return new Uint8Array(emb.buffer);
};
const goodBuild = (): Fixture => {
  const skills: [string, number, string, string, string][] = [
    ["counting", 1, "", "", "molecular-and-cellular-immunology"],
    ["addition", 3, "counting", "", ""],
    ["multiplication", 4, "addition", "", ""],
    ["calculus", 15, "multiplication", "", ""],
    ["molecular-and-cellular-immunology", 8, "counting", "", "biology"],
    [
      "javascript",
      11,
      "counting",
      "software-developers",
      "",
    ],
    // accounting-records: an area skill's id as a topic, not a junk tag.
    [
      "find-the-derivatives-of-sums-products-quotients-and-composite-functions",
      15,
      "calculus",
      "",
      "accounting-records,addition",
    ],
    // Harder skills, and names of data/_gold_edges.tsv.
    ["accounting", 9, "multiplication", "", ""],
    [
      "weigh-products-or-estimate-their-weight-visually-or-by-feel",
      9,
      "multiplication",
      "",
      "",
    ],
    [
      "calculating-standard-deviation-for-data-sets",
      9,
      "multiplication",
      "",
      "",
    ],
  ];
  // skills.tsv only, for the depth, grade order, and K–12 conditions.
  const out: Record<string, [string, string, string]> = {
    counting: ["", "0", "0"],
    addition: ["", "1", "1"],
    "molecular-and-cellular-immunology": ["biological-technicians", "", ""],
    calculus: ["mathematician", "", ""],
  };
  // The ESCO spine: group G on calculus, skill A on counting, skill B on
  // addition. B has two broader concepts, A and G, and A's chain holds G.
  // Skill D on find-the-derivatives-of-sums-products-quotients-and-composite-functions has parent G, and its other broader
  // concept B is no ancestor, so B's row is a topic of it.
  // The spine topics: the other broader concepts and the O*NET element topics.
  const spine: Record<string, [string, string, string]> = {
    calculus: ["", `esco:${ESCO_G}`, ""],
    // Learning Commons standard n6 sits on A's row: stage list matched its
    // name.
    counting: [
      "calculus",
      `esco:${ESCO_A},learningcommons:n6`,
      "molecular-and-cellular-immunology",
    ],
    addition: ["counting", `esco:${ESCO_B},learningcommons:n1`, ""],
    // A DWA that stage onet put under B (child).
    multiplication: ["addition", "onet:4.A.1.a.1.I01.D01", ""],
    // The O*NET element Mathematics, a topic of counting (A).
    "molecular-and-cellular-immunology": ["", "onet:2.A.1.e", ""],
    "find-the-derivatives-of-sums-products-quotients-and-composite-functions": [
      "calculus",
      `esco:${ESCO_D}`,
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
          // Every skill counts toward one badge.
          [top, "numeracy"].filter(Boolean).join(","),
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
      "id\ttitle\tdescription\tsources\ttags\trefs\naddition\tAddition\t\tlearningcommons\tgrade:1\tlearningcommons:n1\ncounting\tCounting\t\tlearningcommons\tgrade:K\tlearningcommons:n6\n",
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
    "build/3i_downward_map.tsv.gz": [ESCO_G, ESCO_A, ESCO_B, ESCO_D].map((u) =>
      `esco:${u}\t0000abcd tag onet:4.A.1.a.1.I01.D01\n`
    ).join(""),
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
    "build/1e_seed_edges.tsv": seedHeader +
      "counting\taddition\tlearningcommons\t0\ncounting\tcalculus\tlearningcommons\t1\n",
    "build/6_edges.tsv": [
      "skill_id\tprereq_id\tsource",
      ...skills.filter(([, , pre]) => pre).map(([id, , pre]) =>
        `${id}\t${pre}\tpick`
      ),
    ].join("\n") + "\n",
    "build/2_ids.tsv": skills.map(([id]) => id).join("\n") + "\n",
    "build/2_embeddings.bin": oneAxis(skills.length),
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\n",
    "build/3b_tagged_deduped.tsv": [
      TAGGED_HEAD,
      // Multiplication is also a grade 3 school standard (stage downward).
      ...skills.map(([id, , , occ, top]) => {
        const [parent, refs, spineTopics] = spine[id] ?? ["", "", ""];
        const tags = id === "multiplication" ? "grade:3" : "";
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
      ...[
        "calculus",
        "counting",
        "addition",
        "find-the-derivatives-of-sums-products-quotients-and-composite-functions",
      ].map((
        id,
      ) => `${id}\tmultiplication\t\tin`),
    ].join("\n") + "\n",
    "build/4_difficulty.tsv": [
      "id\tdifficulty_raw",
      ...skills.map(([id, band]) => `${id}\t${band}`),
    ].join("\n") + "\n",
    "build/1_stats.json": JSON.stringify({
      raw_rows: 1000,
      empty_key_drops: 0,
      empty_slug_drops: 0,
      // The refs that stage list read, by source: each sits on a list row or
      // a list rejection above.
      read_refs: {
        esco: 0,
        onet: 1,
        learningcommons: 3,
      },
    }),
    // Stage postproc snapped every named prereq, and stage finalize
    // classified every skill.
    "build/6_stats.json": JSON.stringify({ names: 100, unsnapped: 0 }),
    "build/7_stats.json": JSON.stringify({ skills: 7, unclassified: 0 }),
    // Stage downward asked every ESCO skill.
    "build/3j_stats.json": JSON.stringify({ esco_skills: 4, unasked: 0 }),
    "build/5_prereqs.tsv.gz":
      "addition\tcounting\nmultiplication\taddition\nmolecular-and-cellular-immunology\tnone\n",
    "build/5d_testable.tsv.gz": skills.map(([id]) => `${id}\ttask\n`).join("") +
      "accounting-records\tarea\n",
    // Fixture bands: addition 3 (K-1 is bands 2-3), calculus 15 (11-13 is
    // 13-15), find-the-derivatives-of-sums-products-quotients-and-composite-functions 15 above addition 3 and counting 1. Of
    // the closure of calculus, only counting sits in bands 1 and 2.
    "data/_sanity.tsv":
      "id\tsubject\tgrade_from\tgrade_to\tabove\tmax_gap\twhy\naddition\tmath\tK\t1\t\t\tx\ncalculus\tmath\t11\t13\t\t\tx\nfind-the-derivatives-of-sums-products-quotients-and-composite-functions\tmath\t\t\taddition,counting\t14\tx\n",
    // A path, a direct edge; a reversed pair, an unrelated pair. The last
    // runs from a school standard to an ESCO skill: a downward link.
    "data/_gold_edges.tsv":
      "prereq\tskill\tlabel\twhy\tsample\naddition\tcalculus\t1\tx\t\ncounting\taddition\t1\tx\t\ncalculus\tcounting\t0\tx\t\nmolecular and cellular immunology\tmultiplication\t0\tx\t\nmultiplication\tfind-the-derivatives-of-sums-products-quotients-and-composite-functions\t1\tx\t\n",
    "data/_famous.tsv": "name\naddition\ncalculus\n",
    "data/esco/onet_crosswalk.tsv.gz":
      "O*NET Id\tESCO or ISCO URI\tType of Match\n15-2021.00\thttp://data.europa.eu/esco/occupation/m\texactMatch\n",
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
// The good build with 100 right verdicts on random edges of each model source,
// and 100 pairs judged wrong that are no path. 20 base skills sit under 15 leaf
// skills: 300 edges.
const judged = (right = 100): Fixture => {
  const build = goodBuild();
  const bases = Array.from({ length: 20 }, (_, i) => `base-${i}`);
  const leaves = Array.from({ length: 15 }, (_, i) => `leaf-${i}`);
  const sourceOf = (k: number) => ["downward", "snap", "pick"][k % 3];
  const row = (id: string, band: number, pre: string) =>
    `${id}\t${id}\t${id}\t\t${band}\t${pre}\t\tnumeracy\t\t\tfoundation\t\t\n`;
  build["build/3b_tagged_deduped.tsv"] += taggedRows([...bases, ...leaves]);
  build["build/6_edges.tsv"] += leaves.flatMap((l, j) =>
    bases.map((b, i) => `${l}\t${b}\t${sourceOf(j * 20 + i)}\n`)
  ).join("");
  build["data/_gold_edges.tsv"] +=
    leaves.flatMap((l, j) =>
      bases.map((b, i) => {
        const k = j * 20 + i;
        return `${b}\t${l}\t${Math.floor(k / 3) < right ? 1 : 0}\tx\t${
          sourceOf(k)
        }\n`;
      })
    ).join("") +
    bases.slice(0, 10).flatMap((a) =>
      bases.slice(10).map((b) => `${a}\t${b}\t0\tx\t\n`)
    ).join("");
  build["skills.tsv"] += bases.map((b) => row(b, 2, "counting")).join("") +
    leaves.map((l) => row(l, 3, bases.join(","))).join("");
  return build;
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

const writeFixture = (fixture: Fixture): string => {
  const dir = Deno.makeTempDirSync();
  for (const [path, body] of Object.entries(fixture)) {
    const parent = path.slice(0, path.lastIndexOf("/") + 1);
    Deno.mkdirSync(`${dir}/${parent}`, { recursive: true });
    // A string for a .gz path is the file's text: writeAtomic gzips it.
    writeAtomic(`${dir}/${path}`, body);
  }
  return dir;
};
// The score of each check, from the lines that stage status logs.
const checkScores = (stderr: string) =>
  new Map(
    [...stderr.matchAll(/^\[status\] (\S+) in \S+ s: (.+)$/gm)].map((m) =>
      [m[2], Number(m[1])] as const
    ),
  );
const runIn = async (
  stage: string,
  fixture: Fixture,
  outFiles = ["skills.tsv"],
  env: Record<string, string> = {},
) => {
  const dir = writeFixture(fixture);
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
    // A condition, or a check inside one, which only the log names.
    score: (name: string): number =>
      report[name]?.["0"] ?? checkScores(stderr).get(name),
    stdout,
  };
};

// A local stand-in for the Batches API. It keeps each request body. With no
// `reply`, it answers 400, so the stage stops before any batch exists. With
// one, each batch ends at once, and `reply` gives the stop reason and text of
// the k-th ask of a prompt.
const runClaude = async (
  stage: string,
  fixture: Fixture,
  outFiles: string[],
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
  try {
    const out = await runIn(stage, fixture, outFiles, {
      ANTHROPIC_API_KEY: "fixture",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.addr.port}`,
    });
    return { ...out, bodies };
  } finally {
    await server.shutdown();
  }
};

// The embedding cache of these texts, each on axis 0 with the given weight, so
// a run needs no Ollama.
const embedCache = async (vecs: [text: string, weight: number][]) => {
  const cache = new Uint8Array(vecs.length * (32 + 768 * 4));
  for (const [k, [t, x]] of vecs.entries()) {
    const at = k * (32 + 768 * 4);
    cache.set(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)),
      ),
      at,
    );
    cache.set(new Uint8Array(new Float32Array([x]).buffer), at + 32);
  }
  return cache;
};

Deno.test(
  "status: ESCO spine evals, sanity rows, seed cycle pairs, and empty key drops score below 1 on a build that breaks each",
  early(async () => {
    const build = goodBuild();
    // Gold: multiplication > molecular-and-cellular-immunology has no path, and addition >
    // calculus, a path, is labelled no prereq. Cell-division is a grade 2
    // standard, and molecular and cellular immunology > counting (ESCO A) has no path and no
    // downward link.
    build["data/_gold_edges.tsv"] +=
      "multiplication\tmolecular-and-cellular-immunology\t1\tx\t\naddition\tcalculus\t0\tx\t\nmolecular and cellular immunology\tcounting\t1\tx\t\n";
    // Downward: counting has no link, and addition's pick sits in no bridged
    // subject; calculus picks outside its subject. D links molecular-and-cellular-immunology,
    // whose seed chain holds multiplication.
    build["build/3j_downward_links.tsv"] = [
      "id\tstandards\treason\tsubject",
      "calculus\tmultiplication\t\tout",
      "counting\t\tdownward-none\t",
      "addition\tmultiplication\t\t",
      "find-the-derivatives-of-sums-products-quotients-and-composite-functions\tmolecular-and-cellular-immunology\t\tin",
    ].join("\n") + "\n";
    build["build/1e_seed_edges.tsv"] +=
      "multiplication\tmolecular-and-cellular-immunology\tlearningcommons\t0\n";
    // Held out: calculus > counting runs backwards, and molecular-and-cellular-immunology >
    // addition has no path either way.
    build["build/1e_seed_edges.tsv"] +=
      "calculus\tcounting\tlearningcommons\t1\nmolecular-and-cellular-immunology\taddition\tlearningcommons\t1\n";
    // Grade order: multiplication (grade 0) needs addition (grade 1).
    build["skills.tsv"] = (build["skills.tsv"] as string).replace(
      "\t4\taddition\t\tnumeracy\t\t\t",
      "\t4\taddition\t\tnumeracy\t0\t0\t",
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
    // A's O*NET element topic rates 2 for Mathematicians. Standard n6 also
    // sits on calculus. The Learning Commons standard of addition lands
    // nowhere.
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
        .replace(`\tesco:${ESCO_G}\t`, `\tesco:${ESCO_G},learningcommons:n6\t`)
        // The O*NET element row holds 1.OA.1 and 1.OA.2 of one framework.
        .replace(
          "\tonet:2.A.1.e\t",
          "\tonet:2.A.1.e,learningcommons:n2,learningcommons:n3\t",
        );
    // Claude refused 1 of the 2 O*NET prompts.
    build["build/3c_onet_map.tsv.gz"] += "onet:4.A.1.a.1.I01.D02\trefused\n";
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string).replace(
        "molecular-and-cellular-immunology\tmolecular-and-cellular-immunology\t\tfoundation\t\t",
        "molecular-and-cellular-immunology\tmolecular-and-cellular-immunology\t\tfoundation\tgrade:2\t",
      );
    // In skills.tsv, counting (A) holds no Learning Commons standard and has
    // no prereq;
    // addition (B) holds a Learning Commons standard.
    build["skills.tsv"] = (build["skills.tsv"] as string).replace(
      ",learningcommons:n6\n",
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
    // molecular-and-cellular-immunology sits in band 8, not K–1; addition (3)
    // sits below calculus (15), not above it.
    build["data/_sanity.tsv"] +=
      "molecular-and-cellular-immunology\tscience\tK\t1\t\t\tx\n" +
      "addition\tmath\t\t\tcalculus\t20\tx\n";
    // Of the 4 training seeds, counting > addition and its reverse are a cycle.
    build["build/1e_seed_edges.tsv"] +=
      "addition\tcounting\tlearningcommons\t0\ncounting\tmultiplication\tlearningcommons\t0\n";
    build["build/1_stats.json"] = JSON.stringify({
      ...JSON.parse(build["build/1_stats.json"] as string),
      empty_key_drops: 5,
      empty_slug_drops: 5,
    });
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const expected: [string, number][] = [
      // 3 of 5 sanity rows fit, and the floor is 80%.
      [
        "At least 80% of the sanity skills sit in their expected band.",
        3 / 5 / 0.8,
      ],
      ["Under 1% of seed pairs sit inside a cycle.", (0.5 - 1) / (0.01 - 1)],
      ["Under 0.1% of source titles drop for an empty key or slug.", 0],
      ["No ESCO skill is left unasked by stage downward.", 3 / 4],
      [
        "At least 95% of ESCO skill and knowledge rows reach a Learning Commons row through prereq edges.",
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
        "Under 10% of the pairs judged wrong are prereq paths in skills.tsv (100 pairs).",
        3 / 100,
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
        0,
      ],
      // Graded depths 0, 1, 2 (counting, addition, multiplication) at grades
      // K, 1, K: ρ 0.
      ["Depth rises with official grade: Spearman ρ above 0.5.", 0],
      [
        "At least 95% of the Learning Commons alignments that can join land on one row, or on a parent and its child.",
        2 / 3 / 0.95,
      ],
      // 10 rows: multiplication's parent is a ghost.
      ["`parent` forms a forest.", 1 - 1 / 10],
      // 13 distinct refs: learningcommons:n6 sits on two rows.
      ["Each source ref sits on one row.", 1 - 1 / 13],
      ["No merged row joins rows that start more than 2 grades apart.", 0],
      [
        "No row holds two Learning Commons standards of one framework with two codes and two statements.",
        0,
      ],
      ["Claude refused under 0.1% of judge prompts.", 0],
      [
        "Every one of the ESCO skills lands on a row or on a rejection with a reason.",
        2 / 3,
      ],
      // n1 lands nowhere; n6 sits on two rows, and n9 on a rejection.
      [
        "Every one of the Learning Commons standards lands on a row or on a rejection with a reason.",
        2 / 3,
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
      .replace('"learningcommons":3', '"learningcommons":6');
    // B and D are essential too, and their rows have no O*NET element topic:
    // 1 of 3 pairs grades.
    build["data/esco/occupationSkillRelations_en.csv"] += [ESCO_B, ESCO_D]
      .map((u) =>
        `http://data.europa.eu/esco/occupation/m,essential,${ESCO}${u}\n`
      ).join("");
    // onet:4.A.1.a.1.I01.D09 sits on a 3b_tagged_deduped.tsv row, and on no skills.tsv row or
    // rejection of stage finalize.
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string).replace(
        "\tonet:4.A.1.a.1.I01.D01\t",
        "\tonet:4.A.1.a.1.I01.D01,onet:4.A.1.a.1.I01.D09\t",
      )
        // An O*NET element row of class area stays in skills.tsv by design.
        .replace(
          "molecular-and-cellular-immunology\tmolecular-and-cellular-immunology\t\tfoundation\t\t",
          "molecular-and-cellular-immunology\tmolecular-and-cellular-immunology\t\tfoundation\tonet:skill\t",
        );
    build["build/5d_testable.tsv.gz"] =
      (build["build/5d_testable.tsv.gz"] as string)
        .replace(
          "molecular-and-cellular-immunology\ttask",
          "molecular-and-cellular-immunology\tarea",
        );
    // A group H and a tool land nowhere.
    build["data/esco/skillGroups_en.csv"] += `SkillGroup,${ESCO}${ESCO_H},h\n`;
    build["data/onet/Tools Used.txt"] +=
      "15-2021.00\tSlide rule\t22222222\tSlide rules\n";
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const expected: [string, number][] = [
      [
        "Every one of the Learning Commons standards lands on a row or on a rejection with a reason.",
        3 / 6,
      ],
      [
        "An O*NET element topic of each essential ESCO skill rates importance 3+ for 80% of crosswalk occupation pairs.",
        0,
      ],
      // 9 distinct refs on 3b_tagged_deduped.tsv rows.
      [
        "Every ref on a 3b_tagged_deduped.tsv row lands on a skills.tsv row or a rejection of stage finalize.",
        1 - 1 / 9,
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
  }),
);

Deno.test(
  "status: a list rejection table newer than 3b_tagged_deduped.tsv makes the spine evals stale",
  early(async () => {
    const dir = writeFixture(goodBuild());
    const hourAgo = new Date(Date.now() - 3_600_000);
    for (
      const f of [
        "build/1_skills.tsv",
        "build/3d_onet_links.tsv",
        "build/3b_tagged_deduped.tsv",
      ]
    ) Deno.utimeSync(`${dir}/${f}`, hourAgo, hourAgo);
    const out = await run(["status"], dir, 10_000);
    Deno.removeSync(dir, { recursive: true });
    const stderr = new TextDecoder().decode(out.stderr);
    const checks = checkScores(stderr);
    assertEquals(out.code, 1, stderr);
    assertEquals(checks.get("`parent` forms a forest."), 0, stderr);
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
    const dir = writeFixture(goodBuild());
    const hourAgo = new Date(Date.now() - 3_600_000);
    Deno.utimeSync(`${dir}/skills.tsv`, hourAgo, hourAgo);
    const out = await run(["status"], dir, 10_000);
    Deno.removeSync(dir, { recursive: true });
    const stderr = new TextDecoder().decode(out.stderr);
    const checks = checkScores(stderr);
    assertEquals(out.code, 1, stderr);
    for (
      const name of [
        "`parent` forms a forest.",
        "Each source ref sits on one row.",
        "Each ESCO broader pair stays an ancestor pair or a topic.",
        "At least 90% of O*NET DWAs map onto an ESCO concept (same or child).",
      ]
    ) assert(checks.get(name)! >= 1, `${name}\n${stderr}`);
    assertEquals(
      checks.get("At least 50% of skills count toward a badge."),
      0,
    );
    assert(
      /skills\.tsv: expected a file newer than build\/3b_tagged_deduped\.tsv, received one 60\.\d min older: stage dedupe ran after it\. Rebuild from that stage: sh chain\.sh dedupe/
        .test(stderr) &&
        /\[status\] \d+ of \d+ checks skipped/.test(stderr),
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
      [
        e("a", "b", "learningcommons"),
        e("c", "d", "learningcommons"),
        e("d", "c", "learningcommons"),
      ],
      [e("a", "b", "foundation"), e("c", "e", "learningcommons")],
    ),
    [e("c", "d", "learningcommons"), e("d", "c", "learningcommons")],
  );
});

Deno.test("heldOut: a fifth of the pairs", () => {
  const raws = Array.from({ length: 2000 }, (_, i) => `p${i}->d${i}`);
  const share = raws.filter(heldOut).length / raws.length;
  assert(share > 0.17 && share < 0.23, `held out ${share}`);
});

Deno.test(
  "status: a healthy build passes every condition, and names the skills of its graded pairs for stage prereq; report prints what it stored, and fails once a graded file changes",
  early(async () => {
    const FRESH =
      "build/status.json grades the build, expert data, and grading code on disk now.";
    const dir = writeFixture(judged());
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    const graded = await run(["status"], dir, 10_000);
    assertEquals(graded.code, 0, text(graded.stderr));
    const stored: Record<string, { "0": number }> = JSON.parse(
      text(graded.stdout),
    );
    assertEquals(
      Object.keys(stored).filter((n) => stored[n]["0"] < 1),
      [],
      text(graded.stderr),
    );
    const sample = Deno.readTextFileSync(`${dir}/build/8_prereq_sample.tsv`);
    assert(
      sample.startsWith(
        "id\tsources\ncounting\theldout,gold\ncalculus\theldout,gold\naddition\tgold\n",
      ),
      sample,
    );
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
    assertEquals(fresh.json, { ...stored, [FRESH]: { "0": 1 } });
    Deno.writeTextFileSync(`${dir}/skills.tsv`, "\n", { append: true });
    const stale = await report();
    assertEquals([stale.code, stale.json[FRESH]], [1, { "0": 0 }]);
    assert(stale.err.includes("changed since: skills.tsv"), stale.err);
    Deno.writeTextFileSync(`${dir}/data/_gold_edges.tsv`, "\n", {
      append: true,
    });
    const gold = await report();
    assert(gold.err.includes("data/_gold_edges.tsv"), gold.err);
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
      "resume\tPrepare a rÃ©sumÃ©\t\tesco\tesco\t\nsyllables\tWith modeling and support break words\t\tesco\tesco\t\n";
    // Seeds: counting > addition is an edge, counting > multiplication is a
    // path, and calculus > counting is neither. counting > loop-a leaves the
    // count: loop-a is class area.
    build["build/1e_seed_edges.tsv"] +=
      "counting\tmultiplication\tlearningcommons\t0\ncalculus\tcounting\tlearningcommons\t0\ncounting\tloop-a\tlearningcommons\t0\n";
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    assertEquals(
      score("At least 80% of seed edges survive into skills.tsv."),
      (2 / 3 - 0) / (0.8 - 0),
    );
    assertEquals(
      score(
        "No list title has a junk prefix, a pointer elsewhere, emphasis, a short code:* tag, or double-encoded UTF-8.",
      ),
      1 - 2 / 4,
    );
    assert(stderr.includes("mojibake 1"), stderr);
    // 15 edges: self and ghost are bad. A cycle stops stage status (the
    // depth test below), so this build has none.
    assertEquals(
      score("The prereq graph is a DAG, and every prereq names another skill."),
      1 - 2 / 15,
    );
    assertEquals(
      score("No language skill has another language as a prereq."),
      1 - 1 / 15,
    );
    // 16 rows: 10 good, 5 defects, welding. Welding is class area too, but
    // an ESCO row, as are 4 of the good ones: loop-a is 1 of 11.
    assertEquals(
      score(
        "No skills.tsv row outside the ESCO spine is a skill of class area or other.",
      ),
      1 - 1 / 11,
    );
    assertEquals(
      score("At least 95% of occupational skills reach a K–12 skill."),
      0,
    );
  }),
);

Deno.test(
  "status: a missing build file scores 0 and names the stage to rerun",
  early(async () => {
    const build = goodBuild();
    delete build["build/7_stats.json"];
    const { code, score, stderr } = await runIn("status", build);
    assertEquals(code, 1);
    assertEquals(
      score("Under 100 skills have no class."),
      0,
    );
    assert(
      stderr.includes("Run: deno run -A pipeline.ts finalize"),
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
    "build/2_ids.tsv": ids.join("\n") + "\n",
    "build/2_embeddings.bin": oneAxis(ids.length),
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
// class other, and an orphan with no description or topic stays a row.
Deno.test(
  "finalize: each ESCO row, O*NET element row, and parent row stays and keeps its parent and spine topics; an O*NET child row keeps its parent; a dropped row's refs land on a rejection; a row credits the source of each ref; an ESCO group named as its child shows as a field",
  early(async () => {
    const build = finalBuild();
    const rows: [string, string, string, string, string, string][] = [
      [
        "counting",
        "grade:1",
        "arithmetic",
        `esco:${ESCO_A},learningcommons:KC1`,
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
        "learningcommons:acc",
        "",
        "",
      ],
      ["lone-skill", "", "", "learningcommons:EF01", "", ""],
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
      // A standard and its sub-standard share one summary title.
      ["odds-2", "grade:7", "", "learningcommons:o1", "", ""],
      ["odds", "grade:7", "", "learningcommons:o2", "odds-2", ""],
    ];
    build["build/3b_tagged_deduped.tsv"] = [
      TAGGED_HEAD,
      ...rows.map(([id, tags, topics, refs, parent, spine]) =>
        [
          id,
          id.replace(/-2$/, ""),
          ["lone-skill", "maintain-records", "mathematics"].includes(id)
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
      "numeracy\t1\nliteracy\t1\naccounting-records\t1\nlone-skill\t1\nmaintain-records\t1\nmathematics\t1\nratios\t1\nunit-rates\t1\nphysics-2\t1\nphysics\t1\nodds-2\t1\nodds\t1\n";
    build["build/5d_testable.tsv.gz"] =
      "counting\ttask\naddition\tarea\nmultiplication\ttask\naccounting-records\tother\nlone-skill\ttask\nmaintain-records\ttask\nmathematics\tarea\nratios\tother\nunit-rates\ttask\nphysics\ttask\nodds-2\ttask\nodds\ttask\n";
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
        `counting [] [mathematics] [esco,learningcommons] [numeracy] [esco:${ESCO_A},learningcommons:KC1]`,
        `addition [] [] [esco] [counting] [esco:${ESCO_B}]`,
        `multiplication [] [addition,literacy] [esco] [counting] [esco:${ESCO_D}]`,
        `numeracy [] [] [esco] [] [esco:${ESCO_G}]`,
        `literacy [] [] [esco] [] [esco:${ESCO_H}]`,
        "lone-skill [] [] [esco,learningcommons] [] [learningcommons:EF01]",
        "maintain-records [] [] [esco,onet] [counting] [onet:4.A.3.b.6.I01.D01]",
        "mathematics [] [] [esco,onet] [] [onet:2.C.4.a]",
        "ratios [] [] [esco,learningcommons] [] [learningcommons:v1]",
        "unit-rates [] [] [esco,learningcommons] [ratios] [learningcommons:v2]",
        "physics-2 [] [] [esco] [] [esco:isced-f/0533]",
        `physics [] [] [esco] [physics-2] [esco:${ESCO_A.replace(/.$/, "f")}]`,
        "odds-2 [] [] [esco,learningcommons] [] [learningcommons:o1]",
        "odds [] [] [esco,learningcommons] [odds-2] [learningcommons:o2]",
      ],
    );
    assertEquals(
      files["skills.tsv"].split("\n").filter((l) => l.startsWith("physics"))
        .map((l) => l.split("\t")[2]),
      ["physics (field)", "physics"],
    );
    assertEquals(
      files["skills.tsv"].split("\n").filter((l) => l.startsWith("odds"))
        .map((l) => l.split("\t")[2]),
      ["odds (whole standard)", "odds"],
    );
    assertEquals(
      files["build/7_rejected.tsv"],
      "ref\treason\nlearningcommons:acc\tclass-other\n",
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
      "$1\tlearningcommons:dup\t\t",
    );
    build["build/5d_testable.tsv.gz"] =
      "counting\ttask\naddition\tarea\nmultiplication\tother\n";
    const { code, stderr } = await runIn("finalize", build, []);
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes(
        'expected unique ref, received a second "learningcommons:dup"',
      ),
      stderr,
    );
  }),
);

// Counting is an area and subtraction is other: neither is a candidate nor a
// dependent. Multiplication's raw score sits above addition's, and each is a
// candidate of the other: no difficulty bars a candidate. Multiplication has
// two sources and no topic, so its topic pool is
// empty and it gets no full scan: addition enters only through a cosine slot.
// The cached rows match the pools, so no prompt goes out and the run needs no
// key.
Deno.test(
  "prereq: no area or other skill is a candidate or a dependent; a harder skill enters through a cosine slot",
  early(async () => {
    const areaIds = ["counting", "addition", "multiplication", "subtraction"];
    const pools = `addition\t${await poolHash([
      "multiplication",
    ])}\nmultiplication\t${await poolHash(["addition"])}\n`;
    const { code, stderr, files } = await runIn("prereq", {
      ...finalBuild(),
      "build/3b_tagged_deduped.tsv": [
        TAGGED_HEAD,
        ...areaIds.map((id) =>
          id === "multiplication"
            ? `${id}\t${id}\tThe arithmetic skill ${id}.\tlearningcommons,foundation\tgrade:1\t\t\t\t\t`
            : `${id}\t${id}\tThe arithmetic skill ${id}.\tfoundation\tgrade:1\t\tarithmetic,mathematics\t\t\t`
        ),
      ].join("\n") + "\n",
      "build/4_difficulty.tsv":
        "id\tdifficulty_raw\ncounting\t1\naddition\t2\nmultiplication\t3\nsubtraction\t1\n",
      "build/2_ids.tsv": areaIds.join("\n") + "\n",
      "build/2_embeddings.bin": oneAxis(areaIds.length),
      "build/5b_expand.tsv.gz": "addition\tnone\nmultiplication\tnone\n",
      "build/5d_testable.tsv.gz":
        "counting\tarea\naddition\ttask\nmultiplication\ttask\nsubtraction\tother\n",
      "build/5_prereqs.tsv.gz":
        "addition\tmultiplication\nmultiplication\taddition\n",
      "build/5_prereq_pools.tsv.gz": pools,
    }, ["build/5_prereqs.tsv.gz", "build/5_prereq_pools.tsv.gz"]);
    assertEquals(code, 0, stderr);
    assertEquals(files["build/5_prereq_pools.tsv.gz"], pools, stderr);
    assertEquals(
      files["build/5_prereqs.tsv.gz"],
      "addition\tmultiplication\nmultiplication\taddition\n",
    );
  }),
);

// Counting is an area and multiplication is other. The cached match to
// counting drops. "Counting" then matches no title, and its one candidate
// is addition. The cached embedding of its prompt text points along every
// skill's, so the run needs no Ollama.
Deno.test(
  "snap: no area or other skill is a match or a candidate",
  early(async () => {
    const { code, stdout, stderr, files, bodies } = await runClaude("snap", {
      ...finalBuild(),
      "build/2_cache.bin": await embedCache([
        ["Counting. Skill: Counting. Counting.", 1],
      ]),
      "build/5b_expand.tsv.gz": "addition\tCounting\n",
      "build/5c_snap.tsv.gz": "counting\tcounting\nsums\taddition\n",
      "build/5d_testable.tsv.gz":
        "counting\tarea\naddition\ttask\nmultiplication\tother\n",
    }, ["build/5c_snap.tsv.gz"]);
    assert(code !== 0, stderr);
    assertEquals(files["build/5c_snap.tsv.gz"], "sums\taddition\n", stderr);
    assert(
      stdout.includes(
        "dropped 1 of 2 rows of build/5c_snap.tsv.gz: a gone id, or a match of class area or other",
      ),
      stdout,
    );
    const prompts = bodies.flatMap((b) =>
      (JSON.parse(b) as {
        requests: { params: { messages: { content: string }[] } }[];
      }).requests.map((r) => r.params.messages[0].content)
    );
    assertEquals(prompts.length, 1, stderr);
    // The prompt shows the grade of the dependent and of each candidate.
    assertEquals(
      prompts[0].split("\n\nSkill: ")[1],
      "Counting (a prerequisite of addition, grade 1)\n\nCandidates:\n1. addition (grade 1) — The arithmetic skill addition.",
    );
  }),
);

// Cached picks with no pools file: the stage stops and keeps every row.
Deno.test(
  "prereq: cached picks with no pools file stop the stage",
  early(async () => {
    const { code, stderr, files } = await runIn("prereq", {
      ...finalBuild(),
      "build/5_prereqs.tsv.gz": "addition\tcounting\n",
    }, ["build/5_prereqs.tsv.gz"]);
    assert(
      code !== 0 && stderr.includes("jj restore build/5_prereq_pools.tsv.gz"),
      stderr,
    );
    assertEquals(files["build/5_prereqs.tsv.gz"], "addition\tcounting\n");
  }),
);

Deno.test(
  "prereq: a cache row that names a gone id drops and asks again",
  early(async () => {
    // A repeated key keeps one row; a cache with no fresh row goes away. A row
    // that names a merged id is stale, as is a row whose skill's candidate pool
    // changed. Addition's pool is [counting, multiplication], though multiplication
    // starts 2 grades later; counting's has no
    // stored hash, so its row is stale.
    const ADDITION_POOL = ["counting", "multiplication"];
    const cases: [cache: string, pool: string[], rest: string][] = [
      ["addition\tcounting\naddition\tcounting\n", ADDITION_POOL, ""],
      ["addition\tghost\n", ADDITION_POOL, ""],
      ["addition\tcounting\ncounting\taddition\n", ADDITION_POOL, ""],
      ["addition\tcounting\noldadd\tcounting\n", ADDITION_POOL, ""],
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
    ];
    const [{ files, stderr }, snap, dup, none, drifted, merged, sampled, rest] =
      await Promise.all([
        // A cache row that names a gone id drops, and its prompt goes out again.
        runIn("prereq", {
          ...finalBuild(),
          "build/5_prereqs.tsv.gz":
            "addition\tcounting\nmultiplication\tghost\n",
          "build/5b_expand.tsv.gz": "ghost\tCounting\naddition\tCounting\n",
          "build/5c_snap.tsv.gz": "number-sense\tghost\ncounting\tcounting\n",
          "build/5d_testable.tsv.gz": "ghost\tarea\naddition\ttask\n",
        }, [
          "build/5_prereqs.tsv.gz",
          "build/5b_expand.tsv.gz",
          "build/5d_testable.tsv.gz",
        ]),
        // Stage snap drops a match to a gone id, and keeps one that an alias renames.
        runIn("snap", {
          ...finalBuild(),
          "build/3b_aliases.tsv":
            "dropped_id\tcanonical_id\noldadd\taddition\n",
          "build/5b_expand.tsv.gz": "addition\tCounting\n",
          "build/5c_snap.tsv.gz":
            "number-sense\tghost\ncounting\tcounting\nsums\toldadd\n",
        }, ["build/5c_snap.tsv.gz"]),
        ...cases.map(async ([cache, pool, rest]) =>
          runIn("prereq", {
            ...finalBuild(),
            "build/3b_tagged_deduped.tsv":
              (finalBuild()["build/3b_tagged_deduped.tsv"] as string).replace(
                /(\nmultiplication\t.*)grade:1/,
                "$1grade:3",
              ),
            "build/3b_aliases.tsv":
              "dropped_id\tcanonical_id\noldadd\taddition\n",
            "build/5_prereqs.tsv.gz": cache,
            "build/5_prereq_pools.tsv.gz": `addition\t${await poolHash(
              pool,
            )}\n${rest}`,
          }, ["build/5_prereqs.tsv.gz", "build/5_prereq_pools.tsv.gz"])
        ),
      ]);
    assertEquals(
      files["build/5_prereqs.tsv.gz"],
      "addition\tcounting\n",
      stderr,
    );
    assertEquals(files["build/5b_expand.tsv.gz"], "addition\tCounting\n");
    assertEquals(files["build/5d_testable.tsv.gz"], "addition\ttask\n");
    assertEquals(
      snap.files["build/5c_snap.tsv.gz"],
      "counting\tcounting\nsums\toldadd\n",
      snap.stderr,
    );
    assert(stderr.includes("expected ANTHROPIC_API_KEY"), stderr);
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
    assertEquals(
      drifted.files["build/5_prereqs.tsv.gz"],
      "addition\tcounting\n",
    );
    assertEquals(
      merged.files["build/5_prereqs.tsv.gz"],
      "addition\tcounting\n",
    );
    assert(
      sampled.stderr.includes("expected ANTHROPIC_API_KEY"),
      sampled.stderr,
    );
    assertEquals(
      dup.files["build/5_prereqs.tsv.gz"],
      "addition\tcounting\n",
      dup.stderr,
    );
    assert(none.stderr.includes("expected ANTHROPIC_API_KEY"), none.stderr);
  }),
);

// An edge that another path implies is gone, and every closure is unchanged.
// Stage downward links five ESCO rows to school standards. count-money's link
// to multiplication becomes an edge, and so does the link that tally-coins
// takes through `parent`. keep-tally links a standard harder in raw score:
// an edge. measure-dose (grade 2) links fractions (grade 5), past the grade
// gap; mix-dose (grade 3) links it 2 grades later, an edge. read-scales links a standard whose seed needs read-scales: a cycle.
// sum-coins and sort-coins pick count-money above them in raw score: both
// stay. keep-tally and read-scales pick each other: both picks drop.
Deno.test(
  "postproc: keeps direct prereqs only, with every closure unchanged; a downward link, own or through parent, is an edge under the grade and DAG guards; a pick of any raw score stays; a pair picked both ways drops",
  early(async () => {
    const b = finalBuild();
    const extra: [string, string, string, number, number?][] = [
      ["count-money", "", "", 4],
      ["tally-coins", "", "count-money", 5],
      ["keep-tally", "", "", 1],
      ["measure-dose", "grade:2", "", 6],
      ["fractions", "grade:5", "", 3],
      ["mix-dose", "grade:3", "", 6],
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
      "mix-dose\tfractions\t\t",
      "read-scales\tmultiplication\t\tout",
    ].join("\n") + "\n";
    const out = await runIn("postproc", {
      ...b,
      "build/5_prereqs.tsv.gz":
        "addition\tcounting\nmultiplication\taddition,counting\nsum-coins\tcount-money\nsort-coins\tcount-money\nkeep-tally\tread-scales\nread-scales\tkeep-tally\n",
      "build/1e_seed_edges.tsv": seedHeader +
        "read-scales\tmultiplication\tlearningcommons\t0\n",
    }, ["build/6_edges.tsv"]);
    assertEquals(out.code, 0, out.stderr);
    assertEquals(
      out.files["build/6_edges.tsv"],
      "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\ncount-money\tmultiplication\tdownward\nkeep-tally\tmultiplication\tdownward\nmix-dose\tfractions\tdownward\nmultiplication\taddition\tpick\nmultiplication\tread-scales\tlearningcommons\nsort-coins\tcount-money\tpick\nsum-coins\tcount-money\tpick\ntally-coins\tmultiplication\tdownward\n",
    );
    for (
      const line of [
        "[postproc] dropped 2 picks of pairs picked both ways",
        "[postproc] downward: 6 links (1 through parent); dropped 1 past the grade gap; added 5",
        "[postproc] cycle-breaker: 1 edges (0 seed, 1 downward)",
      ]
    ) assert(out.stdout.includes(line), out.stdout);
  }),
);

// Addition is class area, so finalize drops multiplication → addition →
// counting. The reduction keeps multiplication → counting, so multiplication
// still reaches counting.
Deno.test(
  "postproc: a path through an area skill implies no edge",
  early(async () => {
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
  }),
);

// "mathematics" names the topic of 50 skills: a subject area. As a prereq of
// addition and multiplication, both inside it, its LLM edge and its seed edge
// leave the graph.
Deno.test(
  "postproc: a subject area is no prereq of a skill inside it, seed edges included",
  early(async () => {
    const b = finalBuild();
    const fillers = Array.from({ length: 50 }, (_, i) => `filler-${i}`);
    b["build/3b_tagged_deduped.tsv"] += [
      "mathematics\tMathematics\t\tfoundation\t\t\t\t\t\t",
      ...fillers.map((id) =>
        `${id}\t${id}\t\tfoundation\t\t\tmathematics\t\t\t`
      ),
    ].join("\n") + "\n";
    b["build/4_difficulty.tsv"] += ["mathematics", ...fillers].map((id) =>
      `${id}\t0.5\n`
    ).join("");
    const out = await runIn("postproc", {
      ...b,
      "build/5_prereqs.tsv.gz":
        "addition\tcounting,mathematics\nmultiplication\taddition\n",
      "build/1e_seed_edges.tsv": seedHeader +
        "mathematics\tmultiplication\tlearningcommons\t0\n",
    }, ["build/6_edges.tsv"]);
    assertEquals(out.code, 0, out.stderr);
    assertEquals(
      out.files["build/6_edges.tsv"],
      "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\n",
    );
  }),
);

// Claude names Calculus (grade 9) and Number Bonds (grade 2) as prereqs of
// addition (grade 1): both start in a later grade, so both drop. It names Counting Drills, harder in raw score, as a
// prereq of multiplication: no difficulty vetoes a named edge. Latin as a
// prereq of French I is cross-language. Counting-drills has no pick, so it
// stays a root.
Deno.test(
  "postproc: a named prereq of a later grade drops, a harder one stays; a cross-language one drops",
  early(async () => {
    const b = finalBuild();
    b["build/3b_tagged_deduped.tsv"] += [
      ["calculus", "grade:9"],
      ["latin", "grade:1"],
      ["french-i", "grade:1"],
      ["counting-drills", "grade:1"],
      ["number-bonds", "grade:2"],
    ].map(([id, g]) =>
      `${id}\t${id}\tThe skill ${id}.\tfoundation\t${g}\t\tarithmetic,mathematics\t\t\t\n`
    ).join("");
    b["build/4_difficulty.tsv"] +=
      "calculus\t4\nlatin\t1\nfrench-i\t3\ncounting-drills\t5\nnumber-bonds\t2\n";
    const out = await runIn("postproc", {
      ...b,
      "build/5_prereqs.tsv.gz":
        "addition\tcounting\nmultiplication\taddition\n",
      "build/5b_expand.tsv.gz":
        "addition\tCalculus; Ghost Skill; Number Bonds\nfrench-i\tLatin\nmultiplication\tCounting Drills\n",
      "build/5c_snap.tsv.gz":
        "calculus\tcalculus\nghost-skill\tnone\nlatin\tlatin\ncounting-drills\tcounting-drills\nnumber-bonds\tnumber-bonds\n",
      "build/1e_seed_edges.tsv": seedHeader,
    }, ["build/6_edges.tsv"]);
    assertEquals(out.code, 0, out.stderr);
    assertEquals(
      out.files["build/6_edges.tsv"],
      "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\nmultiplication\tcounting-drills\tsnap\n",
    );
  }),
);

// Two of the three named prereqs have no snap answer: past the 5% bound.
Deno.test(
  "postproc: unsnapped names link to nothing and count in 6_stats.json under SKIP_LLM=1; past 5% a paid run stops",
  early(async () => {
    const build: Fixture = {
      ...finalBuild(),
      "build/5_prereqs.tsv.gz":
        "addition\tcounting\nmultiplication\taddition\n",
      "build/5b_expand.tsv.gz":
        "addition\tCounting; Tally\nmultiplication\tSums\n",
      "build/5c_snap.tsv.gz": "counting\tcounting\n",
      "build/1e_seed_edges.tsv": seedHeader,
    };
    const [free, paid] = await Promise.all([
      runIn("postproc", build, ["build/6_edges.tsv", "build/6_stats.json"], {
        SKIP_LLM: "1",
      }),
      runIn("postproc", build),
    ]);
    assertEquals(free.code, 0, free.stderr);
    assertEquals(JSON.parse(free.files["build/6_stats.json"]), {
      names: 3,
      unsnapped: 2,
    });
    assert(free.files["build/6_edges.tsv"].includes("addition\tcounting\t"));
    assert(
      paid.code !== 0 &&
        paid.stderr.includes(
          "build/5c_snap.tsv.gz: expected an answer for at least 95% of the 3 names in build/5b_expand.tsv.gz, received none for 2.",
        ),
      paid.stderr,
    );
  }),
);

// Two picks that one alias folds into one edge are one edge, not a redundant pair.
Deno.test(
  "postproc: an edge that an alias repeats survives once",
  early(async () => {
    const out = await runIn("postproc", {
      ...finalBuild(),
      "build/3b_aliases.tsv": "dropped_id\tcanonical_id\nplus\taddition\n",
      "build/5_prereqs.tsv.gz":
        "addition\tcounting\nmultiplication\taddition,plus\n",
      "build/1e_seed_edges.tsv": seedHeader,
    }, ["build/6_edges.tsv"]);
    assertEquals(out.code, 0, out.stderr);
    assertEquals(
      out.files["build/6_edges.tsv"],
      "skill_id\tprereq_id\tsource\naddition\tcounting\tpick\nmultiplication\taddition\tpick\n",
    );
  }),
);

// 33 skills share one topic and one prereq, past PER_TOPIC_CAP (30). "far" is
// the last in line at the cap and has a second prereq.
Deno.test(
  "postproc: a hub cap never takes the last prereq of a skill",
  early(async () => {
    const ids = Array.from({ length: 33 }, (_, i) => `s${i}`);
    const row = (id: string) =>
      `${id}\t${id}\tThe skill ${id}.\tfoundation\t\t\tarithmetic\t\t\t`;
    const out = await runIn("postproc", {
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
    assertEquals(out.code, 0, out.stderr);
    const edges = out.files["build/6_edges.tsv"].split("\n");
    assertEquals(edges.filter((e) => /^s\d+\tcounting\t/.test(e)).length, 33);
    assertEquals(edges.filter((e) => e.startsWith("far\t")), [
      "far\taddition\tpick",
    ]);
  }),
);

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
// prereq. accounting-records matches the junk-topic regex for tag slugs.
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

// Both ancestors share "multiplication" with the skill, through its topic
// arithmetic. Only one has every word in the skill.
Deno.test(
  "finalize: an ancestor of a topic needs every word in the skill",
  early(async () => {
    // A topic of under 4 skills drops, so four drills share each ancestor.
    const b = finalBuild();
    for (const n of [1, 2, 3, 4]) {
      b["build/3b_tagged_deduped.tsv"] +=
        `drill-${n}\tdrill-${n}\tA multiplication drill.\tfoundation\tgrade:1\t\tarithmetic\t\t\t\n`;
      b["build/4_difficulty.tsv"] += `drill-${n}\t1\n`;
      b["build/5d_testable.tsv.gz"] += `drill-${n}\ttask\n`;
    }
    const { code, stderr, files } = await runIn("finalize", {
      ...b,
      "build/1j_lcsh_tree.tsv":
        "arithmetic\tmultiplication-tables,multiplications\n",
      "build/1k_dbpedia_tree.tsv": "",
    });
    assertEquals(code, 0, stderr);
    const row = files["skills.tsv"].split("\n").find((l) =>
      l.startsWith("drill-1\t")
    )!;
    const topics = row.split("\t")[7].split(",");
    assert(topics.includes("multiplications"), row);
    assert(!topics.includes("multiplication-tables"), row);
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
            "id\ttitle\tdescription\tsources\ttags\trefs\nAddition\tAddition\t\tlearningcommons\tgrade:1\t\n",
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
            "counting\taddition\tlearningcommons\t2\n",
        }),
        'build/1e_seed_edges.tsv:2: expected holdout as 0 or 1, received "2". Run: deno run -A pipeline.ts seed-edges',
      ],
      [
        "status",
        "2_ids",
        withFiles(goodBuild(), {
          "build/2_ids.tsv": goodBuild()["build/2_ids.tsv"] + "counting\n",
        }),
        'build/2_ids.tsv:11: expected unique id, received a second "counting". Run: deno run -A pipeline.ts embed',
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
        "status",
        "skills.tsv",
        withFiles(goodBuild(), {
          "skills.tsv": goodBuild()["skills.tsv"] +
            "late\tlate\tlate\t\t0\t\t\t\t\t\tfoundation\t\t\n",
        }),
        'skills.tsv:12: expected difficulty as an integer 1–20, received "0". Run: deno run -A pipeline.ts finalize',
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
            "counting\taddition\tlearningcommons\t0\nghost\taddition\tlearningcommons\t1\n",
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
        "build/3b_tagged_deduped.tsv:2: expected sources as distinct sources joined by commas, each one of esco,",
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
      ["constructor", {}, 'received "constructor"'],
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
        { "build/1c_summarize.tsv": "a\tdone\nb\thal" },
        "build/1c_summarize.tsv: expected a newline after the last row",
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

// data/_foundations.json supplies the hub concepts that a source splits into
// grade variants. A foundation may merge into an existing skill, so the check
// follows its foundation:<id> tag.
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
    lc.filter((c) => [c[1], c[2]].some((x) => /<\/?[a-z][^>]*>/i.test(x)))
      .length,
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

// Stage list over a temp data dir whose Learning Commons folder holds only
// `files`. A file of build/ appends to the copy there. Name no other data/
// folder: it links to the repo's.
const listRun = async (files: Fixture, outFiles: string[] = []) => {
  const dir = listDir("learningcommons");
  for (const [path, body] of Object.entries(files)) {
    Deno.writeFileSync(
      `${dir}/${path}`,
      typeof body === "string" ? new TextEncoder().encode(body) : body,
      { append: true },
    );
  }
  const out = await run(["list"], dir, LIST_BOUND_MS);
  const read = outFiles.map((f): [string, string] => [
    f,
    // A failed stage can write nothing; the caller asserts on its stderr.
    out.success ? Deno.readTextFileSync(`${dir}/${f}`) : "",
  ]);
  Deno.removeSync(dir, { recursive: true });
  return {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
    files: Object.fromEntries(read),
  };
};

// A Component is a sub-standard. Of two long statements only the aligned one
// keeps a row, for stage enrich to summarize. A pointer drops, a skill that
// mentions a grade or carries a grade note stays.
Deno.test(
  "list: a Component and an aligned long statement keep a row; a statement that only points elsewhere drops",
  early(async () => {
    const long = (what: string) =>
      `Compare and sort ${what} by the number and the length of their sides and by the size of each angle`;
    const texts: [string, string, string?][] = [
      ["k1", "Multiply a fraction by a whole number", "Component"],
      ["k2", long("shapes")],
      ["k3", long("angles")],
      ["k4", "Fractions", "Topic"],
      ["k5", "Apply grammar conventions mastered in previous grades."],
      ["k6", "Recall facts to answer a question. (Begins in grade 4)"],
      ["k7", "Not applicable to RL. Explain how an author uses reasons"],
      ["k8", "Show 5 as a sum of parts. *For example, 2 + 3. * "],
      ["k9", "Find the value of 2 *x"],
      ["k10", "Study the unit that begins in grade 8, then compare it"],
      ["p1", "See CCSS W.4.1, W.4.2"],
      ["p2", "Examples: Greek, Roman, and Aztec"],
      ["p3", "This progression ends in 5th grade"],
      ["p4", "(Text Complexity, 2-12) Introduced in Grade Two"],
      ["p5", "Mastered in preschool"],
      ["p6", "Not applicable to literature"],
      ["p7", "Taxes Intentionally Blank"],
    ];
    const { code, stderr, files } = await listRun({
      "data/learningcommons/graph.jsonl.gz": await lcExtractOf(["F0"], [
        ...texts.map(([id, text, type = "Standard"]) => ({
          k: "item",
          id,
          text,
          code: "",
          type,
          grades: ["4"],
          attribution: 0,
        })),
        { k: "edge", rel: "hasStandardAlignment", from: "k1", to: "k2" },
      ]),
    }, ["build/1_skills.tsv", "build/1n_rejected.tsv"]);
    assertEquals(code, 0, stderr);
    const title = new Map(
      files["build/1_skills.tsv"].split("\n").map((l) => l.split("\t"))
        .filter((c) => c[5]?.startsWith("learningcommons:")).map((
          c,
        ) => [c[5].slice("learningcommons:".length), c[1]]),
    );
    assertEquals([...title.keys()].sort(), [
      "k1",
      "k10",
      "k2",
      "k5",
      "k6",
      "k7",
      "k8",
      "k9",
    ]);
    assertEquals(["k6", "k7", "k8", "k9"].map((k) => title.get(k)), [
      "Recall facts to answer a question",
      "Explain how an author uses reasons",
      "Show 5 as a sum of parts. For example, 2 + 3",
      "Find the value of 2 *x",
    ]);
    const dropped = files["build/1n_rejected.tsv"].split("\n").filter((l) =>
      l.startsWith("learningcommons:")
    ).sort();
    assertEquals(dropped, [
      "learningcommons:k3\tlong-title",
      "learningcommons:k4\tscaffolding-type",
      ...["p1", "p2", "p3", "p4", "p5", "p6", "p7"].map((p) =>
        `learningcommons:${p}\tscaffolding-pattern`
      ),
    ]);
  }),
);

// Stage list over Learning Commons standards whose titles share a key: s1
// and s2, two codes of one framework, summarize to one title; g1, g2, and g3
// share a key in three frameworks, g2 at another grade; o1 (grades 3-5) and
// o2 (grades 4-6) share a key and grades 4 and 5; p1 and p2, two codes of
// one framework, clean to one text. w1 and w2: one statement at grades 1 and 4 in
// two frameworks. c1 and c2: two statements at grades 1 and 2 whose summaries
// collide.
Deno.test(
  "list: the text and key merges keep two standards of one framework apart, and the key merge rows that share no grade; one statement at two grades is one row; two statements whose summaries collide at two grades are two",
  early(async () => {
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
    const { code, stderr, files } = await listRun({
      "data/learningcommons/graph.jsonl.gz": await lcExtractOf([
        "F0",
        "F1",
        "F2",
      ], [
        item("s1", "Solve word problems within 20", 0, "3", "3.OA.A.1"),
        item("s2", "Solve word problems within 100", 0, "3", "3.OA.A.2"),
        item("g1", "Count objects in a line", 0, "1", "1.CC.1"),
        item("g2", "Count Objects in a line", 1, "2", "2.CC.1"),
        item("g3", "Count objects in a Line", 2, "1", "1.C.1"),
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
      "build/1c_summarize.tsv":
        "solve-word-problems-within-20\tSolving word problems with sums\nsolve-word-problems-within-100\tSolving word problems with sums\nadd-numbers-within-20\tAdding numbers with sums\nadd-numbers-within-100\tAdding numbers with sums\n",
    }, ["build/1_skills.tsv"]);
    assertEquals(code, 0, stderr);
    const cols = files["build/1_skills.tsv"].split("\n").map((l) =>
      l.split("\t")
    );
    const rowOf = (id: string) => {
      const r = cols.filter((c) =>
        c[5]?.split(",").includes(`learningcommons:${id}`)
      );
      assertEquals(r.length, 1, `rows of ${id}`);
      return r[0][0];
    };
    assertEquals([rowOf("s1"), rowOf("s2")].sort(), [
      "solving-word-problems-with-sums",
      "solving-word-problems-with-sums-2",
    ]);
    assertEquals(rowOf("g1"), rowOf("g3"));
    assert(rowOf("g1") !== rowOf("g2"), "g1 and g2 share no grade");
    assertEquals(rowOf("o1"), rowOf("o2"));
    assert(rowOf("p1") !== rowOf("p2"), "p1 and p2: one text, two codes");
    assertEquals(rowOf("w1"), rowOf("w2"));
    assert(rowOf("c1") !== rowOf("c2"), "grades 1 and 2, two statements");
  }),
);

// Embeddings: one orthogonal axis per group, so a group of rows shares a vector.
Deno.test(
  "dedupe: an alignment edge merges; an O*NET child with its parent's title merges into it; two ESCO concepts, or an ESCO group and any row, never merge; a merged skill names every source and ref of its group; a refused item drops; each ESCO row and each O*NET child row takes its parent, and the other broader concepts and O*NET element topics become spine topics",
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
      // Claude refused the prompt of a tool, which drops.
      ["biological-toxins", "Biological toxins", "onet", "onet:tool", 18],
    ];
    const refsOf: Record<string, string> = {
      "operate-forklifts": `esco:${ESCO_A}`,
      "forklifts-operate": "onet:9.9",
      sql: `esco:${ESCO_B}`,
      "sql-2": `esco:${ESCO_G}`,
      languages: "esco:isced-f/02",
      "review-art": `esco:${ESCO_D}`,
      "review-art-2": "onet:4.A.1.a.1.I01.D01",
      gizmos: "onet:tool/11111111",
      mathematics: "onet:2.C.4.a",
      "biological-toxins": "onet:tool/33333333",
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
      "build/1l_topic_refs.tsv":
        "Differential equations--Numerical solutions\n",
      // The forklift title of O*NET is the same skill as ESCO's A.
      "build/3d_onet_links.tsv":
        `ref\tlink\ttarget\nonet:9.9\tsame\tesco:${ESCO_A}\nonet:4.A.1.a.1.I01.D01\tchild\tesco:${ESCO_D}\nonet:tool/11111111\trare\t\nonet:tool/33333333\trefused\t\nesco:${ESCO_A}\ttopic\tonet:2.C.4.a\n`,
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
      "ref\treason\nonet:tool/11111111\tonet-rare\nonet:tool/33333333\tclaude-refused\n",
    );
    // The alignment pair merges; the unaligned pair with one vector stays
    // apart.
    const pairs = files["build/3b_aliases.tsv"].split("\n").slice(1)
      .filter((l) => l).map((l) => l.split("\t").sort().join("+")).sort();
    assertEquals(pairs, [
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
      `esco:${ESCO_D},onet:4.A.1.a.1.I01.D01`,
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
      "build/1l_topic_refs.tsv":
        "Differential equations--Numerical solutions\n",
      "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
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

Deno.test(
  "dedupe: two standards of two frameworks that start at one grade merge at cosine 0.92 with no topic, unless they share a framework, start at two grades, or name two numbers",
  early(async () => {
    // id, title, tags, node framework, node code, axis, cosine to the axis
    // (the rest on axis + 1).
    const rows: [string, string, string, number, string, number, number][] = [
      // Twins: merge.
      [
        "tw-a",
        "Name all upper and lowercase letters",
        "grade:K",
        0,
        "K.RF.1d",
        0,
        1,
      ],
      [
        "tw-b",
        "Recognize and name all uppercase and lowercase letters",
        "grade:K",
        1,
        "RF.K.1.D",
        0,
        0.95,
      ],
      // Cosine under 0.92: apart.
      ["lo-a", "Identify common types of texts", "grade:1", 0, "1.RL.5", 2, 1],
      [
        "lo-b",
        "Recognize common types of text by listening",
        "grade:1",
        1,
        "RL.1.5",
        2,
        0.9,
      ],
      // One framework, no codes: apart.
      ["fw-a", "Greek geometry", "grade:10", 2, "", 4, 1],
      ["fw-b", "Greek algebra and number sense", "grade:10", 2, "", 4, 0.95],
      // Two start grades: apart.
      ["gr-a", "Describe goods and services", "grade:1", 0, "1.E.1", 6, 1],
      [
        "gr-b",
        "Distinguish goods and services",
        "grade:2",
        1,
        "2.E.1",
        6,
        0.95,
      ],
      // Two numbers: apart.
      ["nu-a", "Count to 20 by ones", "grade:K", 0, "K.CC.1", 8, 1],
      ["nu-b", "Count to 100 by ones", "grade:K", 1, "K.CC.A.1", 8, 0.95],
      // Two numbers in words: apart.
      [
        "wd-a",
        "Follow simple one and two step oral directions",
        "grade:K",
        0,
        "K.SL.1",
        10,
        1,
      ],
      [
        "wd-b",
        "Follow simple two or three step oral directions",
        "grade:K",
        1,
        "SL.K.1",
        10,
        0.96,
      ],
      // Two tens in words: apart.
      ["te-a", "Count to thirty by ones", "grade:K", 0, "K.CC.2", 14, 1],
      ["te-b", "Count to fifty by ones", "grade:K", 1, "K.CC.A.2", 14, 0.96],
      // A heading that shares a word with a standard: apart.
      ["hd-a", "I: Using Evidence (UE)", "grade:3", 0, "", 12, 1],
      [
        "hd-b",
        "Evaluate sources and use evidence to support a claim",
        "grade:3",
        1,
        "3.H.2",
        12,
        0.93,
      ],
    ];
    const emb = new Float32Array(rows.length * 768);
    rows.forEach(([, , , , , axis, c], i) => {
      emb[i * 768 + axis] = c;
      emb[i * 768 + axis + 1] = Math.sqrt(1 - c * c);
    });
    const { code, stderr, files } = await runIn("dedupe", {
      "build/3_tagged.tsv": [
        "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs",
        ...rows.map(([id, title, tags]) =>
          [
            id,
            title,
            "",
            "learningcommons",
            tags,
            "",
            "",
            `learningcommons:n-${id}`,
          ]
            .join("\t")
        ),
      ].join("\n") + "\n",
      "build/2_ids.tsv": rows.map(([id]) => id).join("\n") + "\n",
      "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      "build/1j_lcsh_tree.tsv": "",
      "build/1k_dbpedia_tree.tsv": "",
      "build/1l_topic_refs.tsv":
        "Differential equations--Numerical solutions\n",
      "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
      "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([]),
      "build/1m_lc_ids.tsv": [
        "node_id\tskill_id",
        ...rows.map(([id]) => `n-${id}\t${id}`),
      ].join("\n") + "\n",
      "data/learningcommons/graph.jsonl.gz": [
        { k: "attributions", statements: ["F0", "F1", "F2"] },
        ...rows.map(([id, title, , framework, code]) => ({
          k: "item",
          id: `n-${id}`,
          text: title,
          code,
          type: "Standard",
          grades: ["K"],
          attribution: framework,
        })),
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    }, ["build/3b_aliases.tsv"]);
    assertEquals(code, 0, stderr);
    const pairs = files["build/3b_aliases.tsv"].split("\n").slice(1)
      .filter((l) => l).map((l) => l.split("\t").sort().join("+")).sort();
    assertEquals(pairs, ["tw-a+tw-b"]);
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
    "build/1l_topic_refs.tsv": "",
    "build/3d_onet_links.tsv": `ref\tlink\ttarget\n${links}`,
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
Deno.test(
  "onet: the cached answers become links, a rare tool, a refused tool, and element topics; a gone ref's answer drops, and a refused one stays; each ref of a row takes the row's one answer, with no prompt",
  early(async () => {
    const { code, stderr, stdout, files, bodies } = await runClaude(
      "onet",
      onetBuild(),
      ["build/3d_onet_links.tsv", "build/3c_onet_map.tsv.gz"],
    );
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
  }),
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

// The widgets tool has no cached answer, and Claude refuses its prompt on the
// first ask; `second` is the second ask.
const onetRefusal = (second: "end_turn" | "refusal" | "max_tokens") => {
  const build = onetBuild();
  build["build/3c_onet_map.tsv.gz"] =
    (build["build/3c_onet_map.tsv.gz"] as string)
      .replace("onet:tool/22222222\trefused\n", "");
  return runClaude(
    "onet",
    build,
    [
      "build/3c_onet_map.tsv.gz",
      "build/3d_onet_links.tsv",
      "build/spend.tsv",
    ],
    (k) =>
      second === "max_tokens"
        ? { stop_reason: "max_tokens", text: '{"answer":"no' }
        : k === 1 || second === "refusal"
        ? { stop_reason: "refusal", text: "" }
        : { stop_reason: "end_turn", text: '{"answer":"none"}' },
  );
};
Deno.test(
  "onet: a refused prompt stays open, and the second ask answers it",
  early(async () => {
    const { code, stderr, files, bodies } = await onetRefusal("end_turn");
    assertEquals(code, 0, stderr);
    assertEquals(bodies.length, 2, stderr);
    assert(stderr.includes("refused onet:tool/22222222 (ask 1 of 2)"), stderr);
    assert(
      files["build/3c_onet_map.tsv.gz"].includes("onet:tool/22222222\tnone\n"),
      stderr,
    );
    // One row for each batch, with its own tokens.
    assert(
      /^batch\tday\tin_tokens\tout_tokens\nb0\t\d{4}-\d\d-\d\d\t1\t1\nb1\t\S+\t1\t1\n$/
        .test(files["build/spend.tsv"]),
      files["build/spend.tsv"],
    );
  }),
);
Deno.test(
  "onet: a prompt refused twice caches refused, and its ref links refused",
  early(async () => {
    const { code, stderr, files, bodies } = await onetRefusal("refusal");
    assertEquals(code, 0, stderr);
    assertEquals(bodies.length, 2, stderr);
    assert(
      files["build/3c_onet_map.tsv.gz"].includes(
        "onet:tool/22222222\trefused\n",
      ),
      stderr,
    );
    assert(
      files["build/3d_onet_links.tsv"].includes(
        "onet:tool/22222222\trefused\t",
      ),
      stderr,
    );
  }),
);
Deno.test(
  "onet: a reply cut at max_tokens is rejected and stays uncached, and the stage stops",
  early(async () => {
    const { code, stderr, files, bodies } = await onetRefusal("max_tokens");
    assertEquals(code, 1, stderr);
    assertEquals(bodies.length, 1, stderr);
    assert(
      stderr.includes("rejected onet:tool/22222222 (max_tokens)") &&
        stderr.includes("received none for 1 (1 tool)"),
      stderr,
    );
    assert(
      !files["build/3c_onet_map.tsv.gz"].includes("onet:tool/22222222"),
      stderr,
    );
  }),
);

// A malformed cache row stops the stage: no prune deletes a paid answer it
// cannot read.
Deno.test(
  "onet: a malformed cache row stops the stage",
  early(async () => {
    const build = onetBuild();
    build["build/3c_onet_map.tsv.gz"] =
      (build["build/3c_onet_map.tsv.gz"] as string)
        .replace("onet:tool/11111111\tnone\n", "onet:tool/11111111\tsame\n");
    const { code, stderr } = await runIn("onet", build, [], { SKIP_LLM: "1" });
    assertEquals(code, 1, stderr);
    assert(
      stderr.includes(
        "build/3c_onet_map.tsv.gz: expected the answer of onet:tool/11111111 as",
      ) &&
        stderr.includes(
          'received "same". Delete that row, then rerun stage onet: it asks again for that ref.',
        ),
      stderr,
    );
  }),
);

// Stage embed pads a short text with its tags, and a short text with no tags
// pads with its own title.
Deno.test(
  "embed: a short text pads with its tags, and a short text with no tags pads with itself",
  early(async () => {
    const { code, stderr, files } = await runIn("embed", {
      "build/1_skills.tsv": [
        "id\ttitle\tdescription\tsources\ttags\trefs",
        "bihari\tBihari\t\tfoundation\t\t",
        "count\tCount\t\tlearningcommons\tlearningcommons:component,grade:K\tlearningcommons:n1",
      ].join("\n") + "\n",
      "build/2_cache.bin": await embedCache([
        ["Bihari. Skill: Bihari. Bihari.", 1],
        ["Count. learningcommons:component grade:K", 2],
      ]),
    }, ["build/2_ids.tsv"]);
    assertEquals(code, 0, stderr);
    assert(stderr.includes("[embed] embedding 2 (0 new)"), stderr);
    assertEquals(files["build/2_ids.tsv"], "bihari\ncount\n");
  }),
);
Deno.test(
  "embed: 6 skills with one vector, or with NaN vectors, stop the stage and keep the old vectors",
  early(async () => {
    const names = ["Bihari", "Oriya", "Tamil", "Telugu", "Konkani", "Sindhi"];
    const cases: [number, string][] = [
      [
        1,
        "expected at most 5 skills per vector, received 1 groups of more, the first of 6: bihari, oriya, tamil, telugu, konkani, sindhi.",
      ],
      [NaN, "expected finite vectors, received "],
    ];
    await Promise.all(cases.map(async ([x, expected]) => {
      const { code, stderr, files } = await runIn("embed", {
        "build/1_skills.tsv": [
          "id\ttitle\tdescription\tsources\ttags\trefs",
          ...names.map((n) => `${n.toLowerCase()}\t${n}\t\tfoundation\t\t`),
        ].join("\n") + "\n",
        "build/2_cache.bin": await embedCache(
          names.map((n) => [`${n}. Skill: ${n}. ${n}.`, x]),
        ),
        "build/2_ids.tsv": "old\n",
      }, ["build/2_ids.tsv"]);
      assertEquals(code, 1, stderr);
      assert(stderr.includes(expected), stderr);
      assertEquals(files["build/2_ids.tsv"], "old\n");
    }));
  }),
);

// Every vector is equal, so only the words decide. The skill shares
// "solutions" with the first topic, but no word of its head, and "trends" lacks the short word "war". The fillers keep
// both topics under the hit cap (IDF_MAX).
Deno.test(
  "tag: a topic needs every word of its head in the skill",
  early(async () => {
    const refs = [
      "Differential equations--Numerical solutions",
      "Subtraction",
      "War--Economic aspects",
      "Laboratories",
      "Viruses",
    ];
    const ids = [
      "estimate",
      "solve",
      "trends",
      "bench",
      "pcr",
      ...Array.from({ length: 150 }, (_, i) => `filler-${i}`),
    ];
    const title: Record<string, string> = {
      estimate: "Estimating multistep subtraction solutions",
      solve: "Solve a differential equation",
      trends: "Forecast economic aspects",
      bench: "Clean a chemistry laboratory",
      pcr: "Test for a virus",
    };
    const ratings = "O*NET-SOC Code\tElement ID\tScale ID\tData Value\n";
    const { code, stderr, files } = await runIn("tag", {
      "data/esco/occupationSkillRelations_en.csv":
        "occupationLabel,relationType,skillLabel\n",
      "data/esco/broaderRelationsSkillPillar_en.csv":
        "conceptUri,conceptLabel,broaderUri,broaderLabel\n",
      "data/onet/Occupation Data.txt": "O*NET-SOC Code\tTitle\n",
      "data/onet/Content Model Reference.txt": "Element ID\tElement Name\n",
      "data/onet/Skills.txt": ratings,
      "data/onet/Knowledge.txt": ratings,
      "data/onet/Abilities.txt": ratings,
      "build/1_skills.tsv": "id\ttitle\tdescription\tsources\ttags\trefs\n" +
        ids.map((id) =>
          `${id}\t${title[id] ?? "Bake bread"}\t\tlearningcommons\t\t\n`
        ).join(""),
      "build/2_ids.tsv": ids.join("\n") + "\n",
      "build/2_embeddings.bin": oneAxis(ids.length),
      "build/1l_topic_refs.tsv": refs.join("\n") + "\n",
      "build/2_cache.bin": await embedCache(refs.map((r) => [r, 1])),
    }, ["build/3_tagged.tsv"]);
    assertEquals(code, 0, stderr);
    assertEquals(
      files["build/3_tagged.tsv"].split("\n").slice(1, 6).map((l) =>
        l.split("\t")[6]
      ),
      [
        "subtraction",
        "differential-equations-numerical-solutions",
        "",
        "laboratories",
        "viruses",
      ],
    );
  }),
);

// Each skill sits near the other three, which vote for their topics. "estimate"
// holds no word of the first topic's head, and "arithmetic" is no topic ref.
Deno.test(
  "dedupe: a neighbour's topic needs every word of its head in the skill, as in stage tag",
  early(async () => {
    const voted = "differential-equations-numerical-solutions,arithmetic";
    const skills = [
      ["estimate", "Estimating subtraction solutions", ""],
      ["euler", "Euler solutions", voted],
      ["runge", "Runge solutions", voted],
      ["adams", "Adams solutions", voted],
    ];
    const emb = new Float32Array(skills.length * 768);
    skills.forEach((_, i) => {
      emb[i * 768] = 0.8;
      emb[i * 768 + 1 + i] = 0.6;
    });
    const { code, stderr, files } = await runIn("dedupe", {
      "build/3_tagged.tsv": [
        "id\ttitle\tdescription\tsources\ttags\toccupations\ttopics\trefs",
        ...skills.map(([id, title, topics]) =>
          [id, title, "", "learningcommons", "", "", topics, ""].join("\t")
        ),
      ].join("\n") + "\n",
      "build/2_ids.tsv": skills.map(([id]) => id).join("\n") + "\n",
      "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      "build/1j_lcsh_tree.tsv": "",
      "build/1k_dbpedia_tree.tsv": "",
      "build/1l_topic_refs.tsv":
        "Differential equations--Numerical solutions\n",
      "build/3d_onet_links.tsv": "ref\tlink\ttarget\n",
      "build/1m_lc_ids.tsv": "node_id\tskill_id\nm-a\teuler\n",
      "data/esco/broaderRelationsSkillPillar_en.csv": escoBroaderCsv([]),
      "data/learningcommons/graph.jsonl.gz": await lcExtract([
        lcItem("m-a", "Euler solutions"),
      ]),
    }, ["build/3b_tagged_deduped.tsv"]);
    assertEquals(code, 0, stderr);
    assertEquals(
      files["build/3b_tagged_deduped.tsv"].split("\n").find((l) =>
        l.startsWith("estimate\t")
      )?.split("\t")[6],
      "arithmetic",
    );
  }),
);

// Stage downward: four ESCO skills, a group, the O*NET elements Mathematics
// and Chemistry, an O*NET technology under one skill, and Learning Commons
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
    "onet:tech",
    "onet:tech/dose%20app",
    "calculate-dosages\t",
    [[0, 1]],
  ],
  lcStd("multiply-fractions", "Multiply fractions", "grade:5", "m1", [[0, 1]]),
  lcStd(
    "use-ratios",
    "Use ratios",
    "grade:6",
    "n1",
    [[0, 1], [1, 0.5]],
    "Compare two quantities.",
  ),
  // A math standard that restates the skill: first by the skill's embedding,
  // third by the sum of the skill's and the element's.
  lcStd("compute-doses", "Compute medicine doses", "grade:7", "m3", [
    [0, 0.2],
    [1, 1],
  ]),
  lcStd("count-objects", "Count objects", "grade:K", "k1", [[0, 0.5], [1, 1]]),
  lcStd("pay-with-coins", "Pay with coins", "grade:3", "c1", [[1, 1]]),
  // Between the fourth and the fifth filler by Calculate dosages.
  lcStd("write-an-essay", "Write an essay", "grade:9,grade:10", "e1", [[
    0,
    0.6,
  ], [1, 0.6]]),
  // The statement of Multiply fractions in another state's set, worded with
  // a stopword: one candidate with it.
  lcStd("multiply-the-fractions", "Multiply the fractions", "grade:5", "m2", [[
    0,
    1,
  ], [2, 0.3]]),
  // Six ELA fillers: the first four fill the 10 slots.
  ...Array.from(
    { length: 6 },
    (_, n): DownwardRow =>
      lcStd(
        `filler-${n + 1}`,
        `Filler ${FILLERS[n]}`,
        "grade:7",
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
    "esco:knowledge,grade:5",
    `esco:${ESCO_N}`,
    "\t",
    [[8, 1], [1, 0.1]],
  ],
  lcStd("recite-a-prayer", "Recite a prayer", "grade:3", "r1", [[1, 1], [
    5,
    0.05,
  ]]),
  ["addition", "Addition", "", "foundation,grade:K", "", "\t", [[0, 1], [
    1,
    0.3,
  ]]],
  lcStd("balance-equations", "Balance equations", "grade:10", "q1", [[20, 1]]),
  // A seed end far from every skill: the seed tier shows it first.
  lcStd("add-within-100", "Add within 100", "grade:2", "a1", [[30, 1]]),
];
Object.assign(downwardFramework, {
  m1: 0,
  n1: 0,
  m3: 0,
  c1: 0,
  m2: 0,
  p1: 0,
  q1: 2,
  a1: 0,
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
    // Addition has no ref, so it is no candidate.
    "build/1e_seed_edges.tsv": seedHeader +
      "addition\tadd-within-100\tfoundation\t0\n",
    "build/3b_aliases.tsv": "dropped_id\tcanonical_id\n",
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
Deno.test(
  "downward: a standard with no known subject or no ref leaves the pool; an O*NET element bridges to an academic subject of its nearest standards; tier 1 shows the nearest seed end, tier 2 queries with the skill plus the element, tier 3 with the skill, one candidate per statement, in 10 full slots; a new prompt version, a changed skill, or a gone standard asks again, unless SKIP_LLM=1; links name the picked rows, and whether one sits in a bridged subject",
  early(async () => {
    const build = await downwardBuild();
    const [{ code, stderr, stdout, bodies, files }, skip] = await Promise.all([
      runClaude(
        "downward",
        build,
        ["build/3i_downward_map.tsv.gz", "build/3j_downward_links.tsv"],
        (_, prompt) =>
          prompt.includes("Skill: Tolerate stress")
            ? { stop_reason: "refusal", text: "" }
            : {
              stop_reason: "end_turn",
              text: '{"tag1":"2","tag2":"1","tag3":"-"}',
            },
      ),
      // Under SKIP_LLM=1 the three skills with no fresh answer link to nothing.
      runIn("downward", build, ["build/3j_downward_links.tsv"], {
        SKIP_LLM: "1",
      }),
    ]);
    assertEquals(code, 0, stderr);
    for (
      const line of [
        "[downward] pool: 14 of 17 school standards; out: 2 with no known subject, 1 with no ref",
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
      reqs.filter((r) => r.messages[0].content.includes(`Skill: ${skill}\n`))
        .map(
          (r) => r.messages[0].content.split("\n\nSkill: ")[1],
        );
    // Tier 1: the seed end Add within 100. Tier 2 by the sum of the skill and
    // Mathematics: Use ratios, Multiply fractions (Multiply the fractions is its
    // statement), then the sibling Compute medicine doses, which the skill alone
    // ranks first.
    assertEquals(prompt("Calculate dosages"), [
      [
        "Calculate dosages",
        "Description: Work out drug doses.",
        "O*NET areas: Mathematics",
        "",
        "Candidates:",
        "1. Add within 100 (grade 2)",
        "2. Use ratios (grade 6) — Compare two quantities.",
        "3. Multiply fractions (grade 5)",
        "4. Compute medicine doses (grade 7)",
        "5. Pay with coins (grade 3)",
        ...Array.from(
          { length: 4 },
          (_, n) => `${n + 6}. Filler ${FILLERS[n]} (grade 7)`,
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
        ])} tag learningcommons:n1 learningcommons:a1\n`,
        `esco:${ESCO_B}\t${await downwardHashOf("keep-records", [
          "Mathematics",
        ])} tag learningcommons:m1 learningcommons:a1\n`,
        `esco:${ESCO_D}\t${await downwardHashOf(
          "tolerate-stress",
          [],
        )} refused\n`,
        `esco:${ESCO_H}\t${await downwardHashOf(
          "lift-heavy-loads",
          [],
        )} none\n`,
      ]
    ) assert(map.includes(line), `${line}\n${map}`);
    assertEquals(
      files["build/3j_downward_links.tsv"],
      [
        "id\tstandards\treason\tsubject",
        "calculate-dosages\tuse-ratios,add-within-100\t\tin",
        "keep-records\tmultiply-fractions,add-within-100\t\tin",
        "lift-heavy-loads\t\tdownward-none\t",
        "tolerate-stress\t\tclaude-refused\t",
        "note-keeping\t\tdownward-none\t",
      ].join("\n") + "\n",
    );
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
  }),
);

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

Deno.test(
  "difficulty: only grades anchor; a workplace skill takes the raw score of the anchor it sits by; a skill with no anchor near it stops the stage",
  early(async () => {
    // Each skill sits on one axis; the budget task shares grade-low's.
    const build = (skills: [id: string, tags: string, axis: number][]) => {
      const emb = new Float32Array(skills.length * 768);
      skills.forEach(([, , axis], i) => emb[i * 768 + axis] = 1);
      return {
        "build/3b_tagged_deduped.tsv": [
          TAGGED_HEAD,
          ...skills.map(([id, tags]) =>
            [id, id, "", "foundation", tags, "", "", "", "", ""].join("\t")
          ),
        ].join("\n") + "\n",
        "build/2_ids.tsv": skills.map(([id]) => id).join("\n") + "\n",
        "build/2_embeddings.bin": new Uint8Array(emb.buffer),
      };
    };
    const near: [string, string, number][] = [
      ["grade-low", "grade:1", 0],
      ["grade-high", "grade:12", 1],
      ["do-the-budget", "", 0],
    ];
    const [ok, alone] = await Promise.all([
      runIn("difficulty", build(near), ["build/4_difficulty.tsv"]),
      runIn("difficulty", build([...near, ["alone", "", 2]])),
    ]);
    assertEquals(ok.code, 0, ok.stderr);
    assertEquals(
      ok.files["build/4_difficulty.tsv"],
      "id\tdifficulty_raw\ngrade-low\t2.0000\ngrade-high\t13.0000\ndo-the-budget\t2.0000\n",
    );
    assertEquals(alone.code, 1, alone.stderr);
    assert(
      alone.stderr.includes('received 1 with none, first "alone"'),
      alone.stderr,
    );
  }),
);

Deno.test(
  "list: a null Learning Commons line or a comma in a tag stops the stage with the file and line",
  early(async () => {
    const [nul, comma] = await Promise.all([
      listRun({
        "data/learningcommons/graph.jsonl.gz": await gzip(
          '{"k":"attributions","statements":["x"]}\nnull\n',
        ),
      }),
      listRun({
        "data/learningcommons/graph.jsonl.gz": await lcExtract([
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
// The cached embedding of "addition facts" points along the first skill's,
// counting (all fixture vectors are one), which shares no token, so it drops;
// "counting objects" matches counting, which has no prereq.
Deno.test(
  "status: a famous name resolves by embedding; one with no match or no prereq fails, and stdout stays one JSON object",
  early(async () => {
    const { score, stderr } = await runIn("status", {
      ...goodBuild(),
      "data/_famous.tsv":
        "name\naddition\ncalculus\ncounting objects\naddition facts\n",
      "build/2_cache.bin": await embedCache([
        ["counting objects", 1],
        ["addition facts", 1],
      ]),
    });
    assert(stderr.includes("fallback matched 1/2 "), stderr);
    assert(
      stderr.includes(
        "4 names; 1 match no skill (addition facts), 1 have no prereq (counting objects)",
      ),
      stderr,
    );
    assertEquals(
      score(
        "At least 90% of the names in data/_famous.tsv match a skill with a path.",
      ),
      2 / 4 / 0.9,
    );
  }),
);

const PRECISION = (source: string) =>
  `At least 80% of the judged random ${source} edges are right (100 verdicts).`;
Deno.test(
  "status: precision reads random verdicts on edges still in the graph, a condition of checks scores the share that pass, and hubs, long paths, spend, and a drop since the last build score below 1",
  early(async () => {
    const build = judged(70);
    // One snap edge left the graph: its verdict leaves the count.
    build["skills.tsv"] = (build["skills.tsv"] as string).replace(
      "\t3\tbase-0,base-1,",
      "\t3\tbase-0,",
    );
    // counting is a direct prereq of 1,123 skills, and one job skill
    // needs 330 in a chain.
    const chain = Array.from({ length: 1100 }, (_, i) => `link-${i}`);
    // The job skill heads the file, so the 1-in-45 sample takes it.
    const [head, ...body] = (build["skills.tsv"] as string).split("\n");
    build["skills.tsv"] = head + "\n" + chain.map((id, i) =>
      [
        id,
        id,
        id,
        "",
        i === 329 ? 12 : 3,
        i && i < 330 ? `counting,link-${i - 1}` : "counting",
        i === 329 ? "clerks" : "",
        "",
        "",
        "",
        "foundation",
        "",
        "",
      ].join("\t") + "\n"
    ).join("") + body.join("\n");
    build["build/3b_tagged_deduped.tsv"] += taggedRows(chain);
    // $45 this month, and an older batch outside the 30 days.
    const day = (ago: number) =>
      new Date(Date.now() - ago * 86400_000).toISOString().slice(0, 10);
    build["build/spend.tsv"] = `batch\tday\tin_tokens\tout_tokens\nb1\t${
      day(2)
    }\t100000000\t0\nb2\t${day(1)}\t0\t160000000\nb3\t${
      day(90)
    }\t900000000\t0\n`;
    const held =
      "At least 50% of held-out seed pairs are prereq paths in skills.tsv.";
    build["build/status.json"] = JSON.stringify({
      graded_at: "x",
      inputs: {},
      conditions: {},
      failed: [],
      last: { build: "x", truth: { [held]: 1, [PRECISION("pick")]: 0.9 } },
      previous: null,
    });
    // n3 and n4 hold two codes of one framework on the rows of n1 and n5: the
    // pair cannot join, and leaves the count.
    build["data/learningcommons/graph.jsonl.gz"] = lcAligned([
      ["n1", "n2"],
      ["n3", "n4"],
    ], { n3: "1.OA.1", n4: "1.OA.2" });
    build["build/1m_lc_ids.tsv"] +=
      "n3\tmultiplication\nn4\tmolecular-and-cellular-immunology\n";
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string)
        .replace(
          "\tonet:4.A.1.a.1.I01.D01\t",
          "\tonet:4.A.1.a.1.I01.D01,learningcommons:n3\t",
        )
        .replace("\tonet:2.A.1.e\t", "\tonet:2.A.1.e,learningcommons:n4\t");
    // The forest check fails, and the other checks of its condition pass.
    build["build/3b_tagged_deduped.tsv"] =
      (build["build/3b_tagged_deduped.tsv"] as string).replace(
        ",learningcommons:n3\taddition\t",
        ",learningcommons:n3\tghost\t",
      );
    const { score, stderr, code } = await runIn("status", build);
    assertEquals(code, 1, stderr);
    const near = (name: string, want: number) =>
      assert(
        Math.abs(score(name) - want) < 1e-4,
        `${name}: ${score(name)}, want ${want}\n${stderr}`,
      );
    // Wilson's low end of 70 of 100 is 0.6042; of 69 of 99, 0.6004.
    near(PRECISION("pick"), 0.604155 / 0.8);
    assert(
      stderr.includes("69/99 judged random snap edges are right"),
      stderr,
    );
    near("No skill is a direct prereq of over 200 skills.", 1 - 923 / 1800);
    near(
      "The median job skill needs at most 60 prereqs, direct and indirect.",
      1 - 270 / 540,
    );
    near(
      "Claude batches cost under $30 in the 30 days before the build.",
      1 - 15 / 30,
    );
    near(
      "No truth score fell by over 0.02 since the last build.",
      1 - (0.9 - 0.604155 / 0.8 - 0.02) / 0.18,
    );
    near(
      "The graph is sound: a DAG that keeps its seeds, inside a forest of parents.",
      8 / 9,
    );
    assert(
      stderr.includes(
        "1/2 alignments on one row or a parent and child; 1 cannot join",
      ),
      stderr,
    );
    near(
      "At least 95% of the Learning Commons alignments that can join land on one row, or on a parent and its child.",
      1 / 0.95,
    );
  }),
);

Deno.test(
  "status: a regrade and a failed build keep the baseline of the last whole build; report names each failed check",
  early(async () => {
    const DROP = "No truth score fell by over 0.02 since the last build.";
    const dir = writeFixture(judged());
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    const at = `${dir}/skills.tsv`;
    const good = Deno.readTextFileSync(at);
    const gradeNow = async () => {
      const r = await run(["status"], dir, 10_000);
      const out = text(r.stdout);
      assert(out, text(r.stderr));
      return JSON.parse(out)[DROP]["0"] as number;
    };
    assert(await gradeNow() >= 1, "first build");
    // multiplication no longer needs addition: a held-out pair loses its path.
    const worse = good.replace("\t4\taddition\t", "\t4\t\t");
    assert(worse !== good);
    // A failed build leaves an old skills.tsv, so each truth check skips.
    const hourAgo = new Date(Date.now() - 3_600_000);
    Deno.utimeSync(at, hourAgo, hourAgo);
    assertEquals(await gradeNow(), 0);
    Deno.writeTextFileSync(at, worse);
    assertEquals(await gradeNow(), 0, "the build after a failed one");
    // The same content with a new mtime is the same build.
    Deno.writeTextFileSync(at, worse);
    assertEquals(await gradeNow(), 0, "a regrade");
    const report = await run(["report"], dir, 10_000);
    assert(
      text(report.stderr).includes("below 1: At least 50% of held-out"),
      text(report.stderr),
    );
    Deno.removeSync(dir, { recursive: true });
  }),
);

Deno.test("resumableClaude: a cached target sends nothing; an uncached one needs the key", async () => {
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
      // Stage dedupe merged the row "Financial Accounting" into it.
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
    // One red condition is enough to exit 1.
    assertEquals(all.code, 1, all.stderr);
    assertEquals(empty.code, 1, empty.stderr);
    assert(
      empty.stderr.includes(
        "build/7_stats.json: expected at least one skill, received 0",
      ),
      empty.stderr,
    );
    assertEquals(cycle.code, 1, cycle.stderr);
    assert(
      cycle.stderr.includes("expected a DAG") &&
        cycle.stderr.includes("counting"),
      cycle.stderr,
    );
  }),
);

Deno.test(
  "seed-edges: Learning Commons pairs resolve by node id through the aliases, and foundation pairs by skill id through them; a self-loop and a node with no skill go to quarantine; a foundation with no row stops the stage",
  early(async () => {
    const foundation = (title: string) => ({
      id: title.toLowerCase(),
      title,
      description: `About ${title}.`,
    });
    // buildsTowards runs prereq to dependent. n2 -> n1 resolves through an
    // alias, and n6 -> n2 folds into one skill through it. n7 and n8 hold no
    // skill. m1 to m6 name one pair: they keep the resolved share over the
    // floor of the stage. The alignment is no pair.
    const same = ["m1", "m2", "m3", "m4", "m5", "m6"];
    const builds = [
      ["n2", "n1"],
      ["n3", "n5"],
      ["n6", "n2"],
      ["n7", "n1"],
      ["n3", "n8"],
      ...same.map((m) => [m, "n5"]),
    ];
    const build = {
      "build/3b_tagged_deduped.tsv": TAGGED_HEAD + "\n" +
        taggedRows(["limit", "derivative", "integral", "series"]),
      "build/3b_aliases.tsv": "dropped_id\tcanonical_id\nslope\tderivative\n",
      "build/1m_lc_ids.tsv":
        "node_id\tskill_id\nn1\tlimit\nn2\tslope\nn3\tintegral\nn5\tseries\nn6\tderivative\n" +
        same.map((m) => `${m}\tlimit\n`).join(""),
      "data/learningcommons/graph.jsonl.gz": await lcExtract([
        ...["n1", "n2", "n3", "n5", "n6", "n7", "n8", ...same].map((id) =>
          lcItem(id, `Standard ${id}`)
        ),
        ...builds.map(([from, to]) => ({
          k: "edge",
          rel: "buildsTowards",
          from,
          to,
        })),
        { k: "edge", rel: "hasStandardAlignment", from: "n1", to: "n3" },
      ]),
      "data/_foundations.json": JSON.stringify({
        foundations: ["Slope", "Integral"].map(foundation),
        seed_edges: [
          { prereq: "slope", dependent: "integral" },
          { prereq: "slope", dependent_pattern: "^(derivative|series)$" },
        ],
      }),
    };
    const [ok, gone] = await Promise.all([
      runIn("seed-edges", build, [
        "build/1e_seed_edges.tsv",
        "build/1e_unresolved.tsv",
      ]),
      runIn("seed-edges", {
        ...build,
        "data/_foundations.json": JSON.stringify({
          foundations: ["Ghost", "Integral"].map(foundation),
          seed_edges: [{ prereq: "ghost", dependent: "integral" }],
        }),
      }),
    ]);
    assertEquals(ok.code, 0, ok.stderr);
    assertEquals(
      ok.files["build/1e_seed_edges.tsv"].split("\n").slice(1, -1).map((l) =>
        l.split("\t").slice(0, 3).join(" ")
      ).sort(),
      [
        "derivative integral foundation",
        "derivative limit learningcommons",
        "derivative series foundation",
        "integral series learningcommons",
        "limit series learningcommons",
      ],
    );
    assertEquals(
      ok.files["build/1e_unresolved.tsv"],
      [
        "src\tdst\tsource\traw\treason",
        "derivative\tderivative\tfoundation\tslope->derivative\tself-loop",
        "n6\tn2\tlearningcommons\tn6->n2\tself-loop",
        "n7\tn1\tlearningcommons\tn7->n1\tno-skill",
        "n3\tn8\tlearningcommons\tn3->n8\tno-skill",
      ].join("\n") + "\n",
    );
    assertEquals(gone.code, 1, gone.stderr);
    assert(
      gone.stderr.includes(
        'data/_foundations.json: expected each end of seed_edges on a row of build/3b_tagged_deduped.tsv, received "ghost" with none.',
      ),
      gone.stderr,
    );
  }),
);

// The audit viewer runs for real under deno serve on a three-skill fixture.
const AUDIT = new URL("./audit.ts", import.meta.url).pathname;
Deno.test(
  "audit: pages render, a verdict appends to the gold file, a second one for the pair is refused",
  early(async () => {
    const dir = Deno.makeTempDirSync({ prefix: "audit-" });
    Deno.mkdirSync(`${dir}/build`);
    Deno.mkdirSync(`${dir}/data`);
    const row = (id: string, band: number, prereqs: string, topics = "") =>
      `${id}\t${id}\t${id}\tAbout ${id}.\t${band}\t${prereqs}\t\t${topics}\t\t\tesco\t\t\n`;
    Deno.writeTextFileSync(
      `${dir}/skills.tsv`,
      "id\ttitle\tdisplay_title\tdescription\tdifficulty\tprereqs\toccupations\ttopics\tgrade_start\tgrade_end\tsources\tparent\trefs\n" +
        row("alpha", 1, "") + row("beta", 2, "alpha", "sums") +
        row("gamma", 3, "beta", "sums") +
        // Ten skills make the topic "sums" a badge; alpha sits outside it.
        Array.from({ length: 8 }, (_, i) => row(`drill-${i}`, 1, "", "sums"))
          .join(""),
    );
    Deno.writeTextFileSync(
      `${dir}/build/6_edges.tsv`,
      "skill_id\tprereq_id\tsource\nbeta\talpha\tpick\ngamma\tbeta\tsnap\n",
    );
    Deno.writeTextFileSync(
      `${dir}/data/_gold_edges.tsv`,
      "prereq\tskill\tlabel\twhy\tsample\nbeta\tgamma\t1\tGamma builds on beta.\t\nbeta\talpha\t0\tReversed.\t\n",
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
    try {
      // deno serve names its port on stderr once the server listens.
      let log = "";
      const reader = proc.stderr.pipeThrough(new TextDecoderStream())
        .getReader();
      for (let n = 0; !/:(\d+)\//.test(log); n++) {
        const { value, done } = await reader.read();
        if (done || n > 100) throw new Error(`audit: no listen line: ${log}`);
        log += value;
      }
      // Unread stderr would fill its pipe and stall the server.
      reader.cancel();
      const base = `http://localhost:${log.match(/:(\d+)\//)![1]}`;
      const get = async (path: string) => {
        const r = await fetch(base + path, { redirect: "manual" });
        return {
          status: r.status,
          body: await r.text(),
          to: r.headers.get("location"),
        };
      };
      const home = await get("/");
      assert(home.body.includes("11 skills, 2 edges, 9 roots."), home.body);
      const beta = await get("/skill/beta");
      assertEquals(beta.status, 200);
      // The gold row shows on its edge; the unjudged edge gets a form.
      assert(beta.body.includes("prereq Gamma builds on beta."), beta.body);
      assert(beta.body.includes('name="prereq" value="alpha"'), beta.body);
      assert(beta.body.includes("depth 1"), beta.body);
      // The neighbourhood draws alpha above beta and gamma below it.
      assertEquals(beta.body.match(/<rect /g)?.length, 3, beta.body);
      assert(home.body.includes("<h2>Edges between sources</h2>"), home.body);
      const tree = await get("/tree");
      assert(tree.body.includes("11 roots."), tree.body);
      const sample = await get("/sample?source=snap");
      assertEquals(sample.status, 302);
      assert((await get(sample.to!)).body.includes("/skill/gamma"));
      assertEquals((await get("/skill/nope")).status, 404);
      assert(beta.body.includes('href="/badge/sums"'), beta.body);
      const [members, needs] = (await get("/badge/sums")).body.split(
        "<h2>Needed first</h2>",
      );
      assertEquals(members.match(/<li>/g)?.length, 10);
      assertEquals(needs.match(/<li>/g)?.length, 1);
      assert(needs.includes("/skill/alpha"), needs);
      assertEquals((await get("/badge/nope")).status, 404);
      assertEquals((await get("/badge/%")).status, 400);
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
            back: "/sample?source=pick&seed=1",
          }),
        }).then(async (r) => ({ status: r.status, body: await r.text() }));
      assertEquals(
        (await post("Elsewhere.", "http://evil.example")).status,
        403,
      );
      assertEquals((await post("Not needed.")).status, 303);
      const again = await post("Twice.");
      assertEquals(again.status, 409, again.body);
      assertEquals(
        Deno.readTextFileSync(`${dir}/data/_gold_edges.tsv`).split("\n").slice(
          -2,
        ),
        ["alpha\tbeta\t0\tNot needed.\tpick", ""],
      );
      assert(
        (await get("/skill/beta")).body.includes("not prereq Not needed."),
      );
    } finally {
      proc.kill();
      await proc.status;
      Deno.removeSync(dir, { recursive: true });
    }
  }),
);

// Last, so that every fixture run above starts while stage list runs.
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
